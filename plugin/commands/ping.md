---
description: Measure round-trip time to paired machines
allowed-tools: Bash(node:*)
---

Run this in the shell and show the result verbatim:

    node "${CLAUDE_PLUGIN_ROOT}/bin/pair.mjs" ping

It measures a TCP handshake (5 samples, min/avg/max) to each paired machine's
address, since Syncthing's REST API does not expose its own RTT.
