# Goal watchdog real-session harness

Runs real interactive `omp --goal` sessions in isolated TUI sessions, with a temporary `PI_CODING_AGENT_DIR`, dedicated tmux sockets, and a local OpenAI-compatible model server. Each run stores its agent config, session JSONL, model log, and pane captures under `runs/` (gitignored).

## Scenarios

- `baseline`: fresh active goal with a plain text-only fake model. Expects one `[goal-watchdog]` nudge after the turn ends.
- `esc`: fresh active goal with a slow streaming fake model. Presses Escape mid-stream. This is the control for a normally pausable goal: the abort message appears and no watchdog nudge should follow.
- `resumed`: creates a goal session, calls `goal({op:"complete"})`, kills omp before goal-mode cleanup writes `mode_change none`, then resumes the journaled `goal complete` session. This reproduces the real bug: omp restores `goalModeEnabled` and reports the goal as active, so the watchdog nudges on resume and keeps nudging after Escape because `GoalRuntime.onTaskAborted` will not pause a complete goal.
- `cap`: fresh active goal with a model that makes one `read` tool call per turn. Expects the watchdog to send exactly 3 nudges and then stop. The pre-fix extension keeps nudging past 3 because every `tool_call` reset its stall counter, which reproduces the over-cap complaint.
- `cycle-complete`: first goal gets a nudge and completes via `goal({op:"complete"})`; a second goal is set while the completion turn is still streaming; its text-only turn should get a fresh nudge.
- `cycle-drop`: first goal gets a nudge and is dropped via `goal({op:"drop"})`; a second goal is set immediately after; its text-only turn should get a fresh nudge.

## Usage

```sh
# Reproduce the Esc / resume bug using the original committed extension
node test/goal-watchdog-real/run.ts --scenario resumed --extension-ref HEAD --expect reproduced

# Reproduce the over-cap nudge behavior
node test/goal-watchdog-real/run.ts --scenario cap --extension-ref HEAD --expect reproduced

# Verify the current working-tree extension is clean on the resumed scenario
node test/goal-watchdog-real/run.ts --scenario resumed --expect clean

# Baseline control
node test/goal-watchdog-real/run.ts --scenario baseline --extension-ref HEAD --expect ok

# Verify a new goal after completion/drop re-arms the watchdog
node test/goal-watchdog-real/run.ts --scenario cycle-complete --expect clean
node test/goal-watchdog-real/run.ts --scenario cycle-drop --expect clean
```

`--extension-ref <git-rev>` extracts `omp/.omp/agent/extensions/goal-watchdog.ts` from git into the run directory and loads it with `-e`. Without it, the harness loads the working-tree file. `--extension <path>` loads an arbitrary file.

The harness builds `cmd/fake-model` from the llama-swap checkout for the `baseline` and `esc` scenarios. Set `LLAMA_SWAP_DIR` or pass `--llama-swap-dir`; default is `~/repos/llm-inference/llama-swap`. The `cap`, `resumed`, `cycle-complete`, and `cycle-drop` scenarios use the harness's own scripted OpenAI SSE server and need no external model server.

Each run prints the run directory, writes `result.json` with the observed status and details, and stores the session JSONL and model log under `runDir`.

## Root cause found by the resumed scenario

A completed goal persists `mode_change goal` with `data.goal.status = "complete"` before goal-mode cleanup writes `mode_change none`. If a session is stopped or resumed in that window, `omp` restores `goalModeEnabled` from `mode === "goal"` without checking that the goal is complete. `sessionModes.getState()` then reports `goal.status === "active"` because it derives status from `goalModeEnabled`.

Two watchdog failures follow:
1. The watchdog nudges on resume for the completed zombie goal.
2. Pressing Escape cannot pause the completed goal: `GoalRuntime.onTaskAborted` requires `goal.status === "active"`, so it does not clear the restored mode or emit a paused update. The watchdog schedules another nudge after every aborted turn.

The cap bug is independent: `MAX_STALL_NUDGES = 3` counted only consecutive nudged turns with no tool calls. Any `tool_call` reset `noProgressNudges` to zero, so a session that calls tools between nudges could receive unlimited nudges.

The bounded watchdog counts every nudge for the current goal, up to 3. Tool calls and explicit user messages do not reset the count or arm the watchdog. A completed goal gets one completion-audit nudge (within the remaining budget), then disarms; a new goal id or a manual paused-to-active goal resume arms the watchdog with a fresh count. Restored completed zombie goals stay silent because the watchdog starts disarmed on a new session.

Observed with the committed baseline extension (`--extension-ref HEAD`):
- `resumed`: reproduced; one nudge on resume, then one nudge after Escape abort.
- `cap`: reproduced; five nudges with a tool call between each nudge.

Observed with the bounded working-tree extension:
- `resumed`: `clean`; zero nudges for the restored completed goal.
- `cap`: `clean`; exactly three nudges and then silence.
- `baseline`: `ok`; normal active goal still nudges.
- `esc`: `clean`; fresh active goal aborts on Escape and does not nudge again.
- `cycle-complete`: `clean`; a second goal set after completion gets a fresh nudge.
- `cycle-drop`: `clean`; a second goal set after a drop gets a fresh nudge.
