# Task: Simplify the types and matcher comparer boundary

Repository: `ondemand-plugin` (Go). You are working in an isolated worktree on a pinned base commit. Read `AGENTS.md` and the relevant source before editing.

## Goal

Simplify the identity and type boundary without changing observable behavior:

1. `internal/types` is the owner of identity values and their invariants. Remove duplicated type/facet mechanisms and redundant helpers where a single owner can replace them.
2. `internal/matcher/compare` is the owner of comparison and admission rules. Remove duplicated field composition, duplicate constants, and redundant wrappers while preserving every score, threshold, gate, error, and tie-break.
3. Identify at least one other concrete weakness in this boundary. Record it in the commit body with `file:line` and a short consequence. Fix it only when the fix is small, behavior-preserving, and covered by tests; otherwise leave it for follow-up.

## Concrete entry points to inspect

- `internal/store/facet_codecs.go` duplicates the facet normalize/JSON contract in `internal/types/facet.go` (`MarshalFacets`, `UnmarshalFacets`). Give the codec one owner and keep store and tag persistence behavior identical, including empty and invalid input handling.
- `internal/matcher/compare/compare.go` declares `AdmissionWeights` and `SongWeights` with identical values. Check whether both concepts are distinct; collapse them if they are one concept.
- `internal/matcher/compare/compare.go`, `album.go`, `artist.go`, `identity.go`, and `score.go` have overlapping field-composition and floor-admission paths (`CompareRecording`, `RecordingFields`, `CompareGroup`, `GroupFields`, `MatchesGroup`, `CompareFile`, `FileFields`, `Admitted`). Look for duplicated derivation, repeated field slices, and wrappers that add no caller value.
- `internal/types/entities.go` carries a `FIX:` comment on `Recording.ArtistKey`. Investigate the actual callers and invariants before deciding whether it is a real defect or a required text fallback.
- `docs/design-docs/43-architecture-review.md` (A14 `types.Query` bag, A17 duplicate facet codec) and `docs/design-docs/41-matcher-unification.md` contain context. Do not turn this task into a full rewrite of `types.Query` or the entire architecture unless you can keep it behavior-preserving, tested, and atomic.

## Invariants

- Preserve exported identifiers unless you update every caller in the repository. Prefer internal simplification; no public API churn without a caller-level reason.
- Preserve scoring values, weights, corroboration floors, facet normalization, JSON shapes, nil versus empty slices where observable, error types/messages, persistence format, and existing tests' intent.
- No new external dependencies.
- Do not add speculative interfaces, one-caller forwarding wrappers, parameter-bag structs, sentinel-string mode flags, or boolean mode flags. Delete more than you add.
- Keep `metrics/baseline.json` honest. Never raise a baselined value to make the check pass. If your change reduces complexity, update the baseline with `make metrics-baseline` only when it reflects the accepted reduced state.
- Stay focused on `internal/types`, `internal/matcher/compare`, `internal/store` facet persistence, and direct callers/tests. Avoid unrelated churn.

## Verification (run before committing)

Run the repository's own checks from the worktree root:

```bash
make vet
make lint
make build
make test-only
make metrics-check
sh scripts/cover-check.sh
```

Also measure what changed with `make metrics` and `make loc`. Coverage loss must not exceed the repository's 2.0-point threshold. If you add or change exported behavior, add or update a falsifiable test at the owning layer.

Commit one clean atomic commit locally. Leave the working tree clean. Do not push.

## Acceptance criteria

1. One canonical facet codec owner; store and tag round-trips preserve behavior and are tested.
2. No duplicated comparer weights or redundant comparison field paths that change existing scores; `internal/matcher/compare` is smaller or less complex and all comparisons/tests still pass.
3. At least one additional weakness in the boundary is named in the commit body with `file:line`; any safe fix is tested.
4. `make vet`, `make lint`, `make build`, `make test-only`, `make metrics-check`, and the coverage check pass.
5. Production code in `internal/types`, `internal/matcher/compare`, and `internal/store` does not grow in total production LOC or cognitive complexity; the core boundary shows a real reduction.
6. One clean commit with no unrelated files and no frontier/paid model usage.
