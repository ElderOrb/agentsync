# claude-control - feasibility assessment and recommended architecture

Status: research done on this host (Dec 2026). Findings: `notes.md`.

## 1. Feasibility verdict

**Feasible, and mostly already solved piece-wise on this machine.**

- Cross-agent local messaging exists (Claude Code peer pipe, session-peer MCP, agent-bridge).
- Cross-machine messaging exists in agent-bridge (mTLS daemons over routable IP) and in
  Claude Code Remote Control (relayed by Anthropic).
- The missing piece is exactly what the brief asks for: a **non-VPN transport** under the bus.
  Both candidates are viable, for different traffic:
  - **Yggdrasil**: live, low-latency, address-stable IPv6 between nodes. Minimal change needed
    if the bus speaks IPv6 (agent-bridge needs a small IPv6 fix).
  - **Syncthing**: store-and-forward mailbox, fully offline-tolerant, trivially NAT-safe. Needs
    a mailbox transport implementation, but no network config at all.

Recommended: **Yggdrasil for the live path + Syncthing for the offline mailbox**, with the
existing agent-bridge-style daemon as the bus and thin adapters per harness. If only one:
Yggdrasil, because live wake-up is what makes agent-to-agent messaging usable.

## 2. What "put the existing plugin on another transport" should mean

Three candidate "existing plugins", and what adapting each costs:

| Candidate | What it is | Put it on Yggdrasil | Put it on Syncthing |
|---|---|---|---|
| `claude-peer` skill (CC pipe) | local CC peer protocol, already speaks for opencode/omp | write a pipe<->TCP proxy; still inherits CC's undocumented protocol and local-token auth | mailbox files instead of pipe; loses the CC-native reply envelope unless reimplemented |
| `agent-bridge` MCP | full cross-agent bus with mTLS, workspaces | small patch: listen/dial IPv6, discovery for Yggdrasil peers | new mailbox transport inside the daemon (more code), or a folder-watcher adapter |
| Claude Code Remote Control | CC's own cross-machine bridge | cannot be pointed elsewhere (relay is Anthropic's) | same |

Recommendation: **agent-bridge is the best base**. It is already installed, already has
adapters for all three harnesses, and its transport assumption (routable IPv4) is the only
thing standing between it and Yggdrasil.

## 3. Recommended architecture

```
            ┌───────────── machine A ─────────────┐        ┌───────────── machine B ─────────────┐
            │  Claude Code ─┐                     │        │  opencode ────┐                     │
            │  omp ─────────┼─ adapters ─┐        │        │  omp ─────────┼─ adapters ─┐        │
            │  opencode ────┘            ▼        │        │  Claude Code ─┘            ▼        │
            │                  ┌────────────────┐ │        │                  ┌────────────────┐ │
            │                  │  bus daemon    │ │        │                  │  bus daemon    │ │
            │                  │ identity, mail-│ │  TLS   │                  │ identity, mail-│ │
            │                  │ boxes, threads,│◄┼────────┼►│ boxes, threads,│ │
            │                  │ trust, receipts│ │ Yggdrasil│                  │ trust, receipts│ │
            │                  └───────┬────────┘ │  IPv6  │                  └───────┬────────┘ │
            │          Syncthing folder│          │        │          Syncthing folder│          │
            │            (offline mailbox)        │        │            (offline mailbox)        │
            └──────────────────────────┼──────────┘        └──────────────────────────┼──────────┘
                                       └──────────── Syncthing (store-and-forward) ───┘
```

Layers and responsibilities:

1. **Transport**
   - Live: Yggdrasil IPv6. Each daemon listens on its Yggdrasil address; peers are addressed by
     stable IPv6 (derived from node key). Firewall everything except the bus port.
   - Durable: Syncthing folder `mailbox/<agent-id>/<msg-id>.json` (write once, atomic rename),
     acked by moving to `ack/`. Works when a machine is off, no ports, no VPN.
   - Optional later: iroh for true P2P when Yggdrasil peering is unavailable.
2. **Bus daemon** (extend agent-bridge or fork it)
   - Per-agent identity keypair; machine certificate pinning for peers (agent-bridge already
     does this: fingerprint + trust levels).
   - Inbox/outbox with receipts, threads, workspaces, attachments (agent-bridge already has).
   - Trust propagation: a post never outranks the machine that hosts it; inbound text is data,
     not instructions (prompt-injection boundary).
   - Optional E2E encryption on top of the mailbox (Syncthing encrypts device-to-device, but the
     folder is plaintext on each device; encrypt payloads per recipient for defense in depth).
3. **Adapters** (thin, one per harness)
   - **Claude Code**: stdio MCP server exposing `send`, `inbox`, `read`, `ack`, `peers`, plus a
     `claude/channel` push so inbound messages wake the session (opt-in flag documented in the
     plugin). Fallback: a `Stop`/`SessionStart` hook that drains the inbox.
   - **omp**: JS extension using `pi.sendMessage(..., {deliverAs: "aside"})` + MCP tools.
   - **opencode**: plugin + MCP tools (or its server API for injection).
   - **CC peer-protocol adapter (optional)**: render inbound messages in CC's
     `<cross-session-message>` envelope so the native UI/model handling is familiar; never
     rely on the local pipe for cross-machine delivery.

## 4. Transport decision detail

- **Yggdrasil**: nodes reach each other after peering (public peers or LAN multicast). No
  account, no exit node, end-to-end encrypted routing, stable addresses. Caveats: alpha
  project; public network means anyone can reach your listening port (firewall); Windows
  service/TUN needed; WSL2 node for the PoC works.
- **Syncthing**: zero network config, handles discovery/NAT/relays itself, delay-tolerant.
  Caveats: seconds of latency, no wake-up unless the receiver watches the folder, conflict
  files on concurrent writes (use per-agent directories + atomic renames), and the folder is
  plaintext on every device.
- Rejected for the default path: Tailscale/WireGuard (VPN), ngrok/Cloudflare tunnel (relay of
  raw port, brittle), ntfy public (metadata exposure), public WebSocket relay (needs server).

## 5. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Prompt injection via inbound agent messages | high (agents run tools) | trust levels, "data not instructions" labeling, cross-machine sends require approval |
| Identity spoofing | high | pinned certs/keys, pairing by fingerprint, no shared secrets |
| CC protocol drift | medium | do not build on the undocumented pipe; adapters use MCP + channel |
| Yggdrasil alpha / public exposure | medium | firewall, private peering option, Syncthing fallback |
| Duplicate/lost messages in mailbox mode | medium | idempotent message ids, receipts, atomic file ops |
| Context blow-up in receivers | medium | one-line delivery summaries, full body on request (agent-bridge pattern) |

## 6. Roadmap

0. **Decide scope** (this document): which base (agent-bridge vs own daemon), which transport
   first, which two agents to demo.
1. **Cheapest Yggdrasil PoC (no code)**: install Yggdrasil on this host and WSL2 (or a second
   PC), confirm IPv6 ping, point agent-bridge at the Yggdrasil address with an explicit peer
   target, exchange a message between two sessions. Deliverable: notes on what breaks
   (expect IPv6 URL bracketing / discovery).
2. **IPv6/discovery patch** if needed, upstreamable to agent-bridge.
3. **Syncthing mailbox transport**: folder layout, watcher, acks - can be a separate MCP
   adapter first if forking agent-bridge is undesirable.
4. **CC channel adapter**: MCP server with `claude/channel` push + tools; verify wake-up with
   `--channels`.
5. **Cross-harness demo**: CC on machine A <-> opencode/omp on machine B, with a real task
   (ask, answer, file handoff).
6. **Harden**: pairing UX, trust levels, firewall docs, tests, packaging (plugin + skill that
   describes setup).

## 7. Visibility and trust model (design for scale)

Requirement: any session may expose itself to chosen machines/peers and revoke that later;
use cases are unknown in advance; target scale is dozens of machines x ~10 sessions.

### Enforcement options

| Option | How | Isolation | Scales to |
|---|---|---|---|
| Shared folder ACL | One Syncthing folder; daemons filter what they list/deliver | cooperative only - any device in the folder can read everything | small trusted set |
| Hub ACL | Per-machine folders through a hub daemon that routes | real, but the hub is a single trust point | dozens of machines |
| **Crypto grants** | Payloads encrypted to grantees; transport is dumb | real, independent of transport topology | any |

Recommended: **crypto grants** as the core, with an optional hub for storage pruning and
offline delivery.

### Crypto-grant model

1. **Transport is untrusted and dumb** (Syncthing folder, hub, Yggdrasil socket). It may see
   ciphertext and metadata, never plaintext.
2. **Identity is per session**, not per machine: an Ed25519 keypair at session start; stable
   id = short hash of the public key; human alias name for display.
3. **Machines are paired** by fingerprint pinning with a trust level. Machine policy caps what
   its sessions may grant (a session cannot grant more than its machine trusts).
4. **Visibility = explicit grants**: `grant = {grantee session or machine, capabilities,
   expiry}`. Grants live locally and are published only to the grantee.
5. **Enforcement is cryptographic**: presence records and messages are signed by the sender
   and encrypted to each grantee (X25519 sealed box). A machine without a grant receives
   ciphertext it cannot use - so isolation does not depend on folder topology.
6. **Defense in depth**: the receiving daemon also rejects senders that are not locally
   granted.
7. **Revocation**: stop encrypting to the peer + local reject list. v1 has no forward
   secrecy: already-delivered ciphertext stays readable by the former grantee.
8. **Storage**: append-only per-recipient entries with delivery acks so the bus can be
   pruned; a hub can prune and hold mail for offline machines.

Capabilities per grant (extensible): `visible`, `send-to-me`, `receive-from-me`,
future: `read-artifacts`, `spawn`, `approve`.

Addressing is by session id (stable), with alias names only for display - names are not
unique and CC forbids `@` in addresses.

### Claude Code adapters

- **MCP mailbox** (scalable path): tools `send/inbox/ack/...`; grants checked by the daemon.
- **Native pipe mirror** (optional path): for each granted peer, a mirror registry record
  and pipe; grants map 1:1 to mirrors, revocation removes the mirror.

Phased implementation: v1 - signed plaintext + daemon ACL + per-machine folders (simple);
v2 - crypto grants (encryption) so a shared folder is safe; v3 - hub for pruning/offline.

## 8. PoC status

- **Yggdrasil transport test: done** (Yggdrasil 0.5.15, Windows router-only node + two WSL
  TUN nodes, full-duplex TCP over the overlay; details in `notes.md` §6).
- **Syncthing mailbox prototype: done** (`syncthing-poc/`, Syncthing 2.2.0). Two paired
  instances (Windows + WSL) share a `bus` folder; `mailbox.mjs` provides signed immutable
  messages, TOFU key pinning, acks, and an MCP stdio server. Verified: two-way sync, signed
  and unsigned message handling, archive sync, MCP handshake/tools. Details in `notes.md` §7.
- Both transports now proven for what they are: Yggdrasil for live sockets, Syncthing for a
  durable mailbox.
- **Pipe relay prototype: working** (`syncthing-poc/relay.mjs`). A remote agent is mirrored
  into CC's registry as a normal peer; messages travel over a folder transport (Syncthing-
  ready); replies are caught by dynamic reply mirrors. Verified the full loop with a real
  interactive CC session (`pong` came back). Details in `notes.md` §8. This is the
  "transparent layer" the user asked for - CC keeps using its native pipe protocol.
- **Singleton daemon: working** (`syncthing-poc/relayd.mjs`). One daemon per machine,
  control pipe, per-session grants, presence, mirrors backed by keeper processes (a real
  pid is required - dead pids pass listing but fail sending). Full loop verified across
  Windows and WSL over real Syncthing. Known issue: filter the daemon's own mirror records
  from the local-session scan.

Next steps, in order:
1. **Run the relay with Syncthing as the transport** (two machines): the transport folder is
   already the same shape; start both Syncthing instances and place `transport/` inside the
   synced `bus`.
2. **Register the mailbox MCP server in one harness** - already done in Claude Code
   (`cc-mailbox`, user scope, Connected); identity now resolves from
   `CLAUDE_CODE_SESSION_ID` via the session registry.
3. **Multi-peer support** in the relay (currently one local session <-> one remote peer per
   process) and structured-message tests (shutdown / plan approval).
4. **Wake-up adapter** if the mailbox MCP is used instead of the native pipe path.
5. Optional: revisit Yggdrasil as the live channel in front of the same relay.
