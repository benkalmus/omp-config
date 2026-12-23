---
description: Avoid boolean mode-flag struct fields
condition: '\b(skip|isRuntime|isWriteTime|dryRun|isFallback)\s+bool\b'
scope: "tool:edit(*.go), tool:write(*.go)"
interruptMode: never
repeatMode: once
---

Do not encode control-flow modes as boolean struct fields (`skip bool`, `isRuntime bool`, `isFallback bool`). Model distinct states with separate small functions or explicit return values/types.
