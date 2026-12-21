---
description: Avoid boolean mode-flag struct fields
condition: '\b(skip|isRuntime|isWriteTime|dryRun|isFallback)\s+bool\b'
scope: "tool:edit(*.go), tool:write(*.go)"
interruptMode: never
repeatMode: once
---

Do not encode control-flow modes as boolean struct fields. Split into separate small functions or return an explicit type:

```go
// Bad
type stepResult struct {
	skip bool
	item Item
}

// Good: split distinct behaviors into focused functions.
func resolvePrimaryItem(src Source) (Item, error)
func resolveFallbackItem(src Source) (Item, error)
```
