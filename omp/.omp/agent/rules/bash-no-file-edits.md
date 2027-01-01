---
description: Use edit or write tools instead of shell commands to modify files
condition: '\b(sed\s+-i|perl\s+-[a-zA-Z]*i|tee\s+(-a\s+)?(?!/dev/null\b)[^\s|]+|cat\s*<<|(cat|echo|printf)\b(?:[^>"''\n;|]|"[^"]*"|''[^'']*'')*(?<![=-])>>?(?![=&])\s*(?!/dev/null\b)[^\s&|;]+|python3?\b[^\n]*(\.write_(text|bytes)\(|open\([^,)]+,\s*(?:mode\s*=\s*)?[''"][wax]))'
scope: "tool:bash"
interruptMode: tool-only
repeatMode: after-gap
---

Prefer the `edit` or `write` tool over `sed -i`, `perl -i`, `tee`, Python file writes, or shell redirection. Shell file mutations are flagged as `[unrecorded]` by `commit.draft()`, forcing multi-turn manual hunk selection and risking dirty commits. Only retry a shell edit when it is an intentional bulk operation (e.g., a mass rename), then claim your hunks in one `commit.draft()` cell.
