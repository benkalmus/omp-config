---
description: Do not use bare NotPanics assertions in Go tests
condition: '(assert|require)\.NotPanics\('
scope: "tool:edit(*_test.go), tool:write(*_test.go)"
interruptMode: never
repeatMode: once
---

Replace bare `assert.NotPanics`/`require.NotPanics` with assertions on concrete observable outputs or typed errors. Do not write defensive tests for unreachable zero-value states.
