# Task a1: Unify External-Provider Resolution Across Write-Time and Run-Time

## Problem
External-provider connection hydration is duplicated across two layers of `internal/compositions`:

1. **Write-time (`management.go`, `Service.setExternalProviderConnections`)**:
   Walks one or more `schema.Behavior` values, collects all `schema.SourceTypeExternalProvider` sources, fetches connections from `s.storageClient.GetConnections(ctx, appID)` only when external-provider sources exist, type-asserts `schema.ExternalProviderSourceConfig`, looks up `epCfg.ConfigurationID`, and rewrites each source with `conn.Configuration`.
   - Missing connections are intentionally skipped here so `validator/source.go` reports `"unknown provider %q"` during subsequent validation.
   - Credentials and extracted placeholders are intentionally omitted at write-time.

2. **Run-time (`composition/composition.go`, `compositionRetriever.ProcessResults`)**:
   Walks `c.composition.Behavior.GetSources(schema.SourceTypeExternalProvider)`, checks `c.connectionStoreError == nil && len(c.connections) == 0`, type-asserts `schema.ExternalProviderSourceConfig`, looks up `c.connections[epCfg.ConfigurationID]`, validates the request with `connectionvalidator.ValidateRequest`, extracts placeholders with `placeholders.Extract`, and rewrites each source with `conn.Configuration`, `conn.Credentials`, and `ph`.
   - When a connection is missing and `c.connectionStoreError != nil`, it returns `c.connectionStoreError` verbatim so callers fall back to Search API.
   - Otherwise, missing connections, validation failures, and placeholder extraction failures return `cmperrors.BadRequestError(...)` with the existing error messages.

## Architectural Goal
Design the cleanest ownership boundary and shared mechanism to eliminate the duplicated external-provider source lookup/hydration mechanics across write-time and run-time without introducing layer bleed, callback soup, sentinel-string mode flags, or boolean mode flags.

## Invariants
- Preserve all existing error types, error messages, and fallback semantics (including `validator/source.go`'s `"unknown provider %q"` path and run-time `c.connectionStoreError` Search API fallback).
- Preserve all existing debug logging fields on run-time resolution and skip `GetConnections` at write-time when no external-provider sources exist.
- Do not break any existing callers or public package contracts across `internal/compositions/...`.
- Keep all new and modified functions flat and readable (`cyclomatic <= 10`, `cognitive <= 15`, `call depth <= 3`, zero pass-through wrappers) and reduce complexity in `compositionRetriever.ProcessResults` rather than increasing it.
- Add or update focused, falsifiable table-driven tests (dash-case `t.Run` names) covering the shared boundary and both write-time and run-time failure paths.
