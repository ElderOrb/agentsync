# agentsync

Cross-machine peer messaging for Claude Code.

Two independent delivery paths share one Syncthing-synced folder:

- **Native pipe relay** (`bin/relayd.mjs`) - Claude Code's own cross-session
  protocol (registry records + named pipes / Unix sockets) bridged between
  machines. Remote sessions appear in `ListAgents` like local ones.
- **MCP mailbox** (`bin/mailbox.mjs`) - an MCP server with signed messages,
  structured payloads, content-addressed attachments and `claude/channel`
  wake-up.

Syncthing itself is always a separate, portable copy with its own home and
non-default ports; `bin/pair.mjs` pairs machines by device ID and exposes
`/agentsync:*` slash commands live in the `plugin/` folder.

## Layout

```
bin/      relayd.mjs, mailbox.mjs, pair.mjs, drive-session.mjs, helpers
plugin/   Claude Code plugin (commands, hooks, skill)
test/     node --test suites (Windows and WSL)
docs/     architecture, notes, recorded test cases
scripts/  operational helpers (audit, transcript reader)
```

## Requirements

- Node.js 22+
- Syncthing (portable copy or a system binary used only as an executable)
- Claude Code (for the native peer path)

## Test

```
node --test --test-timeout=180000 test/
```

Green on the Windows host and in WSL Ubuntu.
