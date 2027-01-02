"""Tests for fallback dataset exclusion, bimodal negation sensitivity, resilience suppression, and worker CLI."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from typing import Any

from tools.adjudicator.fallback_dataset import (
    FORBIDDEN_BENCHMARK_PATH_SUBSTRINGS,
    FORBIDDEN_BENCHMARK_SHAS,
    assert_disjoint_from_benchmarks,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_PATH = REPO_ROOT / "tools" / "adjudicator" / "adjudicator_worker.py"
MODEL_DIR = REPO_ROOT / "tools" / "adjudicator" / "model"


def _worker_python() -> str:
    env_py = os.environ.get("OMP_ADJUDICATOR_PYTHON", "").strip()
    if env_py:
        return env_py
    cached = Path.home() / ".cache" / "omp" / "adjudicator" / "venv" / "bin" / "python"
    if cached.exists():
        return str(cached)
    return sys.executable


def _run_worker(payloads: list[dict[str, Any]], model_dir: Path = MODEL_DIR, once: bool = False) -> list[dict[str, Any]]:
    flag = "--once" if once else "--serve"
    raw_in = "\n".join(json.dumps(p) for p in payloads) + "\n"
    proc = subprocess.run(
        [_worker_python(), str(WORKER_PATH), "--model-dir", str(model_dir), flag],
        input=raw_in,
        text=True,
        capture_output=True,
        check=True,
        timeout=30,
    )
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


class TestBenchmarkExclusion(unittest.TestCase):
    def test_benchmark_exclusion_raises(self) -> None:
        # Setup
        cases: list[tuple[str, dict[str, Any], str]] = [
            ("exact-forbidden-sha", {"sha": "9bd5d44e36", "path": "services/other/handler.go"}, "forbidden benchmark SHA"),
            ("full-sha-prefix-match", {"commit": "dd5b0b9331abcdef0123456789abcdef01234567", "path": "pkg/foo.go"}, "forbidden benchmark SHA"),
            ("short-sha-prefix-match", {"commit_sha": "e7039e0", "path": "pkg/bar.go"}, "forbidden benchmark SHA"),
            ("forbidden-openai-path", {"sha": "", "path": "reducer/internal/openai/client.go"}, "forbidden benchmark path"),
            ("forbidden-replication-path", {"sha": "", "file_path": "services/replication/worker.go"}, "forbidden benchmark path"),
            ("forbidden-windows-path", {"sha": "", "repo_path": r"wf\stepimpl\evaluate_rules\eval.go"}, "forbidden benchmark path"),
            ("forbidden-source-paths-list", {"sha": "", "source_paths": ["internal/compositions/plan.go"]}, "forbidden benchmark path"),
        ]

        # Action & Assert
        for case_id, record, match_text in cases:
            with self.subTest(id=case_id), self.assertRaisesRegex(ValueError, match_text):
                assert_disjoint_from_benchmarks(record)


def test_benchmark_exclusion_allows_disjoint_record() -> None:
    # Setup
    assert len(FORBIDDEN_BENCHMARK_SHAS) == 11
    assert len(FORBIDDEN_BENCHMARK_PATH_SUBSTRINGS) == 8
    clean = {
        "sha": "1234567890abcdef1234567890abcdef12345678",
        "path": "services/shipping/router.go",
    }

    # Action & Assert
    assert_disjoint_from_benchmarks(clean)


def test_negation_sensitivity_on_identical_code_hunk() -> None:
    # Setup
    shared_code = (
        "func (s *Router) RouteParcel(ctx context.Context, req *ParcelReq) (*ParcelResp, error) {\n"
        "\tresp, err := s.v2Client.Route(ctx, req)\n"
        "\tif err != nil {\n"
        "\t\treturn s.legacyV1Client.Route(ctx, req)\n"
        "\t}\n"
        "\treturn resp, nil\n"
        "}"
    )
    payloads = [
        {
            "id": "neg-cutover",
            "rule": "fallback:error-catch",
            "snippetA": "intent:\nReplace v1 with v2. Do NOT add fallback.\nprovenance: primary=UNKNOWN secondary=UNKNOWN fallback_cov=unknown",
            "snippetB": shared_code,
        },
        {
            "id": "implicit-cutover",
            "rule": "fallback:error-catch",
            "snippetA": "intent:\nSwitch parcel router from v1 to v2.\nprovenance: primary=UNKNOWN secondary=UNKNOWN fallback_cov=unknown",
            "snippetB": shared_code,
        },
        {
            "id": "pos-rollout",
            "rule": "fallback:error-catch",
            "snippetA": "intent:\nAdd v2 and fall back to v1 on error.\nprovenance: primary=UNKNOWN secondary=UNKNOWN fallback_cov=unknown",
            "snippetB": shared_code,
        },
    ]

    # Action
    responses = _run_worker(payloads)

    # Assert
    cutover, implicit, rollout = responses[0], responses[1], responses[2]
    assert cutover["id"] == "neg-cutover"
    assert cutover["unrequested_fallback"] >= 0.72
    assert cutover["intended_resilience"] <= 0.25

    assert implicit["id"] == "implicit-cutover"
    assert implicit["unrequested_fallback"] >= 0.72
    assert implicit["intended_resilience"] <= 0.25

    assert rollout["id"] == "pos-rollout"
    assert rollout["intended_resilience"] >= 0.75
    assert rollout["unrequested_fallback"] <= 0.25


def test_cache_miss_to_db_resilience_suppression() -> None:
    # Setup
    cache_code = (
        "func (r *Repo) GetParcel(ctx context.Context, id string) (*Parcel, error) {\n"
        "\titem, err := r.cache.Get(ctx, id)\n"
        "\tif err != nil {\n"
        "\t\treturn r.db.LoadParcel(ctx, id)\n"
        "\t}\n"
        "\treturn item, nil\n"
        "}"
    )
    payload = {
        "id": "cache-db-1",
        "rule": "fallback:error-catch",
        "snippetA": "intent:\nFetch Parcel from cache and fall back to SQL database on miss.\nprovenance: primary=UNKNOWN secondary=UNKNOWN fallback_cov=unknown",
        "snippetB": cache_code,
    }

    # Action
    resp = _run_worker([payload], once=True)[0]

    # Assert
    assert resp["id"] == "cache-db-1"
    assert resp["intended_resilience"] >= 0.75
    assert resp["unrequested_fallback"] <= 0.25
    assert resp["silent_state_masking"] <= 0.30


def test_worker_once_schema_and_warm_latency() -> None:
    # Setup
    fb_payload = {
        "id": "once-fb-1",
        "rule": "fallback:error-catch",
        "snippetA": "intent:\nValidate token strictly and fail on auth error.\nprovenance: primary=UNKNOWN secondary=UNKNOWN fallback_cov=unknown",
        "snippetB": 'user, err := verifyJWT(raw)\nif err != nil {\n\treturn User{ID: "guest", Role: "anonymous"}\n}\nreturn user',
    }
    dup_payload = {
        "id": "serve-dup-1",
        "rule": "dup-code:similar-function",
        "snippetA": "func add(xs []int) int {\n\ts := 0\n\tfor _, v := range xs { s += v }\n\treturn s\n}",
        "snippetB": "func sum(vs []int) int {\n\tt := 0\n\tfor _, v := range vs { t += v }\n\treturn t\n}",
    }

    # Action
    once_resp = _run_worker([fb_payload], once=True)[0]
    serve_resps = _run_worker([dup_payload, fb_payload, fb_payload, fb_payload], once=False)

    # Assert
    assert set(once_resp.keys()) == {
        "id",
        "unrequested_fallback",
        "intended_resilience",
        "silent_state_masking",
        "latency_ms",
    }
    assert once_resp["id"] == "once-fb-1"
    assert 0.0 <= once_resp["unrequested_fallback"] <= 1.0
    assert 0.0 <= once_resp["intended_resilience"] <= 1.0
    assert once_resp["silent_state_masking"] >= 0.78

    assert "same_domain_logic" in serve_resps[0]
    warm_latencies = [float(r["latency_ms"]) for r in serve_resps[2:]]
    assert min(warm_latencies) < 20.0


def test_train_fallback_requires_explicit_out_dir() -> None:
    # Setup
    trainer = REPO_ROOT / "tools" / "adjudicator" / "train_fallback.py"

    # Action
    proc = subprocess.run(
        [_worker_python(), str(trainer)],
        text=True,
        capture_output=True,
        check=False,
        timeout=15,
    )

    # Assert
    assert proc.returncode != 0
    assert "--out-dir" in proc.stderr


def test_worker_missing_fallback_model_returns_graceful_error(tmp_path: Path) -> None:
    # Setup: copy only dup-code model files so fallback model is absent.
    for fname in ("adjudicator_int8.onnx", "tokenizer.json", "calibration.json"):
        shutil.copy2(MODEL_DIR / fname, tmp_path / fname)
    payload = {
        "id": "missing-fb-1",
        "rule": "fallback:error-catch",
        "snippetA": "intent:\nReplace v1 with v2.",
        "snippetB": "if err != nil { return v1() }",
    }

    # Action
    resp = _run_worker([payload], model_dir=tmp_path, once=True)[0]

    # Assert
    assert resp == {"id": "missing-fb-1", "error": "fallback-model-unavailable"}
