# Task a3: Open-Ended API Design — Diagnostic Preview in `placeholders/`

## Problem
Operators configuring and debugging external-provider RMN connections in `internal/compositions/placeholders` currently only have:
- `Extract(r httprequest.RequestConfiguration) ([]string, error)`
- `Validate(placeholders []string) error`
- `Resolve(placeholders []string, inputs Inputs) (map[string]any, error)` — stops on the **first** missing placeholder
- `Replace(config httprequest.RequestConfiguration, values map[string]any) httprequest.RequestConfiguration`

When an operator tests a request configuration against sample `Inputs`, stopping at the first missing placeholder forces tedious trial-and-error, and typos or stale keys in `Inputs.PlaceholderValues` go silently unnoticed.

## Architectural Goal
Design and implement an idiomatic Go diagnostic preview API in `internal/compositions/placeholders` that inspects how a `httprequest.RequestConfiguration` resolves against `Inputs` **without mutating the input configuration**.

The preview capability must:
1. Extract and validate placeholders from the request configuration using the package's existing rules (returning an error on malformed syntax, credentials outside headers, or invalid/reserved placeholder names, and on query-parameter encoding/decoding errors).
2. Report every resolved placeholder and its typed value.
3. Report **all** missing placeholder names (deterministically sorted), rather than stopping at the first missing placeholder.
4. Report unused user-provided keys from `Inputs.PlaceholderValues` (deterministically sorted) so operators can spot typos or stale overrides.
5. Produce the rendered `httprequest.RequestConfiguration` when all placeholders are resolved, and make the incomplete state unambiguous when one or more placeholders are missing (avoiding half-rendered or ambiguous output).

## Invariants
- Preserve 100% backward compatibility with `Extract`, `Validate`, `Resolve`, and `Replace` (signatures and behavior).
- Single derivation: reuse existing resolution and replacement internals rather than duplicating lookup precedence (`Pagination`, `Credentials`, `PlaceholderValues`, `QueryParams`) or substitution logic.
- Immutability: never mutate the caller's `httprequest.RequestConfiguration` or `Inputs.PlaceholderValues`.
- Keep all functions flat and idiomatic (`cyclomatic <= 10`, `cognitive <= 15`, entry call depth `<= 3`, zero pass-through wrappers).
- Write clean, falsifiable table-driven tests (dash-case `t.Run` names) covering complete resolution, multiple missing placeholders, unused overrides, precedence rules, immutability, and invalid/malformed request errors.
