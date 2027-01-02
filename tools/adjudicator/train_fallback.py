#!/usr/bin/env python3
"""Bimodal 3-head fallback adjudicator trainer, temperature calibrator, and int8 ONNX exporter."""

from __future__ import annotations

import argparse
import hashlib
import importlib
import json
import math
import os
import shutil
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

if str(Path(__file__).resolve().parents[2]) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from tools.adjudicator.adjudicator_worker import encode_balanced_pair
from tools.adjudicator.fallback_dataset import (
    FALLBACK_PREDICATES,
    assert_disjoint_from_benchmarks,
)
from tools.adjudicator.train_export import train_and_calibrate

DEFAULT_MODEL_NAME = "distilbert/distilbert-base-uncased"
MAX_LEN = 384


@dataclass(frozen=True)
class FallbackTrainConfig:
    data_dir: Path
    out_dir: Path
    report_path: Path
    model_name: str = DEFAULT_MODEL_NAME
    epochs: int = 6
    batch_size: int = 16
    lr: float = 4e-5
    seed: int = 42


def _read_checked_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line:
            continue
        rec = json.loads(line)
        assert_disjoint_from_benchmarks(rec)
        rows.append(rec)
    return rows


def load_disjoint_splits(
    data_dir: Path,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Load train/val/holdout/real_holdout JSONL files and assert benchmark and package disjointness."""
    train = _read_checked_jsonl(data_dir / "train.jsonl")
    val = _read_checked_jsonl(data_dir / "val.jsonl")
    holdout = _read_checked_jsonl(data_dir / "holdout.jsonl")
    real_path = data_dir / "real_holdout.jsonl"
    real_holdout = _read_checked_jsonl(real_path) if real_path.exists() else []

    train_pkgs = {str(r.get("package", r.get("repo", ""))) for r in train}
    val_pkgs = {str(r.get("package", r.get("repo", ""))) for r in val}
    hold_pkgs = {str(r.get("package", r.get("repo", ""))) for r in holdout}
    real_pkgs = {str(r.get("package", r.get("repo", ""))) for r in real_holdout}
    if (train_pkgs & val_pkgs) or (train_pkgs & hold_pkgs) or (train_pkgs & real_pkgs) or (val_pkgs & hold_pkgs):
        raise ValueError("package overlap detected across train/val/holdout splits")
    return train, val, holdout, real_holdout


def train_fallback_model(
    cfg: FallbackTrainConfig,
    train_rows: list[dict[str, Any]],
    val_rows: list[dict[str, Any]],
) -> tuple[Any, Any, list[float]]:
    """Fine-tune bimodal 3-head encoder and calibrate per-head temperatures on val."""
    model, tokenizer, raw_temps = train_and_calibrate(
        cfg, train_rows, val_rows, max_len=MAX_LEN, load_kwargs={"local_files_only": True}
    )
    return model, tokenizer, [max(0.5, t) for t in raw_temps]


def export_fallback_onnx(
    model: Any,
    tokenizer: Any,
    temps: list[float],
    out_dir: Path,
    model_name: str,
) -> dict[str, Any]:
    """Export dynamic int8 ONNX model, fast tokenizer, and calibration metadata."""
    torch_mod = importlib.import_module("torch")
    quant_mod = importlib.import_module("onnxruntime.quantization")

    out_dir.mkdir(parents=True, exist_ok=True)
    pytorch_dir = out_dir / "pytorch_fp32"
    fp32_path = out_dir / "fallback_adjudicator_fp32.onnx"
    int8_path = out_dir / "fallback_adjudicator_int8.onnx"
    tok_path = out_dir / "fallback_tokenizer.json"
    cal_path = out_dir / "fallback_calibration.json"

    pytorch_dir.mkdir(parents=True, exist_ok=True)
    model.save_pretrained(pytorch_dir)
    tokenizer.save_pretrained(pytorch_dir)
    shutil.copy2(pytorch_dir / "tokenizer.json", tok_path)

    dummy = tokenizer(
        "rule: fallback:error-catch\n[A]\nintent:\nReplace v1 with v2.\n[B]\nif err != nil { return v1() }",
        return_tensors="pt",
        max_length=32,
        padding="max_length",
        truncation=True,
    )
    torch_mod.onnx.export(
        model,
        (dummy["input_ids"], dummy["attention_mask"]),
        str(fp32_path),
        input_names=["input_ids", "attention_mask"],
        output_names=["logits"],
        dynamic_axes={
            "input_ids": {0: "batch", 1: "seq"},
            "attention_mask": {0: "batch", 1: "seq"},
            "logits": {0: "batch"},
        },
        opset_version=17,
        dynamo=False,
    )
    quant_mod.quantize_dynamic(
        model_input=str(fp32_path),
        model_output=str(int8_path),
        weight_type=quant_mod.QuantType.QInt8,
    )

    cal = {
        "model_name": model_name,
        "quantization": "int8_dynamic",
        "max_length": MAX_LEN,
        "predicates": list(FALLBACK_PREDICATES),
        "temperatures": temps,
        "fp32_size_mb": round(fp32_path.stat().st_size / (1024 * 1024), 2),
        "int8_size_mb": round(int8_path.stat().st_size / (1024 * 1024), 2),
        "fp32_onnx_sha256": hashlib.sha256(fp32_path.read_bytes()).hexdigest(),
        "onnx_sha256": hashlib.sha256(int8_path.read_bytes()).hexdigest(),
        "tokenizer_sha256": hashlib.sha256(tok_path.read_bytes()).hexdigest(),
    }
    cal_path.write_text(json.dumps(cal, indent=2) + "\n", encoding="utf-8")
    return cal


def evaluate_fallback_onnx(out_dir: Path, holdout: list[dict[str, Any]], temps: list[float]) -> dict[str, Any]:
    """Benchmark exported int8 CPU ONNX model on repo-disjoint holdout."""
    np_mod = importlib.import_module("numpy")
    ort_mod = importlib.import_module("onnxruntime")
    tok_mod = importlib.import_module("tokenizers")
    metrics_mod = importlib.import_module("sklearn.metrics")

    tok = tok_mod.Tokenizer.from_file(str(out_dir / "fallback_tokenizer.json"))
    tok.no_truncation()
    tok.no_padding()
    opts = ort_mod.SessionOptions()
    opts.intra_op_num_threads = 4
    sess = ort_mod.InferenceSession(
        str(out_dir / "fallback_adjudicator_int8.onnx"),
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )

    y_true = np_mod.array([r["labels"] for r in holdout], dtype=np_mod.float32)
    probs_list: list[list[float]] = []
    latencies: list[float] = []
    for row in holdout:
        t0 = time.perf_counter()
        token_ids = encode_balanced_pair(tok, str(row["rule"]), str(row["snippetA"]), str(row["snippetB"]), MAX_LEN)
        ids = np_mod.array([token_ids], dtype=np_mod.int64)
        logits = sess.run(["logits"], {"input_ids": ids, "attention_mask": np_mod.ones_like(ids, dtype=np_mod.int64)})[0][0]
        probs = [1.0 / (1.0 + math.exp(-float(logits[i]) / temps[i])) for i in range(3)]
        latencies.append((time.perf_counter() - t0) * 1000.0)
        probs_list.append(probs)

    y_prob = np_mod.array(probs_list, dtype=np_mod.float32)
    warm = latencies[3:] if len(latencies) > 3 else latencies
    head_metrics: dict[str, dict[str, float]] = {}
    for i, name in enumerate(FALLBACK_PREDICATES):
        head_metrics[name] = {
            "roc_auc": round(float(metrics_mod.roc_auc_score(y_true[:, i], y_prob[:, i])), 4),
            "brier": round(float(metrics_mod.brier_score_loss(y_true[:, i], y_prob[:, i])), 4),
        }
    return {
        "holdout_count": len(holdout),
        "head_metrics": head_metrics,
        "latency_ms": {
            "p50": round(float(np_mod.percentile(warm, 50)), 2),
            "p95": round(float(np_mod.percentile(warm, 95)), 2),
            "mean": round(float(np_mod.mean(warm)), 2),
        },
    }


def _archive_checkpoint_bundle(
    cfg: FallbackTrainConfig,
    manifest: dict[str, Any],
    metrics: dict[str, Any],
    real_metrics: dict[str, Any],
) -> dict[str, Any]:
    """Archive split JSONL files, hyperparameters, seed, and trainer hash inside out_dir."""
    data_copy_dir = cfg.out_dir / "data"
    data_copy_dir.mkdir(parents=True, exist_ok=True)
    split_hashes: dict[str, str] = {}
    for split_name in ("train.jsonl", "val.jsonl", "holdout.jsonl", "real_holdout.jsonl"):
        src = cfg.data_dir / split_name
        if src.exists():
            dst = data_copy_dir / split_name
            if src.resolve() != dst.resolve():
                shutil.copy2(src, dst)
            split_hashes[split_name] = hashlib.sha256(dst.read_bytes()).hexdigest()
    meta = {
        "trainer_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "hyperparameters": {
            "model_name": cfg.model_name,
            "max_length": MAX_LEN,
            "epochs": cfg.epochs,
            "batch_size": cfg.batch_size,
            "lr": cfg.lr,
            "seed": cfg.seed,
        },
        "split_sha256": split_hashes,
        "manifest": manifest,
        "holdout_summary": metrics.get("head_metrics", {}),
        "real_holdout_summary": real_metrics.get("head_metrics", {}),
    }
    (cfg.out_dir / "training_metadata.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return meta


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint for training, calibrating, exporting, and benchmarking fallback ONNX."""
    parser = argparse.ArgumentParser(description="Train and export bimodal fallback adjudicator ONNX")
    default_data = Path(os.environ.get("FALLBACK_DATA_DIR", "data/fallback"))
    default_report = Path(os.environ.get("FALLBACK_REPORT_PATH", "fallback_eval_report.json"))
    parser.add_argument("--data-dir", type=Path, default=default_data)
    parser.add_argument("--out-dir", type=Path, required=True, help="Explicit output directory for model checkpoint artifacts")
    parser.add_argument("--report-path", type=Path, default=default_report)
    parser.add_argument("--model-name", default=DEFAULT_MODEL_NAME)
    parser.add_argument("--epochs", type=int, default=6)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--lr", type=float, default=4e-5)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args(argv)

    cfg = FallbackTrainConfig(
        data_dir=args.data_dir,
        out_dir=args.out_dir,
        report_path=args.report_path,
        model_name=args.model_name,
        epochs=args.epochs,
        batch_size=args.batch_size,
        lr=args.lr,
        seed=args.seed,
    )
    train_rows, val_rows, holdout_rows, real_holdout_rows = load_disjoint_splits(cfg.data_dir)
    model, tokenizer, temps = train_fallback_model(cfg, train_rows, val_rows)
    manifest = export_fallback_onnx(model, tokenizer, temps, cfg.out_dir, cfg.model_name)
    metrics = evaluate_fallback_onnx(cfg.out_dir, holdout_rows, temps)
    real_metrics = evaluate_fallback_onnx(cfg.out_dir, real_holdout_rows, temps) if real_holdout_rows else {}
    archived_data = _archive_checkpoint_bundle(cfg, manifest, metrics, real_metrics)
    report = {
        "manifest": manifest,
        "metrics": metrics,
        "real_holdout_metrics": real_metrics,
        "checkpoint": archived_data,
    }
    cfg.report_path.parent.mkdir(parents=True, exist_ok=True)
    cfg.report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    (cfg.out_dir / "eval_report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
