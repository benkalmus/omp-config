# Tool loop guard real-session harness

Runs real interactive `omp` sessions against a scripted OpenAI-compatible model server (`fake/fake-model`) to reproduce tool-loop-guard bugs end to end. Each run uses a temporary `PI_CODING_AGENT_DIR`, a dedicated tmux socket, and loads the hook with `-e` (working tree by default, or `--extension-ref HEAD` for the committed baseline). Session JSONL, server log, and `result.json` are written under `$TMPDIR/omp-loop-guard-runs/<stamp>-<scenario>` (override with `--out <dir>`). Keeping them out of the repo keeps generated copies of the hook out of the quality-gate corpus.

## Scenarios

- `interleaved`: an exact `bash` call repeats, the guard blocks it, then a `read` detour runs and the same `bash` call resumes. Baseline reproduces the block clearing; the fixed hook aborts and auto-continues once.
- `arg-drift`: `bash` arguments drift (`cat note.txt # pass N`, intent changes) while the result stays identical. Baseline fires notices but never blocks the drift; the fixed hook trips at `UNCHANGED_RESULT_LIMIT` and blocks the digit-normalized command shape.
- `alternating`: `bash` and `read` alternate on the same content. Baseline resets per-tool streaks; the fixed hook trips on sequence-independent counters.
- `sequence`: four distinct calls (`bash cat`, `read`, `bash grep`, `bash find`) repeat for three cycles with distinct results. The fixed hook trips the sequence detector or an earlier action counter.
- `thinking-loop`: the fake model streams repeated `reasoning_content` lines. The fixed hook aborts during `message_update`, before the message finalizes, and sends one recovery.
- `recover`: identical loop. The fixed hook aborts, sends one agent-attributed recovery message quoting the original request, and finishes when the model answers `done`.
- `runaway`: the model never leaves the loop. The fixed hook auto-continues `MAX_LOOP_RECOVERIES` (8) times, then stops the turn without another message.
- `silent-drift`: a `journalctl … | grep -viE … | tail` pipeline appends one exclusion term per call. Every result is `(no output, exit code 0)` and every command head stays `journalctl`. Baseline never trips because silent non-search successes are excluded; the fixed hook trips at `UNCHANGED_RESULT_LIMIT` and blocks the family.
- `subagent`: the main session spawns a `task` subagent whose own session loops on `bash`. The fixed hook aborts and auto-continues inside the child session with the child task prompt as the goal, then the child finishes `done`.

## Usage

```sh
# Reproduce the bugs against the committed hook
node test/tool-loop-guard-real/run.ts --scenario interleaved --extension-ref HEAD --expect reproduced
node test/tool-loop-guard-real/run.ts --scenario arg-drift --extension-ref HEAD --expect reproduced
node test/tool-loop-guard-real/run.ts --scenario alternating --extension-ref HEAD --expect reproduced
node test/tool-loop-guard-real/run.ts --scenario sequence --extension-ref HEAD --expect reproduced
node test/tool-loop-guard-real/run.ts --scenario thinking-loop --extension-ref HEAD --expect reproduced
node test/tool-loop-guard-real/run.ts --scenario recover --extension-ref HEAD --expect reproduced
node test/tool-loop-guard-real/run.ts --scenario runaway --extension-ref HEAD --expect reproduced
node test/tool-loop-guard-real/run.ts --scenario silent-drift --extension-ref HEAD --expect reproduced
node test/tool-loop-guard-real/run.ts --scenario subagent --extension-ref HEAD --expect reproduced

# Verify the working-tree hook is clean
node test/tool-loop-guard-real/run.ts --scenario interleaved --expect clean
node test/tool-loop-guard-real/run.ts --scenario arg-drift --expect clean
node test/tool-loop-guard-real/run.ts --scenario alternating --expect clean
node test/tool-loop-guard-real/run.ts --scenario sequence --expect clean
node test/tool-loop-guard-real/run.ts --scenario thinking-loop --expect clean
node test/tool-loop-guard-real/run.ts --scenario recover --expect clean
node test/tool-loop-guard-real/run.ts --scenario runaway --expect clean
node test/tool-loop-guard-real/run.ts --scenario silent-drift --expect clean
node test/tool-loop-guard-real/run.ts --scenario subagent --expect clean

# Write run artifacts to a chosen directory instead of $TMPDIR
node test/tool-loop-guard-real/run.ts --scenario silent-drift --expect clean --out /tmp/silent-drift-run
```

`--extension <path>` loads an arbitrary hook file. `--json` prints the result object. `--expect <status>` exits 1 when the observed status differs.
