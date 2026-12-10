# omp-config

Stow package for [omp](https://omp.sh), the `oh-my-pi` coding agent. It holds the global rules, subagent definitions, and runtime config.

## Quick start

```sh
git clone git@github.com:benkalmus/omp-config.git
cd omp-config
make stow
```

## Layout

```text
omp/.config/omp-telegram/config.toml
omp/.config/omp-telegram/env.example
omp/.config/systemd/user/omp-telegram.service
omp/.omp/agent/APPEND_SYSTEM.md
omp/.omp/agent/RULES.md
omp/.omp/agent/WATCHDOG.md
omp/.omp/agent/WATCHDOG.yml
omp/.omp/agent/config.yml
omp/.omp/agent/keybindings.yml
omp/.omp/agent/agents/critic-behavior.md
omp/.omp/agent/agents/critic-structure.md
omp/.omp/agent/agents/critic-style.md
omp/.omp/agent/agents/subtractor.md
omp/.omp/agent/skills/design-by-subtraction/SKILL.md
omp/.omp/agent/skills/rule-harvest/SKILL.md
```

Stow links each file into `~/.omp/agent/` and `~/.config/hindsight/`. The Makefile passes `--no-folding`, so both parents stay real directories. omp writes databases and caches beside the stowed files.

## Setup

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

## Runtime toggles

| Setting | Effect |
|---|---|
| `bash.gitGuard: true` | In the main checkout, refuses `git stash` (except `list`/`show`/`create`), `reset --hard`, `reset` to another commit, `switch`, branch `checkout`, and path `restore`. In a linked worktree, discarded changes are saved to `refs/omp/discarded` first. |
| `checkpoint.enabled: true` | The `checkpoint`/`rewind` pair: mark investigation state, then collapse it into a report. Conversation state, not filesystem snapshots. |
| `task.isolation.enabled: true` | Task items may set `isolated: true`. Patch merge applies to the parent checkout; a failed merge keeps recovery artifacts. `omp worktree clear --all` removes managed workspaces, including kept-alive leftovers. |
| `prewalk.enabled: true` | New sessions hand off to `@smol` at the first `edit`/`write`. `/prewalk off` cancels live. |
| `autolearn.enabled: true` | Experimental. Lesson-capture guidance, `manage_skill`, and with a memory backend the `learn` tool. Managed skills land in `~/.omp/agent/managed-skills`; any authored skill overrides them. |

## Author-critic loop

The loop uses one main session and three task subagents. omp has no selectable primary agent, so the main-session procedure lives in `APPEND_SYSTEM.md`.

| Role | omp | Why |
|---|---|---|
| implementer | `~/.omp/agent/APPEND_SYSTEM.md` | Appended to the main session prompt. Task subagents and advisors do not receive it. |
| critic-structure | `agents/critic-structure.md` | Read-only task agent, discovered by name. |
| critic-behavior | `agents/critic-behavior.md` | Read-only task agent with `bash` for test runs. |
| subtractor | `agents/subtractor.md` | Task agent with `blocking: true`, so it runs in the foreground. |
| review annotations | `agents/critic-style.md` + `skills/rule-harvest/SKILL.md` | `critic-style` enforces a repository's `STYLE.md` when one exists; `rule-harvest` triages marker origin, discusses ambiguous clusters and conflicts with you, then proposes global `RULES.md` rules, managed skills, or memory. |

`async.enabled` defaults to `true`, so the two critics return in the background and the user keeps talking to the implementer. The subtractor declares `blocking: true`, so nothing writes beside it.

omp has no `permissions` block. It restricts a task agent by its `tools` list. The global `bash.patterns` deny list in `config.yml` blocks inline scripts, `.env` reads, and destructive shell for every session. A tool the agent does not hold is unavailable. A shell pattern outside that list is still a contract rule in the agent body, not an enforcement point.

`task.structured` is on in `config.yml`. Each subagent result is available at `agent://<id>` after the spawn returns.

### Advisor

The advisor is not a fourth critic. It attaches to the main session and steers the implementer back to the approved plan while the turn runs. The roster uses `reviewMode: turn`, `reviewInterval: 1`, and `syncBacklog: off`, so it never blocks the final answer. Only a `blocker` interrupts a running turn. A `concern` waits for the next boundary. `modelRoles.advisor` maps to the cheap `smol` model. `critic-behavior` still owns the verdict.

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

