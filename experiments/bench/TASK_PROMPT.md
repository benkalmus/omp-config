Upgrade the `indices` command group (`pkg/cmd/indices/index.go` and its subcommands) in this repository, working off `feat/compo-interactive-plus`, to match the interactive-mode, SDK metadata, and completion precedent established in `pkg/cmd/compositions/`.

Requirements:
1. Inspect `pkg/cmd/compositions/` (especially `internal/select.go`, `internal/suggest.go`, `get/get.go`, `delete/delete.go`, `upsert/upsert.go`) and `pkg/interactive/` to follow the repo's exact interactive conventions.
2. Add interactive index selection and prompt-based suggestions/examples/help using `pkg/interactive` and the updated local SDK (`FieldDescription`, `FieldExample`, `WithHelp`, `WithDefault`, `WithSuggest`) where appropriate across `pkg/cmd/indices/` subcommands (such as `clear`, `delete`, `copy`, `move`, `analyze`, `config/export`, `config/import`).
3. Ensure shell auto-completion suggestions (`ValidArgsFunction` and flag completions) are complete and consistent across `pkg/cmd/indices/` (for example, completing source and destination index names on `copy`/`move` and attribute names where relevant).
4. Refactor obvious structural complexity and duplication in `pkg/cmd/indices/` (such as reducing cyclomatic/cognitive complexity in `delete/delete.go` or `analyze/analyze.go`, eliminating repeated `survey/v2` or index-resolution boilerplate, keeping call depth <= 3, avoiding unnecessary higher-order function wrappers, and preferring clean interfaces or generics over one-off helpers).
5. Add or update unit tests using `pkg/interactive.ScriptedPrompter` so all `pkg/cmd/indices/...` packages build cleanly and pass `go test -race ./pkg/cmd/indices/...` and `go vet ./pkg/cmd/indices/...`.
6. Organize your work into obvious, clearly defined, atomic git commits with well-described commit messages (at least 2 separate commits: e.g., shared interactive/completion helpers, subcommand upgrades, and structural refactors).

Operating rules for this run:
- Do not wait for user confirmation or ask follow-up questions; execute end-to-end autonomously and stop only once all tests pass and changes are committed locally on this branch.
- Do not touch `main`, `feat/compo-interactive-plus`, or push to any remote.
