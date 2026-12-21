---
allowed-tools: Bash(node:*)
description: Unpair a machine and drop everything shared with it
---

1. Unpair the Syncthing device:

       node "${CLAUDE_PLUGIN_ROOT}/bin/pair.mjs" unpair $ARGUMENTS

2. Forget that machine's grants and mirrors in the relay (replace `<machine>`
   with its machine name; if only a device ID was given, ask the user for the
   machine name, or skip this step and say so):

       node "${CLAUDE_PLUGIN_ROOT}/bin/relayd.mjs" forget --to <machine>

3. Report both results.
