PACKAGES := omp

# onnxruntime 1.32.0 ships wheels for Python <= 3.14; prefer an interpreter it supports.
ADJUDICATOR_PYTHON ?= $(shell command -v python3.14 2>/dev/null || command -v python3.13 2>/dev/null || command -v python3.12 2>/dev/null || command -v python3)

.PHONY: all stow unstow restow backup install-tools install-adjudicator install-python collab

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
	install -m644 tools/pycheck/_pycheck_test_rules.py "$(TOOLS_BIN)/_pycheck_test_rules.py"
	npm --prefix tools/tscheck ci --no-audit --no-fund

# Runtime deps for the local int8 ONNX adjudicator the quality gate can use when
# .omp-quality.json sets adjudicator.mode. Runtime only; the trained model is
# not in git. Training deps live in tools/adjudicator/requirements-train.txt.
install-adjudicator:
	$(ADJUDICATOR_PYTHON) -m venv --clear "$(HOME)/.cache/omp/adjudicator/venv"
	"$(HOME)/.cache/omp/adjudicator/venv/bin/python" -m pip install --quiet --upgrade pip
	"$(HOME)/.cache/omp/adjudicator/venv/bin/python" -m pip install --quiet -r tools/adjudicator/requirements.txt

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
