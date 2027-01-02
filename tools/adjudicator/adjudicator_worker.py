#!/usr/bin/env python3
"""Portable CPU ONNX Stage-2 Adjudicator worker (--serve JSONL daemon or --once)."""

from __future__ import annotations

import argparse
import importlib
import json
import math
import os
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_TEMPS = (1.0, 1.0, 1.0)
DEFAULT_MAX_LEN = 512
MAX_SNIPPET_LINES = 44
MAX_SNIPPET_CHARS = 1100
DUP_PREDICATES: tuple[str, str, str] = (
    "same_domain_logic",
    "merge_needs_mode_flag",
    "crosses_layer_boundary",
)
FALLBACK_PREDICATES: tuple[str, str, str] = (
    "unrequested_fallback",
    "intended_resilience",
    "silent_state_masking",
)


@dataclass(frozen=True)
class AdjudicatorRuntime:
    tokenizer: Any
    session: Any
    np_mod: Any
    temperatures: tuple[float, float, float]
    max_length: int = DEFAULT_MAX_LEN
    predicates: tuple[str, str, str] = DUP_PREDICATES
    model_dir: Path | None = None
    threads: int = 4


def _window_snippet(snippet: str) -> str:
    lines = [line for line in snippet.strip().splitlines() if line.strip()]
    if len(lines) > MAX_SNIPPET_LINES:
        head_n = int(MAX_SNIPPET_LINES * 0.65)
        tail_n = MAX_SNIPPET_LINES - head_n
        lines = [*lines[:head_n], "...", *lines[-tail_n:]]
    text = "\n".join(lines)
    if len(text) > MAX_SNIPPET_CHARS:
        head_c = int(MAX_SNIPPET_CHARS * 0.65)
        tail_c = MAX_SNIPPET_CHARS - head_c - 5
        return f"{text[:head_c]}\n...\n{text[-tail_c:]}"
    return text


def format_pair_prompt(rule: str, snippet_a: str, snippet_b: str) -> str:
    """Format code-only pair prompt with balanced head+tail windows per snippet."""
    clean_rule = rule.strip() or "dup-code:similar-function"
    win_a = _window_snippet(snippet_a)
    win_b = _window_snippet(snippet_b)
    return f"rule: {clean_rule}\n[A]\n{win_a}\n[B]\n{win_b}"


def _slice_token_ids(ids: list[int], budget: int) -> list[int]:
    if len(ids) <= budget:
        return ids
    head = max(1, int(budget * 0.65))
    tail = budget - head
    if tail <= 0:
        return ids[:head]
    return [*ids[:head], *ids[-tail:]]


def encode_balanced_pair(
    tokenizer: Any,
    rule: str,
    snippet_a: str,
    snippet_b: str,
    max_length: int,
) -> list[int]:
    """Encode a snippet pair with per-side token budgets so [A] never truncates [B]."""
    clean_rule = rule.strip() or "dup-code:similar-function"
    specials = tokenizer.encode("", add_special_tokens=True).ids
    bos_id = int(specials[0]) if specials else 0
    eos_id = int(specials[-1]) if len(specials) > 1 else 2

    head_ids = list(tokenizer.encode(f"rule: {clean_rule}\n[A]\n", add_special_tokens=False).ids)
    sep_ids = list(tokenizer.encode("\n[B]\n", add_special_tokens=False).ids)
    a_ids = list(tokenizer.encode(_window_snippet(snippet_a), add_special_tokens=False).ids)
    b_ids = list(tokenizer.encode(_window_snippet(snippet_b), add_special_tokens=False).ids)

    avail = max(4, max_length - 2 - len(head_ids) - len(sep_ids))
    if len(a_ids) + len(b_ids) > avail:
        half = avail // 2
        if len(a_ids) <= half:
            b_ids = _slice_token_ids(b_ids, avail - len(a_ids))
        elif len(b_ids) <= half:
            a_ids = _slice_token_ids(a_ids, avail - len(b_ids))
        else:
            a_ids = _slice_token_ids(a_ids, half)
            b_ids = _slice_token_ids(b_ids, avail - half)
    return [bos_id, *head_ids, *a_ids, *sep_ids, *b_ids, eos_id]


def _load_calibration(cal_path: Path) -> tuple[int, tuple[float, float, float]]:
    if not cal_path.exists():
        return 384, DEFAULT_TEMPS
    raw = json.loads(cal_path.read_text(encoding="utf-8"))
    max_len = int(raw.get("max_length", 384))
    temps = raw.get("temperatures", list(DEFAULT_TEMPS))
    if isinstance(temps, list) and len(temps) == 3:
        return max_len, (float(temps[0]), float(temps[1]), float(temps[2]))
    return max_len, DEFAULT_TEMPS


def _build_onnx_session(
    onnx_path: Path,
    tok_path: Path,
    cal_path: Path,
    threads: int,
    predicates: tuple[str, str, str],
    model_dir: Path,
) -> AdjudicatorRuntime:
    if not onnx_path.exists() or not tok_path.exists():
        raise FileNotFoundError(f"missing ONNX model or tokenizer in {model_dir}")

    np_mod = importlib.import_module("numpy")
    ort_mod = importlib.import_module("onnxruntime")
    tok_mod = importlib.import_module("tokenizers")

    max_len, temps = _load_calibration(cal_path)
    tokenizer = tok_mod.Tokenizer.from_file(str(tok_path))
    tokenizer.no_truncation()
    tokenizer.no_padding()

    opts = ort_mod.SessionOptions()
    opts.intra_op_num_threads = max(1, threads)
    session = ort_mod.InferenceSession(
        str(onnx_path),
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )
    return AdjudicatorRuntime(
        tokenizer=tokenizer,
        session=session,
        np_mod=np_mod,
        temperatures=temps,
        max_length=max_len,
        predicates=predicates,
        model_dir=model_dir,
        threads=threads,
    )


def load_runtime(model_dir: Path, threads: int = 4) -> AdjudicatorRuntime:
    """Load fast Rust tokenizer and int8 CPU ONNX session for dup-code adjudication."""
    return _build_onnx_session(
        model_dir / "adjudicator_int8.onnx",
        model_dir / "tokenizer.json",
        model_dir / "calibration.json",
        threads,
        DUP_PREDICATES,
        model_dir,
    )


def load_fallback_runtime(model_dir: Path, threads: int = 4) -> AdjudicatorRuntime:
    """Load fast Rust tokenizer and int8 CPU ONNX session for fallback adjudication."""
    return _build_onnx_session(
        model_dir / "fallback_adjudicator_int8.onnx",
        model_dir / "fallback_tokenizer.json",
        model_dir / "fallback_calibration.json",
        threads,
        FALLBACK_PREDICATES,
        model_dir,
    )


def score_pair(rt: AdjudicatorRuntime, rule: str, snippet_a: str, snippet_b: str) -> dict[str, float]:
    """Run calibrated 3-head CPU ONNX inference on one redacted snippet pair."""
    t0 = time.perf_counter()
    token_ids = encode_balanced_pair(rt.tokenizer, rule, snippet_a, snippet_b, rt.max_length)
    ids = rt.np_mod.array([token_ids], dtype=rt.np_mod.int64)
    mask = rt.np_mod.ones_like(ids, dtype=rt.np_mod.int64)
    logits = rt.session.run(["logits"], {"input_ids": ids, "attention_mask": mask})[0][0]
    probs = [
        1.0 / (1.0 + math.exp(-max(-60.0, min(60.0, float(logits[i]) / max(0.05, rt.temperatures[i])))))
        for i in range(3)
    ]
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return {
        rt.predicates[0]: round(probs[0], 4),
        rt.predicates[1]: round(probs[1], 4),
        rt.predicates[2]: round(probs[2], 4),
        "latency_ms": round(elapsed_ms, 2),
    }


def _resolve_fallback_runtime(
    rt: AdjudicatorRuntime,
    cache: dict[str, AdjudicatorRuntime | None],
) -> AdjudicatorRuntime | None:
    if "fallback" in cache:
        return cache["fallback"]
    if rt.model_dir is None:
        cache["fallback"] = None
        return None
    try:
        cache["fallback"] = load_fallback_runtime(rt.model_dir, threads=rt.threads)
    except (FileNotFoundError, OSError, ValueError, RuntimeError):
        cache["fallback"] = None
    return cache["fallback"]


def _handle_line(
    rt: AdjudicatorRuntime,
    raw_line: str,
    fallback_cache: dict[str, AdjudicatorRuntime | None],
) -> dict[str, object] | None:
    stripped = raw_line.strip()
    if not stripped:
        return None
    req_id = ""
    try:
        payload = json.loads(stripped)
        if not isinstance(payload, dict):
            return {"id": "", "error": "request must be a JSON object"}
        req_id = str(payload.get("id", ""))
        if payload.get("ping") is True:
            return {"id": req_id, "ok": True}
        rule = str(payload.get("rule", ""))
        active_rt = rt
        if rule.startswith("fallback:"):
            fb_rt = _resolve_fallback_runtime(rt, fallback_cache)
            if fb_rt is None:
                return {"id": req_id, "error": "fallback-model-unavailable"}
            active_rt = fb_rt
        scores = score_pair(
            active_rt,
            rule,
            str(payload.get("snippetA", "")),
            str(payload.get("snippetB", "")),
        )
        return {"id": req_id, **scores}
    except (ValueError, KeyError, RuntimeError) as exc:
        return {"id": req_id, "error": str(exc)}


def serve_loop(rt: AdjudicatorRuntime, once: bool) -> int:
    """Process JSONL requests from stdin and flush JSONL responses to stdout."""
    fallback_cache: dict[str, AdjudicatorRuntime | None] = {}
    for line in sys.stdin:
        resp = _handle_line(rt, line, fallback_cache)
        if resp is None:
            continue
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
        if once:
            return 0
    return 0


def main(argv: list[str] | None = None) -> int:
    """Entry point for CLI and persistent JSONL worker daemon."""
    env_dir = os.environ.get("OMP_ADJUDICATOR_MODEL_DIR", "").strip()
    default_dir = Path(env_dir) if env_dir else Path.home() / ".cache" / "omp" / "adjudicator"
    parser = argparse.ArgumentParser(description="Stage-2 ONNX dup-code adjudicator worker")
    parser.add_argument("--model-dir", type=Path, default=default_dir)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--serve", action="store_true", help="Run persistent JSONL stdin/stdout loop")
    parser.add_argument("--once", action="store_true", help="Process one JSON request from stdin and exit")
    args = parser.parse_args(argv)
    try:
        rt = load_runtime(args.model_dir, threads=args.threads)
    except (FileNotFoundError, ImportError, OSError, ValueError) as exc:
        sys.stderr.write(f"adjudicator init error: {exc}\n")
        return 2
    return serve_loop(rt, once=bool(args.once and not args.serve))


if __name__ == "__main__":
    raise SystemExit(main())
