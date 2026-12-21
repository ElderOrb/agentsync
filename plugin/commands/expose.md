---
description: Make this session visible to one or more remote machines
allowed-tools: Bash(node:*)
---

Make this session visible to the machine(s) named in $ARGUMENTS, or to every
paired machine except this one when the argument is `all`.

- If $ARGUMENTS is empty, first show the machines:

      node "${CLAUDE_PLUGIN_ROOT}/bin/pair.mjs" machines

  then ask the user which machines to expose to - one, several or all - by their
  machine names.

- For one or several machines, run once per machine:

      node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" expose --to <machine>

- For all machines:

      node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" expose --to all

Report the resulting grants (which machines can now see this session).
