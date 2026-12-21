---
description: Do not discard Go type assertion ok check
condition: ',\s*_\s*:=[^\n]*\.\('
scope: "tool:edit(*.go), tool:write(*.go)"
interruptMode: never
repeatMode: once
---

Do not swallow the `ok` boolean of a Go type assertion (`v, _ := x.(T)`). Either handle `!ok` by returning a typed error at the boundary, or extract the typed value once at construction time so callers never re-assert.
