#!/usr/bin/env python3
"""Trace analyzer & live viewer for metis-tier benchmark sessions.

Reads `sessions/*.jsonl` inside a task run directory and summarizes:
  - Phase turn & time breakdown (discovery, implementation, verification, commit, advisor)
  - Guard & friction hits (tool errors, [astcheck-guard], [tool-loop-guard], <advisory>)
  - Key reasoning (`thinking`) excerpts and decision timeline
  - Optional `--follow` mode for live tailing in a tmux pane
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path


def parse_ts(raw: str | None) -> float | None:
    if not raw:
        return None
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def classify_phase(tool_calls: list[tuple[str, dict]], saw_advisory: bool) -> str:
    if saw_advisory:
        return "advisor-rework"
    names = [n for n, _ in tool_calls]
    if not names:
        return "thinking-only"
    for name, args in tool_calls:
        if name == "eval" and "commit" in str(args.get("code", "")):
            return "commit"
        if name == "bash":
            cmd = str(args.get("command", ""))
            if "git commit" in cmd or "git add" in cmd or "git status" in cmd:
                return "commit"
            if any(k in cmd for k in ("go test", "go build", "go vet", "astcheck", "gofmt")):
                return "verify"
    if any(n in ("edit", "write") for n in names):
        return "implement"
    if all(n in ("read", "grep", "glob") for n in names):
        return "discovery"
    return "other"


def brief_call(name: str, args: dict) -> str:
    raw = args.get("command") or args.get("path") or args.get("pattern") or args.get("title") or args.get("i") or ""
    text = str(raw).replace("\n", " ").strip()
    return f"{name}({text[:70]})" if text else f"{name}()"


def find_session_file(target: Path) -> Path | None:
    if target.is_file():
        return target
    candidates = sorted(glob.glob(str(target / "**" / "sessions" / "*.jsonl"), recursive=True))
    # Ignore advisor sidecar jsonls
    main = [c for c in candidates if "__advisor" not in os.path.basename(c)]
    return Path(main[-1]) if main else None


def analyze(session_path: Path, show_thinking: int = 240) -> str:
    lines = session_path.read_text(errors="replace").splitlines()
    phase_turns: dict[str, int] = {}
    phase_secs: dict[str, float] = {}
    tool_errs = 0
    ast_guards = 0
    loop_guards = 0
    advisories: list[str] = []
    reasoning_notes: list[tuple[int, str, str, str]] = []

    saw_advisory = False
    prev_ts: float | None = None
    first_ts: float | None = None
    turn = 0

    for ln in lines:
        try:
            ev = json.loads(ln)
        except json.JSONDecodeError:
            continue
        ts = parse_ts(ev.get("timestamp"))
        if ts is not None and first_ts is None:
            first_ts = ts
        if ev.get("type") == "custom_message" and ev.get("customType") == "advisor":
            saw_advisory = True
            txt = str(ev.get("content", "")).strip().replace("\n", " ")
            if txt:
                advisories.append(txt[:260])
            prev_ts = ts or prev_ts
            continue

        if ev.get("type") != "message":
            continue
        msg = ev.get("message", {})
        role = msg.get("role")
        content = msg.get("content", [])

        if role == "user":
            txt = " ".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text") if isinstance(content, list) else str(content)
            if "<advisory" in txt:
                saw_advisory = True
                advisories.append(txt.strip()[:260].replace("\n", " "))
            prev_ts = ts or prev_ts
            continue

        if role == "developer":
            txt = str(content)
            if "[tool-loop-guard]" in txt:
                loop_guards += 1
            prev_ts = ts or prev_ts
            continue

        if role == "toolResult":
            if msg.get("isError"):
                tool_errs += 1
            txt = " ".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text") if isinstance(content, list) else str(content)
            if "[astcheck-guard]" in txt:
                ast_guards += 1
            prev_ts = ts or prev_ts
            continue

        if role != "assistant" or not isinstance(content, list):
            continue

        turn += 1
        dt = (ts - prev_ts) if (ts is not None and prev_ts is not None and ts >= prev_ts) else 0.0
        prev_ts = ts or prev_ts

        thinking_parts = [c.get("thinking", "") for c in content if isinstance(c, dict) and c.get("type") == "thinking"]
        text_parts = [c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text"]
        calls = [(c.get("name", "?"), c.get("arguments") or {}) for c in content if isinstance(c, dict) and c.get("type") == "toolCall"]

        phase = classify_phase(calls, saw_advisory)
        phase_turns[phase] = phase_turns.get(phase, 0) + 1
        phase_secs[phase] = phase_secs.get(phase, 0.0) + dt

        think_str = " ".join(t.strip() for t in thinking_parts if t.strip()).replace("\n", " ")
        text_str = " ".join(t.strip() for t in text_parts if t.strip()).replace("\n", " ")
        note = think_str or text_str
        call_summary = ", ".join(brief_call(n, a) for n, a in calls[:3]) or "(text)"
        if note and (phase in ("implement", "advisor-rework", "commit") or turn <= 3):
            reasoning_notes.append((turn, phase, call_summary, note[:show_thinking]))

    total_s = (prev_ts - first_ts) if (prev_ts is not None and first_ts is not None) else 0.0
    out = [
        f"=== Trace: {session_path.parent.parent.name} ({session_path.name}) ===",
        f"Turns: {turn} | Elapsed: {total_s:.1f}s ({total_s/max(turn,1):.1f}s/turn) | "
        f"Tool errors: {tool_errs} | astcheck-guard hits: {ast_guards} | tool-loop-guard hits: {loop_guards} | Advisories: {len(advisories)}",
        "",
        "Phase Breakdown:",
    ]
    for phase in ("discovery", "implement", "verify", "commit", "advisor-rework", "thinking-only", "other"):
        if phase in phase_turns:
            out.append(f"  {phase:15s}: {phase_turns[phase]:3d} turns | {phase_secs.get(phase, 0.0):6.1f}s")

    if advisories:
        out.append("\nAdvisories Received:")
        for idx, adv in enumerate(advisories, 1):
            out.append(f"  [{idx}] {adv}")

    core_notes = [n for n in reasoning_notes if n[1] != "advisor-rework"][:10]
    rework_notes = [n for n in reasoning_notes if n[1] == "advisor-rework"][:8]
    if core_notes or rework_notes:
        out.append("\nKey Reasoning / Decision Excerpts:")
        for t_idx, phase, call_summary, note in core_notes + rework_notes:
            out.append(f"  T{t_idx:02d} [{phase}] -> {call_summary}")
            out.append(f"      {note}")
    return "\n".join(out)


def follow(target: Path, poll_s: float = 2.0) -> None:
    seen = 0
    session_path: Path | None = None
    first_ts: float | None = None
    turn = 0
    print(f"Watching {target} for session events (Ctrl-C to stop)...", flush=True)
    while True:
        if session_path is None:
            session_path = find_session_file(target)
            if session_path is None:
                time.sleep(poll_s)
                continue
            print(f"Attached to {session_path}", flush=True)
        lines = session_path.read_text(errors="replace").splitlines()
        for ln in lines[seen:]:
            try:
                ev = json.loads(ln)
            except json.JSONDecodeError:
                continue
            ts = parse_ts(ev.get("timestamp"))
            if ts is not None and first_ts is None:
                first_ts = ts
            if ev.get("type") == "custom_message" and ev.get("customType") == "advisor":
                elapsed = (ts - first_ts) if (ts and first_ts) else 0.0
                print(f"[{elapsed:6.1f}s] ADVISORY: {str(ev.get('content', ''))[:180].replace(chr(10), ' ')}", flush=True)
                continue
            if ev.get("type") != "message":
                continue
            msg = ev.get("message", {})
            role = msg.get("role")
            content = msg.get("content", [])
            elapsed = (ts - first_ts) if (ts and first_ts) else 0.0
            if role == "assistant" and isinstance(content, list):
                turn += 1
                think = " ".join(c.get("thinking", "").strip() for c in content if isinstance(c, dict) and c.get("type") == "thinking").replace("\n", " ")
                calls = [brief_call(c.get("name", "?"), c.get("arguments") or {}) for c in content if isinstance(c, dict) and c.get("type") == "toolCall"]
                print(f"[{elapsed:6.1f}s] T{turn:02d} CALL: {', '.join(calls) or '(text)'}", flush=True)
                if think:
                    print(f"          THINK: {think[:180]}", flush=True)
            elif role == "user" and "<advisory" in str(content):
                print(f"[{elapsed:6.1f}s] ADVISORY: {str(content)[:180].replace(chr(10), ' ')}", flush=True)
        seen = len(lines)
        time.sleep(poll_s)


def main() -> None:
    ap = argparse.ArgumentParser(description="Summarize or live-tail metis-tier session reasoning traces.")
    ap.add_argument("target", type=Path, help="Run dir, task dir, or session .jsonl file")
    ap.add_argument("--follow", "-f", action="store_true", help="Live-tail thinking and tool calls")
    ap.add_argument("--max-chars", type=int, default=240, help="Max characters per reasoning excerpt")
    args = ap.parse_args()

    if args.follow:
        try:
            follow(args.target)
        except KeyboardInterrupt:
            return
        return

    session_path = find_session_file(args.target)
    if session_path is None:
        print(f"No session jsonl found under {args.target}", file=sys.stderr)
        sys.exit(1)
    print(analyze(session_path, show_thinking=args.max_chars))


if __name__ == "__main__":
    main()
