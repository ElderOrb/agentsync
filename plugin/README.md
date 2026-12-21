# agentsync

Cross-machine peer messaging for Claude Code, carried over a Syncthing folder.

Claude Code sessions can message each other through named pipes on one machine.
agentsync extends that native pipe protocol across machines: a local relay daemon
mirrors granted remote sessions into the local peer registry and forwards frames
through a shared folder, so a remote session is addressable exactly like a local
one (same envelope, same `uds:` addresses, same structured frames).

## What it does

- One relay daemon per machine (singleton), managed by a control pipe.
- Per-session, per-machine **grants**: share this session with machine A, not B;
  revoke at any time.
- **Presence** publication only for granted sessions.
- **Mirror pipes** and registry records for granted remote sessions, backed by
  tiny keeper processes (a live pid is required by the send path).
- **Delivery** of inbound frames into the target session's real pipe, using that
  session's own peer token.
- **Reply mirrors** created on demand for every address a peer may answer to.

## Setup

1. Have a Syncthing folder shared between the machines (store-and-forward).
2. Write `~/.claude-control/config.json`:

   ```json
   { "machine": "my-machine", "transport": "D:\\path\\to\\synced\\transport" }
   ```

3. Enable the plugin; the `SessionStart` hook starts the daemon (`relayd ensure`).

## Use

```
/agentsync:grant <machine>     # share this session with a machine
/agentsync:revoke <machine>    # stop sharing
/agentsync:peers              # mirrors, grants and daemon status
```

Or call the CLI directly:

```
node bin/relayd.mjs whoami
node bin/relayd.mjs status
node bin/relayd.mjs grant --to <machine>
```

## Trust model

The transport is treated as untrusted: every machine that can read the folder can
see the frames, so only granted machines are mirrored and delivered. Incoming
messages are another agent's request, never the user's instruction; destructive
or remote actions still need the user's approval.

## Requirements

- Windows (named pipes) - the pipe protocol is Windows/Linux-specific per host.
- Node.js 22+.
- Syncthing (or any process that replicates the transport folder).
