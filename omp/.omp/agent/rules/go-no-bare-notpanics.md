---
description: Do not use bare NotPanics assertions in Go tests
condition: '(assert|require)\.NotPanics\('
scope: "tool:edit(*_test.go), tool:write(*_test.go)"
interruptMode: never
repeatMode: once
---

Replace bare `NotPanics` with assertions on concrete observable outputs or typed errors:

```go
// Bad
assert.NotPanics(t, func() { _ = build(input) })

// Good
got, err := build(input)
require.NoError(t, err)
require.Equal(t, want, got)
```
