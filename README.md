# omp-config

Stow package for [omp](https://omp.sh), the `oh-my-pi` coding agent. It holds the global rules, subagent definitions, and runtime config.

## Quick start

```sh
git clone git@github.com:benkalmus/omp-config.git
cd omp-config
make stow
```

`make stow` validates prerequisites (`stow`, `go`, `node >= 22.18`, `npm`, `python3 3.11-3.14` with `ensurepip`/`venv`), runs `make install-tools` (`astcheck`, `shcheck`, `pycheck`, and `tscheck` into `$(go env GOPATH)/bin` or `GOBIN`), provisions and smoke-tests the Stage-2 duplicate-code adjudicator runtime in `~/.cache/omp/adjudicator` (`mode=suppress` globally by default; override per repository with `make disable-adjudicator TARGET=/path/to/repo`), links `~/.omp/agent` safely after backing up any real-file collisions, and warns if the analyzer bin directory is not yet on `PATH`. Pass `FORCE=1` to `make install-adjudicator` to rebuild the Python venv from scratch. The Go hooks rebuild `astcheck` when `tools/astcheck` or `tools/endpointcheck` changes, `shcheck-install` rebuilds `shcheck` when `tools/shcheck` changes, and `pycheck-install` refreshes `pycheck` when `tools/pycheck` changes. Python repositories also use `ruff` and `pyright` when present on `PATH`: run `make install-python` to install any missing ones (`brew` on macOS, `uv`/`pipx` on Linux, leaving existing installs untouched). TypeScript repositories need their project dependencies installed at the repository or package root; the adapter invokes `node_modules/.bin/tsc` directly. The harness never downloads dependencies during analysis.

## Layout

```text
omp/.config/omp-telegram/config.toml
omp/.config/omp-telegram/env.example
omp/.config/fish/conf.d/omp-collab.fish
omp/.config/omp-collab/Caddyfile
omp/.config/systemd/user/omp-collab-proxy.service
omp/.config/systemd/user/omp-collab-relay.service
omp/.config/systemd/user/omp-telegram.service
omp/.omp/agent/APPEND_SYSTEM.md
omp/.omp/agent/RULES.md
omp/.omp/agent/WATCHDOG.md
omp/.omp/agent/WATCHDOG.yml
omp/.omp/agent/config.yml
omp/.omp/agent/hooks/lib/adapters.ts
omp/.omp/agent/hooks/lib/adapters/go.ts
omp/.omp/agent/hooks/lib/adapters/python.ts
omp/.omp/agent/hooks/lib/adapters/sh.ts
omp/.omp/agent/hooks/lib/quality.ts
omp/.omp/agent/hooks/lib/snapshot.ts
omp/.omp/agent/hooks/post/astcheck-guard.ts
omp/.omp/agent/hooks/post/pycheck-install.ts
omp/.omp/agent/hooks/post/quality-gate.ts
omp/.omp/agent/hooks/post/shcheck-install.ts
omp/.omp/agent/keybindings.yml
omp/.omp/agent/agents/critic-behavior.md
omp/.omp/agent/agents/critic-style.md
omp/.omp/agent/skills/design-by-subtraction/SKILL.md
omp/.omp/agent/skills/rule-harvest/SKILL.md
tools/astcheck/go.mod
tools/astcheck/main.go
tools/astcheck/main_test.go
tools/pycheck/pycheck.py
tools/shcheck/go.mod
tools/shcheck/main.go
tools/tscheck/package.json
tools/tscheck/tscheck.js
tools/tscheck/README.md
tools/build-collab.sh
```

Stow links each file into `~/.omp/agent/` and `~/.config/hindsight/`. The Makefile passes `--no-folding`, so both parents stay real directories. omp writes databases and caches beside the stowed files.

## Setup

### This branch: Mnemopi

This branch uses Mnemopi with `llmMode: smol` and `scoping: per-project-tagged`.
Mnemopi stores memories in local SQLite.
Embeddings run locally. This setup needs no Hindsight server.
Project memories stay scoped to the working directory. Recall also includes explicitly saved global memories.

### At-home setup on `main`: Hindsight

The Hindsight setup below stays intact for `main`. Keep this branch's Mnemopi overrides separate when rebasing onto `main`.

omp needs only the stow in Quick start. The Hindsight memory server needs one more step, after `make stow` has linked `omp/.config/hindsight/` to `~/.config/hindsight/`:

```sh
cp ~/.config/hindsight/.env.example ~/.config/hindsight/.env
# fill in HINDSIGHT_API_LLM_API_KEY=<your OpenRouter key>
docker compose -f ~/.config/hindsight/docker-compose.yml up -d
curl -fsS http://localhost:8888/health
```

Only after the health check returns 200:

```sh
omp config set memory.backend hindsight
omp config set hindsight.apiUrl http://localhost:8888
```

`.env` is gitignored; `.env.example` is tracked. The first image pull is about 9 GB. The server keeps no auth token, so omp needs no key itself; the key lives only inside the container.

## Telegram bridge

`omp-telegram` is a separate daemon that drives omp over RPC protocol v2 from Telegram. It is not an omp plugin, so `omp plugin install` cannot install it. Source: [fcying/omp-telegram](https://github.com/fcying/omp-telegram). This config targets v0.16.0.

The binary and runtime state stay outside the repo. Only the config and the unit are tracked here.

| Path | Tracked | Purpose |
|---|---|---|
| `~/tool/omp-telegram/omp-telegram` | no | release binary |
| `~/.config/omp-telegram/config.toml` | yes, via stow | bridge settings |
| `~/.config/omp-telegram/env` | no | bot token and allowlists, mode 0600 |
| `~/.config/systemd/user/omp-telegram.service` | yes, via stow | user unit |
| `~/.local/share/omp-telegram` | no | database, logs, attachments |
| `~/omp-telegram/workspaces` | no | default workspace root |

Install the release binary and verify the checksum before extracting:

```sh
mkdir -p ~/tool/omp-telegram
curl -fsSL -o /tmp/omp-telegram.txz \
  https://github.com/fcying/omp-telegram/releases/download/v0.16.0/omp-telegram-linux-amd64.txz
sha256sum /tmp/omp-telegram.txz
# compare against the amd64 line in the release SHA256SUMS
tar -xJf /tmp/omp-telegram.txz -C ~/tool/omp-telegram
~/tool/omp-telegram/omp-telegram -v
```

After `make stow`, create the env file from the example and fill in the token and numeric Telegram IDs:

```sh
cp ~/.config/omp-telegram/env.example ~/.config/omp-telegram/env
chmod 600 ~/.config/omp-telegram/env
```

Validate and start:

```sh
~/tool/omp-telegram/omp-telegram -c ~/.config/omp-telegram/config.toml --check
systemctl --user daemon-reload
systemctl --user enable --now omp-telegram.service
loginctl enable-linger "$USER"
```

`--check` validates the config and finds the `omp` executable. It does not test the Telegram token or model auth. Linger keeps the unit running after logout and across reboots.

Useful commands from the phone: `/new <path>`, `/move <abs path>`, `/resume [id]`, `/bindings`, `/status`, `/model`, `/thinking`, `/compact`, `/stop`, `/queue`, `/followup`, `/export`, `/help`.

Operate it with:

```sh
systemctl --user status omp-telegram.service
journalctl --user -u omp-telegram -f
systemctl --user restart omp-telegram.service
```

Security notes:

- `allowed_users` and `allowed_chats` must be set to your numeric IDs. An empty list leaves the bot unusable by design.
- The token stays in `~/.config/omp-telegram/env`. Never commit it.
- `progress_mode = "verbose"` sends unredacted tool arguments to Telegram. Keep `summary` unless you need the detail.
- Only one poller may use a bot token. Do not run a webhook alongside the service.

Troubleshooting:

- `omp.binary executable not found`: the unit PATH lacks the binary. `binary = "omp"` resolves through `PATH`, so point `Environment=PATH=` at the directory that holds omp on that machine.
- Bot silent after a fresh clone: `make stow` must have linked `config.toml`, and `env` must exist with mode 0600.

## Local Collab

`/collab` runs through a local relay and Caddy TLS proxy on the tailnet. Nothing goes to `my.omp.sh`. Caddy listens only on `100.64.0.1:8443`; the relay listens on `127.0.0.1:7466`. `opti.local` and the LAN interface are not used.

Runtime files live outside the repo under `~/.local/share/omp-collab/`: `web/`, `omp-collab-relay`, `VERSION`, and `caddy/`. The source and Bun install cache stay under `~/.cache/omp-collab-build` so rebuilds stay fast. The build follows the installed `omp` version. `make collab` reads `omp --version`, builds `web/` and the relay from the matching `v<version>` tag, writes `VERSION`, and restarts both units. Run it after every omp update.

First install:

```sh
make stow
make collab
systemctl --user enable --now omp-collab-relay.service omp-collab-proxy.service
```

Caddy creates its local root CA on first start at `~/.local/share/omp-collab/caddy/pki/authorities/local/root.crt`. Fish sources `omp/.config/fish/conf.d/omp-collab.fish`, which exports `NODE_EXTRA_CA_CERTS` for omp because Bun does not use the system CA store. Open a new fish shell after the certificate exists.

Trust the same root on Android: send `root.crt` with KDE Connect, then Settings > Security & privacy > More security settings > Encryption & credentials > Install a certificate > CA certificate > Install anyway (labels vary by OEM). Chrome trusts user CAs, so the collab page and home-screen shortcut work. Remove it later from the same screen.

Run `/collab` inside an omp session. The printed link uses `https://100.64.0.1:8443/`. `collab.autoStart` is `"off"`, so only sessions where `/collab` is run are shared. A full link can prompt and interrupt; `/collab view` gives read-only links.

Verify:

```sh
ss -ltnp | grep -E '7466|8443'
curl --cacert ~/.local/share/omp-collab/caddy/pki/authorities/local/root.crt https://100.64.0.1:8443/
```

## Runtime toggles

| Setting | Effect |
|---|---|
| `bash.gitGuard: true` | In the main checkout, refuses `git stash` (except `list`/`show`/`create`), `reset --hard`, `reset` to another commit, `switch`, branch `checkout`, and path `restore`. In a linked worktree, discarded changes are saved to `refs/omp/discarded` first. |
| `checkpoint.enabled: true` | The `checkpoint`/`rewind` pair: mark investigation state, then collapse it into a report. Conversation state, not filesystem snapshots. |
| `task.isolation.enabled: true` | Task items may set `isolated: true`. Patch merge applies to the parent checkout; a failed merge keeps recovery artifacts. `omp worktree clear --all` removes managed workspaces, including kept-alive leftovers. |
| `prewalk.enabled: false` | Prewalk is off. `prewalk.auto: suggest` logs judge decisions only; no judge role is configured yet. |
| `autolearn.enabled: true` | Experimental. Lesson-capture guidance, `manage_skill`, and with a memory backend the `learn` tool. Managed skills land in `~/.omp/agent/managed-skills`; any authored skill overrides them. |

## Lean implementer loop

The default loop is one main session with deterministic verification gates, post-edit Go AST feedback, a sparse mid-run advisor, and a final read-only advisor. omp has no selectable primary agent, so the main-session procedure lives in `APPEND_SYSTEM.md`.

| Role | omp | Why |
|---|---|---|
| implementer | `~/.omp/agent/APPEND_SYSTEM.md` | Appended to the main session prompt. Task subagents and advisors do not receive it. |
| mid-run advisor | `WATCHDOG.yml` | Read-only trajectory check every 20 primary turns; can interrupt live work with a `blocker`. |
| final advisor | `WATCHDOG.md` + `WATCHDOG.yml` | Read-only final review attached to the main session; runs at agent-end. |
| critic-behavior | `agents/critic-behavior.md` | Manual read-only behavior review with `bash` for test runs; not part of the default loop. |
| critic-style | `agents/critic-style.md` | Manual style review for repositories with a `STYLE.md`. |
| review annotations | `skills/rule-harvest/SKILL.md` | Triages marker origin, discusses ambiguous clusters and conflicts with you, then proposes global `RULES.md` rules, managed skills, or memory. |

omp has no `permissions` block. It restricts a task agent by its `tools` list. The global `bash.patterns` deny list in `config.yml` blocks inline scripts, `.env` reads, and destructive shell for every session. A tool the agent does not hold is unavailable. A shell pattern outside that list is still a contract rule in the agent body, not an enforcement point.

`task.structured` is on in `config.yml`. Each subagent result is available at `agent://<id>` after the spawn returns.

### Advisor and hooks

The advisor roster defines two entries. The `Mid-run trajectory advisor` uses `reviewMode: turn`, `reviewInterval: 20`, `syncBacklog: 1`, `maxNotesPerUpdate: 1`, and `tools: [read]`. It checks every 20 primary turns, raises `concern` for material risk, and raises `blocker` for clear wasted work or broken output so it can interrupt a live turn. The `Final senior code advisor` uses `reviewMode: agent-end`, `syncBacklog: strict`, `maxNotesPerUpdate: 2`, and `tools: [read]`. It reviews the accumulated work once at the final yield, and `strict` makes the primary wait for that final review. With the default `advisor.continueSeverity: concern`, a concern can request one continuation; a blocker can also start a turn. `modelRoles.advisor` is set in `config.yml`, and the final review priorities live in `WATCHDOG.md`.

`omp/.omp/agent/hooks/post/astcheck-guard.ts` runs the language adapter layer after each supported `edit` or `write`. The Go adapter in `hooks/lib/adapters/go.ts` runs `astcheck -dir <unit> -file <file> -shallow` on the working tree and compares against a `HEAD` snapshot from `hooks/lib/snapshot.ts`. The Python adapter in `hooks/lib/adapters/python.ts` runs `pycheck`, `ruff check`, and `pyright --outputjson --project <repo root>`. The TypeScript/JavaScript adapter in `hooks/lib/adapters/ts.ts` runs `tools/tscheck/tscheck.js` with the project's pinned TypeScript compiler library and adds findings from the project's local `node_modules/.bin/tsc` and ESLint binary when present. It adds `[astcheck-guard]` context only for violations or execution errors and stays silent on clean files. `omp/.omp/agent/hooks/post/pycheck-install.ts` uses `hooks/lib/pycheck.ts` to refresh `pycheck` at session start and after edits to `tools/pycheck`. `make stow` also runs `make install-tools`.

`omp/.omp/agent/hooks/post/quality-gate.ts` intercepts main-session commits, maps touched files to adapter units, snapshots `HEAD` and the staged index (or working tree), and diffs normalized reports from `hooks/lib/quality.ts`. It defaults to `strict`, which blocks universal findings such as new hotspots, pass-through wrappers, single-use types, spaced subtests, new suppression directives, test skips, unused private functions, and adapter failures. Refactor-only findings warn in `strict` mode. `/gate <advisory|strict|refactor|off>` or `OMP_GATE_MODE` selects the mode.

Duplicate-code findings across Go, Python, TypeScript, and Bash (`shcheck`) can be adjudicated by the repo-bundled `int8` ONNX model (`tools/adjudicator/model/`) before the guard or gate acts on them:

```bash
# 1. One-time machine setup (builds ~/.cache/omp/adjudicator/venv with Python <= 3.14, copies model, runs smoke check):
make stow install-adjudicator

# 2. Enable in any target repository (writes adjudicator.mode in <repo>/.omp-quality.json; MODE=suppress|shadow|off):
make enable-adjudicator TARGET=/path/to/repo
# Or toggle interactively inside omp:
#   /adjudicator suppress | shadow | off | status
```

`adjudicator.mode` defaults to `off` (`OMP_ADJUDICATOR_MODE` overrides it per process). When the runtime venv, worker, or model is absent on a machine that has not run `make install-adjudicator`, the adjudicator disables itself and findings pass through unchanged, with one advisory note naming the missing artifact per process. Offline training dependencies live separately in `tools/adjudicator/requirements-train.txt`. `ADJUDICATOR_PYTHON=...` overrides the interpreter used for the venv.

Python and TypeScript/JavaScript findings are blocking by default in `strict` mode:

```json
{ "enforcement": "block" }
```

Set `enforcement` to `advisory` in `.omp-quality.json` to migrate an existing repository without blocking on its current findings. An explicit advisory category list can restrict blocking further.

The optional settings file also tunes analyzer behavior:

```json
{
  "referenceCorpus": "unit",
  "referenceRoots": ["src", "tests"],
  "pyrightProfile": "basic",
  "ruffProfile": "default",
  "privateUnderscore": false,
  "enforcement": "block",
  "testSkipWrappers": ["stressTest"],
  "analysisTimeoutMs": 30000,
  "blockingCategories": [
    "complexity",
    "pass-through",
    "single-use",
    "spaced-subtest",
    "suppression",
    "test-skip",
    "dead-private",
    "rule"
  ]
}
```

`analysisTimeoutMs` bounds Python and TypeScript analysis. The default is 30 seconds; `0` disables the timeout. A timeout is reported as an analyzer failure with the tool name and timeout message rather than producing a partial result.

`referenceCorpus` chooses the reference scope:

- `unit`, the default: only touched unit files plus their direct module siblings.
- `package`: files under the nearest project manifest, such as `pyproject.toml`, `package.json`, `tsconfig.json`, or `jsconfig.json`.
- `repo`: explicit repository-wide reference analysis under `referenceRoots`; global packages and virtual environments remain excluded unless their directories are configured as roots.

Both the base snapshot and the current corpus use the chosen reference scope. The gate reports the scope in failure output and does not silently scan `node_modules`, `.venv`, `dist`, or build output.

Python and TS/JS use `block` enforcement by default in `strict` mode. All supported category findings block a commit: complexity, pass-through wrappers, single-use parameter bags, spaced subtests, suppressions, test skips, dead private symbols, and type/lint rule findings. Set `enforcement: "advisory"` and a narrower `blockingCategories` list while migrating an existing repository that already contains findings. After its cleanup commit, remove the advisory escape or widen `blockingCategories`.

Pyright mode is part of the analyzer profile. Basic mode blocks errors. Strict mode also reports configured warning categories as findings. Ruff's profile is controlled by the documented `ruffProfile` value, not ambient global config.

TypeScript projects are declared when they contain `tsconfig.json` or a package using TypeScript. A declared project without `node_modules/.bin/tsc` produces a hard error that names the missing compiler. External linters are not downloaded; if ESLint is configured locally and its binary is present, it supplies JSON findings. JS-only repositories do not need a TypeScript compiler unless the project manifest requires it.

Python runs cover direct `.py` and `.pyi` files in each touched unit directory by default, mirroring Go's shallow package scan. Check `tools/tscheck/README.md` for analyzer output and limitations.

### Pilot results and known limits

Advisory scans completed without crashes over two real projects:

- `llm-inference/livekit-omp`: Python analyzer reported 367 production functions and no dead-private, single-use, suppression, or test-skip findings. It reported six complexity hotspots and one pass-through wrapper; all are legacy/refactor candidates rather than new blocking proof.
- `llm-inference/llama-swap/ui`: TypeScript analyzer reported 856 production functions and ten wrapper candidates, two single-use candidates (`SdcppJob`, `StoredConversation`), ten suppressions, and one possible dead-private candidate in framework-generated Svelte code. The Svelte sidebar finding is a known false positive because `.svelte` files are outside the TypeScript/JavaScript source contract.

Both pilots were initially run advisory. The final configuration promotes Python and TS/JS findings to blocking by default, so an adoption migration in an existing repository should either clean those findings in a refactor commit or set `.omp-quality.json` to `{ "enforcement": "advisory" }` temporarily. The limitations to expect are:

- TS/JS symbol references are identifier-level, not binding-resolved. Same-name symbols in unrelated files can mask dead-private candidates.
- TS/JS does not parse Svelte component source. A symbol used only by Svelte templates can look unused.
- Python dynamic behavior, including `getattr`, `setattr`, star imports, and importlib registration, is not resolved.
- Cross-language reference modes require the same corpus for the base and current reports. Repo-wide checks are opt-in; ordinary post-edit analysis remains scoped.

`omp/.omp/agent/hooks/post/tool-loop-guard.ts` stops repeated tool-call loops. It keeps a rolling window of the last `OBSERVATION_WINDOW` tool results: a call repeated with the same result trips at `IDENTICAL_CALL_LIMIT`, a result repeated across different arguments or tools trips at `UNCHANGED_RESULT_LIMIT`, and a per-signature action counter outside the window catches rotations such as `grep` then `rg` on the same target; a signature absent from the recent window restarts at one, so scattered calls do not accumulate. The action counter ignores matching output, so three semantic variants trip even when their result is identical; exact repeated calls stay with the identical-call threshold. A cycle of two to six distinct actions repeated three times also trips, covering alternating and multi-step rotations. Qwen4 model IDs use the stricter `QWEN4_IDENTICAL_CALL_LIMIT` and `QWEN4_UNCHANGED_RESULT_LIMIT` profile. Counters do not reset when another tool or call is interleaved, the per-call intent field (`i`) is excluded from call identity, and digit-normalized command shapes catch drifting arguments such as changing `sed` line ranges (a silent `bash` success counts toward the unchanged-result limit only when its command head, after `cd` prefixes and assignments, produced that same result more than once in the window, and `wait` calls are ignored). Each session, including each subagent, has its own guard state, blocked calls, and recovery budget. On a trip the guard blocks the repeated calls, shapes, and action signatures until operator input or real progress, aborts the turn, and auto-continues with an agent-attributed message that quotes the stopped call and the original request and names the allowed next actions. The recovery budget is capped at `MAX_LOOP_RECOVERIES` (8) and resets only after a successful file edit, verification, or final text answer; reads do not refill it. Repeated trips escalate the instruction. Recovery templates cycle round-robin through every variant, and the index survives progress and run resets, so a template is not reused until every variant has been used. A repeated short line across assistant thinking blocks also trips the same recovery path as a thinking loop. A `message_update` handler counts prose lines, sentences, and 3 to 8 word phrases in `thinking_delta` events. Sentence repeats are counted in a 12-sentence window, so the same step scattered through a longer plan does not trip. Five repeats do not trip; the line and sentence limits are 6. It aborts the stream when an exact line or sentence reaches its repeat limit, or when an exact phrase repeats `THINKING_PHRASE_REPEAT_LIMIT` times consecutively inside one sentence. Fenced code blocks are skipped, so repeated code lines in snippets are not counted. This catches sentences repeated inside a paragraph, long sentences repeated on separate lines, and phrases repeated inside one line. Matching preserves punctuation and exact wording: punctuation variants, paraphrases, semantics, and token-level degeneration are out of scope. The stop happens before the assistant message finalizes; the final `assistant_message` check remains as the fallback for providers that emit only `thinking_end`. Each trip appends a `tool-loop-guard.thinking-loop` custom session entry with the stage, kind, repeat count, matched text, and the last 2000 characters of thinking, so the exact loop can be inspected after the session. Run its unit tests with `node --test test/tool-loop-guard.test.ts`; real-session fake-model scenarios are in `test/tool-loop-guard-real/run.ts`.

## Keybindings

omp has no leader key, so each binding is one chord. Action ids come from `packages/tui/src/app-keybindings.ts`.

| Previous action | Key | omp action |
|---|---|---|
| `session.list` | `Ctrl+S` | `app.session.resume` |
| `model.list` | `Ctrl+O` | `app.model.selectTemporary` |
| `session.new` | `Ctrl+N` | `app.session.new` |
| `session.toggle.thinking` | `Ctrl+Y` | `app.thinking.toggle` |
| tool output expand | `Alt+O` | `app.tools.expand` |

`app.session.observe` is a legacy alias of `app.agents.hub`, and both default to `Ctrl+S`. The alias is disabled so `Ctrl+S` opens the session picker.

## Instruction files breakdown

| File | Main session | Task subagent | Advisor |
|---|---|---|---|
| `~/.omp/agent/APPEND_SYSTEM.md` | yes | no | no |
| `~/.omp/agent/RULES.md` | yes | yes | yes |
| Project `AGENTS.md` | yes | no | yes |
| `.omp/RULES.md` (project) | yes | yes | yes |
| Agent definition body | no | yes, for that agent | no |
| `WATCHDOG.md` / `WATCHDOG.yml` | no | no | yes |

