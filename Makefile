PACKAGES := omp

# onnxruntime 1.32.0 ships wheels for Python <= 3.14; prefer an interpreter it supports.
ADJUDICATOR_PYTHON ?= $(shell command -v python3.14 2>/dev/null || command -v python3.13 2>/dev/null || command -v python3.12 2>/dev/null || command -v python3)
ADJUDICATOR_CACHE := $(HOME)/.cache/omp/adjudicator
GOBENCH_CACHE := $(HOME)/.cache/omp/gobench
TARGET ?= .
MODE ?= suppress

.PHONY: all stow unstow restow backup install-tools install-adjudicator enable-adjudicator disable-adjudicator install-gobench install-python collab

all: stow

TOOLS_BIN := $(shell bin=$$(go env GOBIN); echo "$${bin:-$$(go env GOPATH)/bin}")

# --no-folding keeps ~/.omp/agent a real directory, so omp can write its
# databases and caches beside the stowed files.
stow: backup install-tools
	@for pkg in $(PACKAGES); do \
		echo "Stowing $$pkg..."; \
		stow -v -R --no-folding -t $(HOME) $$pkg; \
	done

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

install-tools:
	go -C tools/astcheck install .
	go -C tools/shcheck install .
	mkdir -p "$(TOOLS_BIN)"
	install -m755 tools/pycheck/pycheck.py "$(TOOLS_BIN)/pycheck"
	for f in tools/pycheck/_pycheck_*.py; do install -m644 "$$f" "$(TOOLS_BIN)/$$(basename "$$f")"; done
	npm --prefix tools/tscheck ci --no-audit --no-fund

# Install the bundled int8 ONNX dup-code adjudicator and its Python <= 3.14 runtime venv,
# then verify inference end-to-end. Enable per-repo with `make enable-adjudicator TARGET=/path/to/repo`.
install-adjudicator:
	mkdir -p "$(ADJUDICATOR_CACHE)"
	$(ADJUDICATOR_PYTHON) -m venv --clear "$(ADJUDICATOR_CACHE)/venv"
	"$(ADJUDICATOR_CACHE)/venv/bin/python" -m pip install --quiet --upgrade pip
	"$(ADJUDICATOR_CACHE)/venv/bin/python" -m pip install --quiet -r tools/adjudicator/requirements.txt
	install -m755 tools/adjudicator/adjudicator_worker.py "$(ADJUDICATOR_CACHE)/adjudicator_worker.py"
	install -m644 tools/adjudicator/model/adjudicator_int8.onnx "$(ADJUDICATOR_CACHE)/adjudicator_int8.onnx"
	install -m644 tools/adjudicator/model/tokenizer.json "$(ADJUDICATOR_CACHE)/tokenizer.json"
	install -m644 tools/adjudicator/model/calibration.json "$(ADJUDICATOR_CACHE)/calibration.json"
	node tools/adjudicator/configure.mjs --smoke-test
	@echo "[adjudicator] Installed. Enable in a repo: make enable-adjudicator TARGET=/path/to/repo (or /adjudicator suppress inside omp)"

enable-adjudicator:
	node tools/adjudicator/configure.mjs --dir "$(TARGET)" --mode "$(MODE)"

disable-adjudicator:
	node tools/adjudicator/configure.mjs --dir "$(TARGET)" --mode off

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
	@command -v brew >/dev/null 2>&1 || { echo "install-python requires Homebrew (brew); install it from https://brew.sh first." >&2; exit 1; }
	@if ! command -v python3 >/dev/null 2>&1; then brew install python; fi
	@if ! command -v ruff >/dev/null 2>&1; then brew install ruff; fi
	@if ! command -v pyright >/dev/null 2>&1; then brew install pyright; fi
	python3 --version
	ruff --version
	pyright --version

collab:
	./tools/build-collab.sh
	systemctl --user daemon-reload
	systemctl --user restart omp-collab-relay.service omp-collab-proxy.service

restow: unstow stow
