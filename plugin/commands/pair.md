---
allowed-tools: Bash(node:*)
description: Pair this machine with another machine by Syncthing device ID
---

Pairing is the transport only. Making a session visible is a separate step
(`/agentsync:expose`).

- If $ARGUMENTS contains a device ID (looks like `XXXXXXX-XXXXXXX-...`), run:

      node "${CLAUDE_PLUGIN_ROOT}/bin/pair.mjs" pair $ARGUMENTS

  Then tell the user to run `/agentsync:pair <the local device ID it printed>`
  on the other machine.

- If no arguments are given, run:

      node "${CLAUDE_PLUGIN_ROOT}/bin/pair.mjs" id

  and explain the two-step exchange: send this ID to the other machine, run
  `/agentsync:pair <this ID>` there, then run `/agentsync:pair <the ID it prints>`
  here.
