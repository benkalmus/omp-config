---
description: Do not discard Go type assertion ok check
condition: ',\s*_\s*:?=[^\n]*\.\('
scope: "tool:edit(*.go), tool:write(*.go)"
interruptMode: never
repeatMode: once
---

Do not swallow the `ok` boolean of a Go type assertion. Choose the form that matches the contract:

1. **Optional variant or refactor where existing code treated non-match as a no-op:** preserve exact no-op behavior; never invent a new `unexpected type` error where existing code passed silently:

```go
// Bad
cfg, _ := src.(*ProviderConfig)

// Good (optional variant / existing no-op)
if cfg, ok := src.(*ProviderConfig); ok {
	applyConfig(cfg)
}
```

2. **Boundary contract requiring that concrete type:** assert `, ok` and return the boundary's typed error when `!ok`:

```go
// Good (required boundary contract)
cfg, ok := src.(*ProviderConfig)
if !ok {
	return fmt.Errorf("unexpected source type %T", src)
}
```
