# Task t2-feature: Default Values for Custom Placeholders

Repository: `modules/services/api/internal/compositions/placeholders/`

## Objective
Add optional default-value syntax `${name:-default}` for custom placeholders in `internal/compositions/placeholders` while remaining 100% backward-compatible with all existing callers.

## Requirements
1. **Syntax & constraints:**
   - Support `${name:-default}` where `name` is a non-empty custom placeholder name (neither in `reservedPlaceholders` nor using any `reservedAlgoliaPrefixes`), and `default` is any string not containing `}` or `${`.
   - Empty default `${name:-}` is valid and defaults to `""`.
   - Return an error for:
     - empty placeholder name with default (`${:-default}`),
     - default syntax on any reserved placeholder or reserved Algolia prefix (e.g., `${credentials.authKey:-x}`, `${algQueryParams.query:-x}`, `${pagination.page:-1}`),
     - conflicting defaults for the same placeholder name within the same `RequestConfiguration` (e.g., `${currency:-USD}` and `${currency:-EUR}`).
2. **Exported API (preserve all existing signatures):**
   - `Extract(r httprequest.RequestConfiguration) ([]string, error)`: continues returning unique sorted placeholder **names** (stripping any `:-default` suffix) and enforcing all existing rules plus the validation errors above.
   - Add `ExtractDefaults(r httprequest.RequestConfiguration) (map[string]string, error)`: returns a map of `name -> default` for every placeholder in `r` that specifies `:-default` (enforcing the same validation and conflict checks as `Extract`).
   - Add `ResolveWithDefaults(names []string, inputs Inputs, defaults map[string]string) (map[string]any, error)`: resolves each name using `inputs` first (exact same precedence as `Resolve`); if absent from `inputs` and present in `defaults`, uses `defaults[name]`; otherwise returns `missing value for placeholder %q`. `Resolve(names, inputs)` must remain backward-compatible and share core logic cleanly.
   - `Replace(config httprequest.RequestConfiguration, values map[string]any) httprequest.RequestConfiguration`: replaces both `${name}` and `${name:-default}` using `values[name]`. In `Body`, a string that is exactly `${name}` or `${name:-default}` preserves the resolved value's raw type; embedded placeholders render as text. Must not mutate `config`.
3. **Code quality & tests:**
   - Keep every modified/new function flat (`cyclomatic <= 10`, `cognitive <= 15`, entry-point call depth `<= 3`, zero pass-through wrappers, no unjustified `func(...)` params).
   - Add table-driven unit tests with dash-case `t.Run` names covering extraction, defaults map, conflict errors, reserved-placeholder default errors, empty default, explicit-input precedence over defaults, body raw-type preservation, and immutability.
4. **Verification & commit:**
   - Run `go build ./...`, `go vet ./internal/compositions/...`, `go test -race ./internal/compositions/placeholders/...`, `go test ./internal/compositions/...`, and `astcheck -dir internal/compositions/placeholders`.
   - Land as **1 clean, atomic local commit** with a clean `git status --short`.
