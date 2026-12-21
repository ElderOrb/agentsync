---
description: Remove every shared session with a machine (all grants, all mirrors)
allowed-tools: Bash(node:*)
---

Remove all grants and mirrors for the machine named in $ARGUMENTS (or `all`
machines except this one):

    node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" forget --to $ARGUMENTS

Unlike `/agentsync:unexpose` (which only affects the current session), this
clears grants held by any session - including sessions that no longer exist.
Report the remaining grants.
