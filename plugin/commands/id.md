---
allowed-tools: Bash(node:*)
description: Show this machine's Syncthing device ID
---

Run this in the shell and show the result verbatim:

    node "${CLAUDE_PLUGIN_ROOT}/bin/pair.mjs" id

That device ID is what the other machine passes to `/agentsync:pair`.
