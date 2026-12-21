---
description: Stop making this session visible to one or more remote machines
allowed-tools: Bash(node:*)
---

Stop exposing this session to the machine(s) named in $ARGUMENTS, or to all of
them when the argument is `all`.

- If $ARGUMENTS is empty, first show the current state:

      node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" status

  then ask the user which machines to stop exposing to - one, several or all.

- For one or several machines, run once per machine:

      node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" unexpose --to <machine>

- For all machines:

      node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" unexpose --to all

Report the remaining grants.
