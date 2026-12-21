---
description: List machines with their device IDs and connection status
allowed-tools: Bash(node:*)
---

Run this in the shell and show the result verbatim:

    node "${CLAUDE_PLUGIN_ROOT}/bin/pair.mjs" machines

The output is: machine name, connection status, a `(self)` marker, and the Syncthing device ID.
Machine names are what `/agentsync:expose` expects.
