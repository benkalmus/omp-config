PACKAGES := omp

.PHONY: all stow unstow restow backup install-tools collab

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
	mkdir -p "$(TOOLS_BIN)"
	install -m755 tools/pycheck/pycheck.py "$(TOOLS_BIN)/pycheck"
	npm --prefix tools/tscheck ci --no-audit --no-fund

collab:
	./tools/build-collab.sh
	systemctl --user daemon-reload
	systemctl --user restart omp-collab-relay.service omp-collab-proxy.service

restow: unstow stow
