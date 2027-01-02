#!/usr/bin/env python3
"""Reproducible 3-head CodeBERTa trainer, real-only val calibrator, and int8 CPU ONNX exporter."""

from __future__ import annotations

import argparse
import hashlib
import importlib
import json
import math
import random
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

if str(Path(__file__).resolve().parents[2]) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from tools.adjudicator.adjudicator_worker import encode_balanced_pair

MODEL_NAME = "huggingface/CodeBERTa-small-v1"
MAX_LEN = 512
PRED_NAMES = ("same_domain_logic", "merge_needs_mode_flag", "crosses_layer_boundary")
SYNTH_PREFIXES = ("synth:", "extra_fam_")


@dataclass(frozen=True)
class TrainConfig:
    train_jsonl: Path
    val_jsonl: Path
    holdout_jsonl: Path
    out_dir: Path
    model_name: str = MODEL_NAME
    epochs: int = 5
    batch_size: int = 16
    lr: float = 3e-5
    seed: int = 42


def _norm_hash(code: str) -> str:
    compact = re.sub(r"\s+", " ", code.strip())
    return hashlib.sha256(compact.encode("utf-8")).hexdigest()[:16]


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            rows.append(json.loads(line))
    return rows


def _is_disjoint_from_holdout(row: dict[str, Any], hold_hashes: set[str]) -> bool:
    return _norm_hash(str(row["snippetA"])) not in hold_hashes and _norm_hash(str(row["snippetB"])) not in hold_hashes


def _partition_real_val(rows: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    real_val: list[dict[str, Any]] = []
    moved_synth: list[dict[str, Any]] = []
    for row in rows:
        if str(row.get("family", "")).startswith(SYNTH_PREFIXES):
            moved_synth.append(row)
        else:
            real_val.append(row)
    return real_val, moved_synth


def prepare_splits(cfg: TrainConfig) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Load splits, move any synthetic val rows to train, and enforce zero holdout leakage."""
    rng = random.Random(cfg.seed)
    holdout = _read_jsonl(cfg.holdout_jsonl)
    hold_hashes: set[str] = set()
    for row in holdout:
        hold_hashes.add(_norm_hash(str(row["snippetA"])))
        hold_hashes.add(_norm_hash(str(row["snippetB"])))

    real_val, moved_synth = _partition_real_val(_read_jsonl(cfg.val_jsonl))
    raw_train = _read_jsonl(cfg.train_jsonl) + moved_synth
    base_train = [r for r in raw_train if _is_disjoint_from_holdout(r, hold_hashes)]
    clean_val = [r for r in real_val if _is_disjoint_from_holdout(r, hold_hashes)]

    augmented: list[dict[str, Any]] = []
    for row in base_train:
        augmented.append(row)
        augmented.append({**row, "id": f"{row['id']}_swap", "snippetA": row["snippetB"], "snippetB": row["snippetA"]})
    rng.shuffle(augmented)
    return augmented, clean_val, holdout


def encode_pair_split(
    tokenizer: Any, np_mod: Any, rows: list[dict[str, Any]], max_len: int = MAX_LEN
) -> tuple[dict[str, Any], Any]:
    """Encode a list of pair rows into padded input_ids, attention_mask, and float32 labels."""
    torch_mod = importlib.import_module("torch")
    backend = tokenizer.backend_tokenizer
    backend.no_truncation()
    backend.no_padding()
    pad_id = int(tokenizer.pad_token_id if tokenizer.pad_token_id is not None else 1)

    seq_ids = [
        encode_balanced_pair(backend, str(r["rule"]), str(r["snippetA"]), str(r["snippetB"]), max_len)
        for r in rows
    ]
    width = max((len(s) for s in seq_ids), default=1)
    padded_ids = [s + [pad_id] * (width - len(s)) for s in seq_ids]
    padded_mask = [[1] * len(s) + [0] * (width - len(s)) for s in seq_ids]
    enc = {
        "input_ids": torch_mod.tensor(padded_ids, dtype=torch_mod.long),
        "attention_mask": torch_mod.tensor(padded_mask, dtype=torch_mod.long),
    }
    labels = np_mod.array([r["labels"] for r in rows], dtype=np_mod.float32)
    return enc, labels


def _run_train_epoch(model: Any, batches: list[tuple[Any, Any, Any]], loss_fn: Any, optimizer: Any, scheduler: Any, device: Any) -> None:
    torch_mod = importlib.import_module("torch")
    model.train()
    for ids, mask, labels in batches:
        optimizer.zero_grad()
        out = model(input_ids=ids.to(device), attention_mask=mask.to(device))
        loss = loss_fn(out.logits, labels.to(device))
        loss.backward()
        torch_mod.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        optimizer.step()
        scheduler.step()


def _eval_logits(model: Any, batches: list[tuple[Any, Any, Any]], loss_fn: Any, device: Any) -> tuple[float, Any]:
    torch_mod = importlib.import_module("torch")
    np_mod = importlib.import_module("numpy")
    model.eval()
    total = 0.0
    count = 0
    chunks: list[Any] = []
    with torch_mod.no_grad():
        for ids, mask, labels in batches:
            out = model(input_ids=ids.to(device), attention_mask=mask.to(device))
            total += float(loss_fn(out.logits, labels.to(device)).item()) * len(labels)
            count += len(labels)
            chunks.append(out.logits.cpu().numpy())
    return total / max(1, count), np_mod.vstack(chunks)


def _slice_batches(enc: dict[str, Any], labels_pt: Any, batch_size: int, rng: random.Random | None) -> list[tuple[Any, Any, Any]]:
    indices = list(range(len(labels_pt)))
    if rng is not None:
        rng.shuffle(indices)
    batches: list[tuple[Any, Any, Any]] = []
    for start in range(0, len(indices), batch_size):
        idx = indices[start : start + batch_size]
        batches.append((enc["input_ids"][idx], enc["attention_mask"][idx], labels_pt[idx]))
    return batches


def _calibrate_temperatures(logits: Any, y_true: Any) -> list[float]:
    np_mod = importlib.import_module("numpy")
    metrics_mod = importlib.import_module("sklearn.metrics")
    temps: list[float] = []
    for head in range(3):
        best_t = 1.0
        best_brier = 999.0
        for cand in np_mod.linspace(0.2, 2.5, 93):
            probs = 1.0 / (1.0 + np_mod.exp(-(logits[:, head] / cand)))
            score = float(metrics_mod.brier_score_loss(y_true[:, head], probs))
            if score < best_brier:
                best_brier = score
                best_t = float(cand)
        temps.append(round(best_t, 4))
    return temps


def fit_multilabel_classifier(
    model: Any,
    tr_enc: dict[str, Any],
    y_tr: Any,
    va_enc: dict[str, Any],
    y_va: Any,
    *,
    epochs: int,
    batch_size: int,
    lr: float,
    seed: int,
) -> list[float]:
    """Fit a 3-head BCEWithLogits classifier on MPS/CPU, restore best val checkpoint, and return temperatures."""
    torch_mod = importlib.import_module("torch")
    np_mod = importlib.import_module("numpy")
    rng = random.Random(seed)
    use_mps = bool(torch_mod.backends.mps.is_available())
    if use_mps:
        torch_mod.mps.set_per_process_memory_fraction(0.55)
    device = torch_mod.device("mps" if use_mps else "cpu")
    model.to(device)

    pos = y_tr.sum(axis=0)
    pos_w = torch_mod.tensor(np_mod.clip((len(y_tr) - pos) / np_mod.maximum(pos, 1.0), 0.5, 4.0), dtype=torch_mod.float32, device=device)
    loss_fn = torch_mod.nn.BCEWithLogitsLoss(pos_weight=pos_w)
    opt = torch_mod.optim.AdamW(model.parameters(), lr=lr, weight_decay=0.01)
    sched = torch_mod.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs * max(1, math.ceil(len(y_tr) / batch_size)))

    y_tr_pt = torch_mod.tensor(y_tr, dtype=torch_mod.float32)
    val_batches = _slice_batches(va_enc, torch_mod.tensor(y_va, dtype=torch_mod.float32), 32, None)
    best_loss = float("inf")
    best_state: dict[str, Any] = {}
    best_logits = np_mod.zeros_like(y_va)
    for _ in range(epochs):
        _run_train_epoch(model, _slice_batches(tr_enc, y_tr_pt, batch_size, rng), loss_fn, opt, sched, device)
        v_loss, v_logits = _eval_logits(model, val_batches, loss_fn, device)
        if v_loss < best_loss:
            best_loss = v_loss
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
            best_logits = v_logits

    model.load_state_dict(best_state)
    model.cpu().eval()
    return _calibrate_temperatures(best_logits, y_va)


def train_and_calibrate(
    cfg: TrainConfig | Any,
    train_rows: list[dict[str, Any]],
    val_rows: list[dict[str, Any]],
    *,
    max_len: int = MAX_LEN,
    load_kwargs: dict[str, Any] | None = None,
) -> tuple[Any, Any, list[float]]:
    """Fine-tune 3-head encoder and calibrate per-head temperatures on real-only val."""
    torch_mod = importlib.import_module("torch")
    np_mod = importlib.import_module("numpy")
    tf_mod = importlib.import_module("transformers")
    torch_mod.manual_seed(cfg.seed)
    np_mod.random.seed(cfg.seed)
    kw = load_kwargs or {}
    tokenizer = tf_mod.AutoTokenizer.from_pretrained(cfg.model_name, **kw)
    model = tf_mod.AutoModelForSequenceClassification.from_pretrained(
        cfg.model_name, num_labels=3, problem_type="multi_label_classification", **kw
    )
    tr_enc, y_tr = encode_pair_split(tokenizer, np_mod, train_rows, max_len)
    va_enc, y_va = encode_pair_split(tokenizer, np_mod, val_rows, max_len)
    temps = fit_multilabel_classifier(
        model, tr_enc, y_tr, va_enc, y_va, epochs=cfg.epochs, batch_size=cfg.batch_size, lr=cfg.lr, seed=cfg.seed
    )
    return model, tokenizer, temps


def export_int8_onnx(
    model: Any,
    tokenizer: Any,
    temps: list[float],
    out_dir: Path,
    model_name: str = MODEL_NAME,
) -> dict[str, Any]:
    """Export fp32 ONNX, quantize dynamically to int8, and return SHA-256 manifest metadata."""
    torch_mod = importlib.import_module("torch")
    quant_mod = importlib.import_module("onnxruntime.quantization")

    out_dir.mkdir(parents=True, exist_ok=True)
    tokenizer.save_pretrained(str(out_dir))
    fp32_path = out_dir / "adjudicator_fp32.onnx"
    int8_path = out_dir / "adjudicator_int8.onnx"

    dummy = tokenizer("rule: dup-code:similar-function\n[A]\na()\n[B]\nb()", return_tensors="pt", max_length=32, padding="max_length", truncation=True)
    torch_mod.onnx.export(
        model,
        (dummy["input_ids"], dummy["attention_mask"]),
        str(fp32_path),
        input_names=["input_ids", "attention_mask"],
        output_names=["logits"],
        dynamic_axes={"input_ids": {0: "batch", 1: "seq"}, "attention_mask": {0: "batch", 1: "seq"}, "logits": {0: "batch"}},
        opset_version=17,
        dynamo=False,
    )
    quant_mod.quantize_dynamic(model_input=str(fp32_path), model_output=str(int8_path), weight_type=quant_mod.QuantType.QInt8)
    fp32_path.unlink(missing_ok=True)

    cal = {
        "model_name": model_name,
        "quantization": "int8_dynamic",
        "max_length": MAX_LEN,
        "predicates": list(PRED_NAMES),
        "temperatures": temps,
        "int8_size_mb": round(int8_path.stat().st_size / (1024 * 1024), 2),
    }
    cal_path = out_dir / "calibration.json"
    cal_path.write_text(json.dumps(cal, indent=2) + "\n", encoding="utf-8")
    tok_path = out_dir / "tokenizer.json"
    return {
        **cal,
        "onnx_sha256": hashlib.sha256(int8_path.read_bytes()).hexdigest(),
        "tokenizer_sha256": hashlib.sha256(tok_path.read_bytes()).hexdigest(),
        "calibration_sha256": hashlib.sha256(cal_path.read_bytes()).hexdigest(),
    }


def _wilson_ci(k: int, n: int) -> list[float]:
    if n <= 0:
        return [0.0, 1.0]
    z = 1.96
    p = k / n
    denom = 1.0 + z * z / n
    center = (p + z * z / (2.0 * n)) / denom
    half = (z / denom) * math.sqrt((p * (1.0 - p) / n) + (z * z / (4.0 * n * n)))
    return [round(max(0.0, center - half), 4), round(min(1.0, center + half), 4)]


def _infer_holdout_row(sess: Any, tok: Any, np_mod: Any, row: dict[str, Any], temps: list[float]) -> tuple[list[float], float]:
    s0 = time.perf_counter()
    token_ids = encode_balanced_pair(tok, str(row["rule"]), str(row["snippetA"]), str(row["snippetB"]), MAX_LEN)
    ids = np_mod.array([token_ids], dtype=np_mod.int64)
    feeds = {
        "input_ids": ids,
        "attention_mask": np_mod.ones_like(ids, dtype=np_mod.int64),
    }
    logits = sess.run(["logits"], feeds)[0][0]
    probs = [1.0 / (1.0 + math.exp(-float(logits[0]) / temps[0])), 1.0 / (1.0 + math.exp(-float(logits[1]) / temps[1])), 1.0 / (1.0 + math.exp(-float(logits[2]) / temps[2]))]
    return probs, (time.perf_counter() - s0) * 1000.0


def _compute_head_metrics(y_true: Any, y_prob: Any) -> dict[str, dict[str, float]]:
    metrics_mod = importlib.import_module("sklearn.metrics")
    out: dict[str, dict[str, float]] = {}
    for i, name in enumerate(PRED_NAMES):
        out[name] = {
            "roc_auc": round(float(metrics_mod.roc_auc_score(y_true[:, i], y_prob[:, i])), 4),
            "brier": round(float(metrics_mod.brier_score_loss(y_true[:, i], y_prob[:, i])), 4),
        }
    return out


def evaluate_holdout(out_dir: Path, holdout: list[dict[str, Any]], temps: list[float]) -> dict[str, Any]:
    """Benchmark CPU ONNX latency and class-balanced recall/suppression on sealed holdout."""
    np_mod = importlib.import_module("numpy")
    ort_mod = importlib.import_module("onnxruntime")
    tok_mod = importlib.import_module("tokenizers")

    t0 = time.perf_counter()
    tok = tok_mod.Tokenizer.from_file(str(out_dir / "tokenizer.json"))
    tok.no_truncation()
    tok.no_padding()
    opts = ort_mod.SessionOptions()
    opts.intra_op_num_threads = 4
    sess = ort_mod.InferenceSession(str(out_dir / "adjudicator_int8.onnx"), sess_options=opts, providers=["CPUExecutionProvider"])
    cold_ms = (time.perf_counter() - t0) * 1000.0

    latencies: list[float] = []
    probs_rows: list[list[float]] = []
    tp_kept, fp_supp, tp_total = 0, 0, 0
    for row in holdout:
        probs, ms = _infer_holdout_row(sess, tok, np_mod, row, temps)
        latencies.append(ms)
        probs_rows.append(probs)
        act = "suppress" if (probs[0] <= 0.25 or probs[1] >= 0.75 or probs[2] >= 0.75) else "keep"
        if str(row["expected_action"]) == "keep":
            tp_total += 1
            tp_kept += int(act == "keep")
        else:
            fp_supp += int(act == "suppress")

    fp_total = len(holdout) - tp_total
    y_true = np_mod.array([r["labels"] for r in holdout], dtype=np_mod.float32)
    y_prob = np_mod.array(probs_rows, dtype=np_mod.float32)
    return {
        "cold_load_ms": round(cold_ms, 1),
        "warm_p50_ms": round(float(np_mod.percentile(latencies, 50)), 2),
        "warm_p95_ms": round(float(np_mod.percentile(latencies, 95)), 2),
        "tp_kept": f"{tp_kept}/{tp_total}",
        "tp_recall_95ci": _wilson_ci(tp_kept, tp_total),
        "fp_suppressed": f"{fp_supp}/{fp_total}",
        "fp_supp_95ci": _wilson_ci(fp_supp, fp_total),
        "balanced_accuracy": round(0.5 * (tp_kept / max(1, tp_total) + fp_supp / max(1, fp_total)), 4),
        "head_metrics": _compute_head_metrics(y_true, y_prob),
    }


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint for training, calibrating on real-only val, and exporting int8 ONNX."""
    p = argparse.ArgumentParser(description="Train and export int8 CPU ONNX Stage-2 Adjudicator")
    p.add_argument("--train-jsonl", type=Path, required=True)
    p.add_argument("--val-jsonl", type=Path, required=True)
    p.add_argument("--holdout-jsonl", type=Path, required=True)
    p.add_argument("--out-dir", type=Path, required=True)
    p.add_argument("--manifest-out", type=Path, default=None)
    p.add_argument("--model-name", type=str, default=MODEL_NAME)
    p.add_argument("--epochs", type=int, default=5)
    args = p.parse_args(argv)

    cfg = TrainConfig(
        train_jsonl=args.train_jsonl,
        val_jsonl=args.val_jsonl,
        holdout_jsonl=args.holdout_jsonl,
        out_dir=args.out_dir,
        model_name=args.model_name,
        epochs=args.epochs,
    )
    train_rows, val_rows, holdout = prepare_splits(cfg)
    model, tokenizer, temps = train_and_calibrate(cfg, train_rows, val_rows)
    manifest = export_int8_onnx(model, tokenizer, temps, cfg.out_dir, model_name=cfg.model_name)
    manifest["train_rows"] = len(train_rows)
    manifest["real_val_rows"] = len(val_rows)
    manifest["holdout_eval"] = evaluate_holdout(cfg.out_dir, holdout, temps)
    (cfg.out_dir / "eval_summary.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    if args.manifest_out is not None:
        args.manifest_out.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
