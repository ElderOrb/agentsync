---
description: Diagnose the agentsync stack (Syncthing, transport, daemon, grants)
allowed-tools: Bash(node:*)
---

Run this in the shell:

    node "${CLAUDE_PLUGIN_ROOT}/bin/pair.mjs" doctor

Show the PASS/FAIL lines verbatim. If something failed, say which layer is broken:
- syncthing api / device / folder - the local Syncthing copy or the transport
- relay daemon - the local relayd process
- grants - no machine is exposed to this session
