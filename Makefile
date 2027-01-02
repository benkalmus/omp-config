PACKAGES := omp
REPO_ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))

# numpy 2.4.0 requires Python >= 3.11 and onnxruntime 1.32.0 ships wheels for Python <= 3.14.
ADJUDICATOR_PYTHON ?= $(shell command -v python3.14 2>/dev/null || command -v python3.13 2>/dev/null || command -v python3.12 2>/dev/null || command -v python3.11 2>/dev/null || command -v python3)
NODE ?= node
ADJUDICATOR_CACHE := $(HOME)/.cache/omp/adjudicator
GOBENCH_CACHE := $(HOME)/.cache/omp/gobench
TARGET ?= .
MODE ?= suppress
FORCE ?= 0

.PHONY: all stow unstow restow check-prereqs check-path backup install-tools install-adjudicator enable-adjudicator disable-adjudicator install-gobench install-python collab

all: stow

TOOLS_BIN = $(shell if command -v go >/dev/null 2>&1; then bin=$$(go env GOBIN); echo "$${bin:-$$(go env GOPATH)/bin}"; else echo "$(HOME)/go/bin"; fi)

check-prereqs:
	@missing=""; \
	for cmd in stow go npm; do \
		command -v "$$cmd" >/dev/null 2>&1 || missing="$$missing $$cmd"; \
	done; \
	if ! command -v "$(NODE)" >/dev/null 2>&1; then \
		missing="$$missing node(>=22.18)"; \
	else \
		node_ver=$$("$(NODE)" --version 2>/dev/null | tr -d '\r'); \
		node_ok=$$(printf '%s\n' "$$node_ver" | awk -F'[v.]' 'NF>=3 && (($$2+0==22 && $$3+0>=18) || ($$2+0==23 && $$3+0>=6) || $$2+0>=24) {print 1}'); \
		if [ "$$node_ok" != "1" ]; then \
			missing="$$missing node(>=22.18,found:$${node_ver:-unknown})"; \
		fi; \
	fi; \
	if [ -z "$(ADJUDICATOR_PYTHON)" ] || ! command -v "$(ADJUDICATOR_PYTHON)" >/dev/null 2>&1; then \
		missing="$$missing python3(3.11-3.14)"; \
	else \
		py_ver=$$("$(ADJUDICATOR_PYTHON)" --version 2>&1 | awk '{print $$2}'); \
		case "$$py_ver" in \
			3.11|3.11.*|3.12|3.12.*|3.13|3.13.*|3.14|3.14.*) \
				if ! "$(ADJUDICATOR_PYTHON)" -m ensurepip --version >/dev/null 2>&1; then \
					missing="$$missing python3-venv"; \
				fi ;; \
			*) \
				missing="$$missing python3(3.11-3.14,found:$${py_ver:-unknown})" ;; \
		esac; \
	fi; \
	if [ -n "$$missing" ]; then \
		echo "[omp-config] Missing required prerequisites for make stow:$$missing" >&2; \
		if [ "$$(uname -s)" = "Darwin" ]; then \
			echo "  macOS (Homebrew): brew install stow go node python@3.13" >&2; \
		elif command -v pacman >/dev/null 2>&1; then \
			echo "  Arch/CachyOS:      pacman -S --needed stow go nodejs npm python" >&2; \
		elif command -v apt-get >/dev/null 2>&1; then \
			echo "  Debian/Ubuntu:    apt-get install -y stow golang-go python3 python3-venv  (plus Node.js >= 22.18 via nvm/fnm/NodeSource)" >&2; \
		fi; \
		exit 1; \
	fi

check-path:
	@case ":$$PATH:" in \
		*":$(TOOLS_BIN):"*) ;; \
		*) \
			echo "[omp-config] NOTE: $(TOOLS_BIN) is not on PATH yet. Add it to your shell config:"; \
			echo "  export PATH=\"$(TOOLS_BIN):\$$PATH\"" ;; \
	esac; \
	if ! command -v ruff >/dev/null 2>&1 || ! command -v pyright >/dev/null 2>&1; then \
		echo "[omp-config] Optional Python linters (ruff/pyright) not found; run 'make install-python' when working on Python repos."; \
	fi

# Build analyzers and the Stage-2 adjudicator runtime BEFORE touching ~/.omp/agent,
# then back up real-file collisions, link with --no-folding, and verify PATH last.
stow: check-prereqs install-tools install-adjudicator
	@$(MAKE) --no-print-directory backup
	@for pkg in $(PACKAGES); do \
		echo "Stowing $$pkg..."; \
		stow -v -R --no-folding -t $(HOME) $$pkg; \
	done
	@$(MAKE) --no-print-directory check-path

# Back up only genuine collisions: a real file standing under real directories.
# Anything living under a symlink belongs to stow's subtree and is left alone.
backup:
	@for pkg in $(PACKAGES); do \
		( cd $$pkg && find . -mindepth 1 \( -type f -o -type l \) | sed 's|^\./||' | while IFS= read -r f; do \
			tgt="$(HOME)/$$f"; \
			d="$$tgt"; owned=0; \
			while [ "$$d" != "$(HOME)" ] && [ "$$d" != "/" ]; do \
				d=$$(dirname "$$d"); \
				if [ -L "$$d" ]; then owned=1; break; fi; \
			done; \
			if [ $$owned -eq 0 ] && [ -e "$$tgt" ] && [ ! -L "$$tgt" ]; then \
				suffix=".bak.$$(date +%Y%m%d%H%M%S)"; \
				echo "Collision on $$tgt, backing up to $$tgt$$suffix..."; \
				mv "$$tgt" "$$tgt$$suffix"; \
			fi; \
		done ); \
	done

unstow:
	@for pkg in $(PACKAGES); do \
		echo "Unstowing $$pkg..."; \
		stow -v -D --no-folding -t $(HOME) $$pkg; \
	done

install-tools: check-prereqs
	go -C tools/astcheck install .
	go -C tools/shcheck install .
	mkdir -p "$(TOOLS_BIN)"
	install -m755 tools/pycheck/pycheck.py "$(TOOLS_BIN)/pycheck"
	for f in tools/pycheck/_pycheck_*.py; do install -m644 "$$f" "$(TOOLS_BIN)/$$(basename "$$f")"; done
	npm --prefix tools/tscheck ci --no-audit --no-fund
	chmod +x "$(REPO_ROOT)/tools/tscheck/tscheck.js"
	ln -sf "$(REPO_ROOT)/tools/tscheck/tscheck.js" "$(TOOLS_BIN)/tscheck"

# Install the bundled int8 ONNX dup-code adjudicator and its Python <= 3.14 runtime venv,
# then verify inference end-to-end. Skips venv rebuild when requirements.txt + Python match
# (pass FORCE=1 to force a clean venv rebuild).
install-adjudicator: check-prereqs
	@set -e; \
	mkdir -p "$(ADJUDICATOR_CACHE)"; \
	req_hash=$$({ "$(ADJUDICATOR_PYTHON)" --version 2>&1; cat tools/adjudicator/requirements.txt; } | { command -v sha256sum >/dev/null 2>&1 && sha256sum || shasum -a 256; } | awk '{print $$1}'); \
	if [ "$(FORCE)" = "1" ] || [ ! -x "$(ADJUDICATOR_CACHE)/venv/bin/python" ] || [ ! -f "$(ADJUDICATOR_CACHE)/.venv.stamp" ] || [ "$$(cat "$(ADJUDICATOR_CACHE)/.venv.stamp")" != "$$req_hash" ]; then \
		echo "[adjudicator] Provisioning Python venv at $(ADJUDICATOR_CACHE)/venv..."; \
		[ ! -e "$(ADJUDICATOR_CACHE)/.venv.stamp" ] || rm "$(ADJUDICATOR_CACHE)/.venv.stamp"; \
		"$(ADJUDICATOR_PYTHON)" -m venv --clear "$(ADJUDICATOR_CACHE)/venv"; \
		"$(ADJUDICATOR_CACHE)/venv/bin/python" -m pip install --quiet --upgrade pip; \
		"$(ADJUDICATOR_CACHE)/venv/bin/python" -m pip install --quiet -r tools/adjudicator/requirements.txt; \
		printf '%s\n' "$$req_hash" > "$(ADJUDICATOR_CACHE)/.venv.stamp"; \
	fi
	install -m755 tools/adjudicator/adjudicator_worker.py "$(ADJUDICATOR_CACHE)/adjudicator_worker.py"
	install -m644 tools/adjudicator/model/adjudicator_int8.onnx "$(ADJUDICATOR_CACHE)/adjudicator_int8.onnx"
	install -m644 tools/adjudicator/model/tokenizer.json "$(ADJUDICATOR_CACHE)/tokenizer.json"
	install -m644 tools/adjudicator/model/calibration.json "$(ADJUDICATOR_CACHE)/calibration.json"
	install -m644 tools/adjudicator/model/fallback_adjudicator_int8.onnx "$(ADJUDICATOR_CACHE)/fallback_adjudicator_int8.onnx"
	install -m644 tools/adjudicator/model/fallback_tokenizer.json "$(ADJUDICATOR_CACHE)/fallback_tokenizer.json"
	install -m644 tools/adjudicator/model/fallback_calibration.json "$(ADJUDICATOR_CACHE)/fallback_calibration.json"
	OMP_ADJUDICATOR_PYTHON="$(ADJUDICATOR_CACHE)/venv/bin/python" "$(NODE)" tools/adjudicator/configure.mjs --smoke-test
	@echo "[adjudicator] Ready (mode=suppress globally by default; override per-repo with make disable-adjudicator TARGET=/path/to/repo or /adjudicator off)"

enable-adjudicator:
	"$(NODE)" tools/adjudicator/configure.mjs --dir "$(TARGET)" --mode "$(MODE)"

disable-adjudicator:
	"$(NODE)" tools/adjudicator/configure.mjs --dir "$(TARGET)" --mode off

# Install the gobench matplotlib + pytest analysis runtime in ~/.cache/omp/gobench/venv.
install-gobench:
	mkdir -p "$(GOBENCH_CACHE)"
	$(ADJUDICATOR_PYTHON) -m venv --clear "$(GOBENCH_CACHE)/venv"
	"$(GOBENCH_CACHE)/venv/bin/python" -m pip install --quiet --upgrade pip
	"$(GOBENCH_CACHE)/venv/bin/python" -m pip install --quiet -r tools/gobench/requirements.txt
	@echo "[gobench] Installed matplotlib + pytest venv at $(GOBENCH_CACHE)/venv"

# Python, Ruff, and Pyright are the Python harness dependencies.
# pycheck uses only the Python standard library and runs via python3.
# Install only what is missing, so an existing Python, Ruff, or
# npm-provided Pyright is left untouched. Separate from install-tools
# so stowing does not require Homebrew.
install-python:
	@if command -v brew >/dev/null 2>&1; then \
		if ! command -v python3 >/dev/null 2>&1; then brew install python; fi; \
		if ! command -v ruff >/dev/null 2>&1; then brew install ruff; fi; \
		if ! command -v pyright >/dev/null 2>&1; then brew install pyright; fi; \
	else \
		if ! command -v python3 >/dev/null 2>&1; then \
			echo "[install-python] python3 missing. Install via your OS package manager first (e.g. pacman -S python or apt-get install python3)." >&2; \
			exit 1; \
		fi; \
		for tool in ruff pyright; do \
			if ! command -v "$$tool" >/dev/null 2>&1; then \
				if command -v uv >/dev/null 2>&1; then uv tool install "$$tool"; \
				elif command -v pipx >/dev/null 2>&1; then pipx install "$$tool"; \
				else \
					echo "[install-python] $$tool missing and neither brew, uv, nor pipx is installed." >&2; \
					echo "  Arch/CachyOS:  pacman -S --needed python ruff pyright" >&2; \
					echo "  User-local:    python3 -m pip install --user ruff pyright" >&2; \
					exit 1; \
				fi; \
			fi; \
		done; \
	fi
	python3 --version
	ruff --version
	pyright --version

collab:
	./tools/build-collab.sh
	systemctl --user daemon-reload
	systemctl --user restart omp-collab-relay.service omp-collab-proxy.service

restow: unstow stow
