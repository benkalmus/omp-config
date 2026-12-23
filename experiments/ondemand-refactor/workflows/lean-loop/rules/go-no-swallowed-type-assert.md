---
description: Do not discard Go type assertion ok check
condition: ',\s*_\s*:?=[^\n]*\.\('
scope: "tool:edit(*.go), tool:write(*.go)"
interruptMode: never
repeatMode: once
---

Do not swallow the `ok` boolean of a Go type assertion. Handle `!ok` at the boundary or extract the typed value once at construction time:

```go
// Bad
cfg, _ := src.(*ProviderConfig)

// Good
cfg, ok := src.(*ProviderConfig)
if !ok {
	return fmt.Errorf("unexpected source type %T", src)
}
```
