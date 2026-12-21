---
description: Show the plugin version and the running relay daemon version
allowed-tools: Bash(node:*)
---

Run:

    node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" status

and read the plugin version from `${CLAUDE_PLUGIN_ROOT}/.claude-plugin/plugin.json` (the `version` field).

Report:
- plugin version (from plugin.json),
- running relay daemon version and pid (from status),
- machine name.

If the daemon version differs from the plugin version, say that the daemon is
stale and needs a session restart.
