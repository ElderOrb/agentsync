---
allowed-tools: Bash(node:*)
description: Show mirrored peers, grants and daemon status
---

Run both of these in the shell and summarize them:

    node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" peers
    node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" status
