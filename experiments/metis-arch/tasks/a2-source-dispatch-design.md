# Task a2: Subtract Duplicated Source-Type Lifecycle in `injection/`

## Problem
`internal/compositions/injection/mainsearch.go` and `internal/compositions/injection/injecteditemsearch.go` duplicate substantial source setup and task-creation logic across source types, leaving multiple high-complexity functions:

- `injection/mainsearch.go`:
  - `NewInjectionMainSearch` (~260 lines, `cyclomatic=25, cognitive=28`)
  - `MainSearch.CreateTasks` (~120 lines, `cyclomatic=17, cognitive=30`)
- `injection/injecteditemsearch.go`:
  - `newInjectedItemSearchSource` (~227 lines, `cyclomatic=20, cognitive=27`)
  - `InjectedItemSearch.CreateTasks` (~159 lines, `cyclomatic=17, cognitive=21`)
  - `InjectedItemSearch.algoliaRetrievalTask` (~128 lines, `cyclomatic=15, cognitive=30`)

Specifically, both files repeat:
- A/B test `MutatedSearchContext` override application (`indexName`, `setting`, `abTestParams`, `reducerOptions`, `logAttrs`).
- `ExternalProviderSourceConfig` setup: execution-policy extraction (`FallbackToAlgoliaSearch`, `Pagination`, `TimeoutMs`, `Retries`), 3-layer configuration parameter merging (`Defaults` -> `ConfigurationParams` -> `perSourcePayload.ExternalProvider`), `placeholders.Resolve(...)`, and `sources.NewHTTPSource(...)`.
- `RecommendSourceConfig` parameter merging and `sources.NewRecommendSource(...)`.
- Task creation mechanics around simulate-mode guards, `discardQueryLog`, Algolia retrieval fallback, and metric tagging.

## Architectural Goal
Apply design-by-subtraction inside `internal/compositions/injection` to unify the genuinely shared source setup and retrieval mechanics cleanly—reducing complexity and duplication for callers without inventing speculative interfaces, one-caller forwarding wrappers, callback soup, or mode-flag helpers.

## Invariants
- Preserve 100% of existing behavior: error types/messages, metric tags, query/feature log attributes, simulate-mode behavior, fallback semantics, pagination/offset calculations, and deduplication behavior.
- Do not break any exported symbols or existing tests across `internal/compositions/...`.
- Bring all touched functions in `injection/` within complexity targets (`cyclomatic <= 10`, `cognitive <= 15`, entry call depth `<= 3`, zero pass-through wrappers, no spaced subtest names) with net production-line reduction or clear structural subtraction.
- Ensure any newly introduced shared helper or type has focused, falsifiable unit tests alongside passing the full `injection` race suite and `internal/compositions/...` suite.
