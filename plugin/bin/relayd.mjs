#!/usr/bin/env node
// relayd.mjs - one relay daemon per machine for Claude Code's native peer protocol.
//
// Claude Code addresses peers as `uds:\\.\pipe\LOCAL\cc-msg-<hex>` and replies
// connect straight to that pipe. The daemon therefore does NOT register fake
// peers for every remote session: it serves mirror pipes with the *remote*
// pipe names and hands the addresses to the model via its CLI. Registry records
// are only needed if we want a peer to appear in ListAgents (optional, later).
//
// Responsibilities:
//   - singleton per machine (lock file)
//   - presence: publish granted local sessions, consume remote presence
//   - mirror pipes: remote address -> transport, local address -> transport
//   - delivery: transport -> the local session pipe (authenticated with its token)
//   - grants: per session, per machine, revocable at runtime
//
// Commands (control pipe, one command per connection):
//   start   --machine <name> --transport <dir>
//   status | peers | grants
//   grant   --session <name> --to <machine> [--caps visible,send,receive]
//   revoke  --session <name> --to <machine>
//   stop

import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const HOME = process.env.RELAYD_HOME ?? path.join(os.homedir(), ".claude-control");
const SESSIONS = process.env.RELAYD_SESSIONS ?? path.join(os.homedir(), ".claude", "sessions");
// Bump together with agentsync-plugin/.claude-plugin/plugin.json (test enforces).
const VERSION = "0.1.0";

const args = { _: [] };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) {
    const next = process.argv[i + 1];
    if (next === undefined || next.startsWith("--")) args[a.slice(2)] = true;
    else {
      args[a.slice(2)] = next;
      i++;
    }
  } else args._.push(a);
}
const command = args._[0];
if (!command || args.help) {
  console.log(
    `agentsync relayd v${VERSION}\nusage: relayd.mjs <start|ensure|status|peers|machines|expose|unexpose|grant|revoke|forget|prune|whoami|stop> [--machine NAME] [--transport DIR] [--session NAME] [--to MACHINE]`,
  );
  process.exit(0);
}

// Machine name and transport can come from args, the environment or
// ~/.claude-control/config.json (written once per machine).
function fileConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(HOME, "config.json"), "utf8"));
  } catch {
    return {};
  }
}
const machineName = () => String(args.machine ?? process.env.CLAUDE_CONTROL_MACHINE ?? fileConfig().machine ?? os.hostname());
const transportPath = () => args.transport ?? process.env.CLAUDE_CONTROL_TRANSPORT ?? fileConfig().transport;

// What the local Syncthing copy is listening on (read from its config, never
// from a system-wide installation).
function syncthingInfo() {
  try {
    const home = fileConfig().syncthingHome;
    if (!home) return undefined;
    const xml = fs.readFileSync(path.join(home, "config.xml"), "utf8");
    const gui = /<gui[^>]*>[\s\S]*?<address>([^<]+)<\/address>/.exec(xml)?.[1];
    const listen = /<listenAddress>([^<]+)<\/listenAddress>/.exec(xml)?.[1];
    return { home, gui, listen };
  } catch {
    return undefined;
  }
}

function syncthingApiKey() {
  try {
    const xml = fs.readFileSync(path.join(fileConfig().syncthingHome, "config.xml"), "utf8");
    return /<gui[^>]*>[\s\S]*?<apikey>([^<]+)<\/apikey>/.exec(xml)?.[1];
  } catch {
    return undefined;
  }
}

// Every machine we may expose to, except this one: paired Syncthing devices
// (by their local names, which we keep equal to the machine names) plus
// machines seen before.
async function knownMachines(state) {
  const names = new Set(Object.keys(state.seen ?? {}));
  const info = syncthingInfo();
  const key = syncthingApiKey();
  if (info?.gui && key) {
    try {
      const headers = { "X-API-Key": key };
      const status = await (await fetch(`http://${info.gui}/rest/system/status`, { headers })).json();
      const devices = await (await fetch(`http://${info.gui}/rest/config/devices`, { headers })).json();
      for (const d of devices) if (d.deviceID !== status.myID && d.name) names.add(d.name);
    } catch {}
  }
  names.delete(machineName());
  return [...names];
}

const IS_WINDOWS = process.platform === "win32";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z");
const pipeHex = (p) => (/([0-9a-f]{32})$/i.exec(p) ?? [])[1]?.toLowerCase();

// Session and machine names become file and pipe names: sanitize anything a
// filesystem may reject (Claude can rename a session to "Agentsync:peers command").
function safeSegment(value) {
  return String(value).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
}

// The presence file is keyed by the session id, which is stable across the
// constant renames Claude does - a rename then updates one file in place
// instead of delete+create churn on both machines.
function presenceFileName(rec) {
  return `${safeSegment(rec.sessionId ?? rec.name)}.json`;
}

const machineSegment = () => safeSegment(machineName());
const controlPath = (machine) => (IS_WINDOWS ? `\\\\.\\pipe\\cc-relayd-${safeSegment(machine)}` : path.join(HOME, `relayd-${safeSegment(machine)}.sock`));
const lockPath = (machine) => path.join(HOME, `relayd-${safeSegment(machine)}.lock`);
const statePath = (machine) => path.join(HOME, `relayd-${safeSegment(machine)}.json`);
const mirrorPath = (addr) => addr; // mirrors keep the remote pipe name exactly

// ---------- registry ----------

function listSessions() {
  const out = [];
  if (!fs.existsSync(SESSIONS)) return out;
  for (const f of fs.readdirSync(SESSIONS)) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(SESSIONS, f), "utf8"));
      rec._file = f;
      out.push(rec);
    } catch {}
  }
  return out;
}

function keyForPipe(addr) {
  const sha = crypto.createHash("sha256").update(addr.toLowerCase()).digest("hex");
  for (const f of fs.readdirSync(SESSIONS)) {
    if (f.endsWith(`.${sha}.key`)) return JSON.parse(fs.readFileSync(path.join(SESSIONS, f), "utf8"));
  }
  // fall back: any key file of a session whose record points at this pipe
  const rec = listSessions().find((r) => r.messagingSocketPath === addr);
  if (rec) {
    const f = fs.readdirSync(SESSIONS).find((x) => x.startsWith(`${rec.pid}.`) && x.endsWith(".key"));
    if (f) return JSON.parse(fs.readFileSync(path.join(SESSIONS, f), "utf8"));
  }
  return undefined;
}

async function deliver(addr, frame) {
  const key = keyForPipe(addr);
  if (!key) throw new Error(`no token for ${addr}`);
  await new Promise((resolve, reject) => {
    const sock = net.connect(addr);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("delivery timeout (pipe did not accept)"));
    }, 5000);
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on("connect", () => {
      clearTimeout(timer);
      sock.write(JSON.stringify({ type: "auth", token: key.peerToken }) + "\n");
      sock.write(JSON.stringify(frame) + "\n");
      sock.end();
      resolve();
    });
  });
}

// ---------- mirror records ----------
//
// CC only sends to a `uds:` address that has a registry record ("ENOINBOX"
// otherwise). One record file per pid means one real process per record: the
// daemon spawns a tiny keeper (`cmd /c ping`) per mirror, writes the record with
// the keeper's pid and exact procStart, and serves the pipe itself. The keeper
// costs a couple of MB, not a Node process.
// Claude Code's pid domain on Windows is "win32:<lowercase hostname>".
const RECORD_DOMAIN = IS_WINDOWS ? `win32:${os.hostname().toLowerCase()}` : "posix:local";
const records = new Map(); // addr -> {pid, token, keeper}

function procStartTicks(pid) {
  if (!IS_WINDOWS) return undefined; // only Claude Code on Windows validates .NET ticks
  const ps = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate.Ticks`;
  for (let i = 0; i < 10; i++) {
    try {
      const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" }).trim();
      if (out) return out;
    } catch {}
    const until = Date.now() + 200;
    while (Date.now() < until) {} // give the process a moment to appear
  }
  throw new Error(`cannot read procStart for pid ${pid}`);
}

function spawnKeeper() {
  const child = IS_WINDOWS
    ? spawn("cmd.exe", ["/c", "ping", "-n", "1000000", "127.0.0.1"], { windowsHide: true, stdio: "ignore" })
    : spawn("sleep", ["1000000"], { stdio: "ignore" });
  return { pid: child.pid, child, ticks: procStartTicks(child.pid) };
}

function ensureRecord(addr, name) {
  const existing = records.get(addr);
  if (existing) return existing;
  const keeper = spawnKeeper();
  const token = crypto.randomBytes(16).toString("hex");
  const now = Date.now();
  const record = {
    pid: keeper.pid,
    sessionId: crypto.randomUUID(),
    cwd: process.cwd(),
    startedAt: now,
    procStart: keeper.ticks,
    version: "2.1.353",
    peerProtocol: 1,
    peerFeatures: [],
    kind: "interactive",
    entrypoint: "cli",
    pidDomain: RECORD_DOMAIN,
    asksForConvertedSkills: null,
    messagingSocketPath: addr,
    name,
    nameSource: "user",
    nameSince: now,
    sessionSince: now,
    formerNames: [],
    status: "idle",
    updatedAt: now,
    statusUpdatedAt: now,
  };
  fs.mkdirSync(SESSIONS, { recursive: true });
  fs.writeFileSync(path.join(SESSIONS, `${keeper.pid}.json`), JSON.stringify(record));
  const sha = crypto.createHash("sha256").update(addr.toLowerCase()).digest("hex");
  fs.writeFileSync(
    path.join(SESSIONS, `${keeper.pid}.${sha}.key`),
    JSON.stringify({ peerToken: token, procStartFt: keeper.ticks, pidDomain: RECORD_DOMAIN }),
  );
  const entry = { pid: keeper.pid, token, keeper };
  records.set(addr, entry);
  return entry;
}

function removeRecord(addr) {
  const rec = records.get(addr);
  if (!rec) return;
  try {
    if (IS_WINDOWS) execFileSync("taskkill", ["/PID", String(rec.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(rec.pid);
  } catch {}
  if (!IS_WINDOWS) {
    // Unix sockets are filesystem entries; remove the stale socket file.
    try {
      fs.rmSync(addr, { force: true });
    } catch {}
  }
  try {
    fs.rmSync(path.join(SESSIONS, `${rec.pid}.json`), { force: true });
    for (const f of fs.readdirSync(SESSIONS)) {
      if (f.startsWith(`${rec.pid}.`) && f.endsWith(".key")) fs.rmSync(path.join(SESSIONS, f), { force: true });
    }
  } catch {}
  records.delete(addr);
}

function removeRecords() {
  for (const addr of [...records.keys()]) removeRecord(addr);
}

// Keep the mirror record's status in step with the remote session's status.
function setMirrorStatus(addr, status) {
  for (const f of fs.readdirSync(SESSIONS)) {
    if (!/^\d+\.json$/.test(f)) continue;
    const file = path.join(SESSIONS, f);
    try {
      const rec = JSON.parse(fs.readFileSync(file, "utf8"));
      if (rec.messagingSocketPath !== addr || rec.status === status) continue;
      rec.status = status;
      rec.statusUpdatedAt = Date.now();
      rec.updatedAt = Date.now();
      fs.writeFileSync(file, JSON.stringify(rec));
    } catch {}
  }
}

// Keep the mirror record's advertised peer features in step with the remote.
function setMirrorFeatures(addr, features) {
  const want = JSON.stringify(features ?? []);
  for (const f of fs.readdirSync(SESSIONS)) {
    if (!/^\d+\.json$/.test(f)) continue;
    const file = path.join(SESSIONS, f);
    try {
      const rec = JSON.parse(fs.readFileSync(file, "utf8"));
      if (rec.messagingSocketPath !== addr || JSON.stringify(rec.peerFeatures ?? []) === want) continue;
      rec.peerFeatures = features ?? [];
      rec.updatedAt = Date.now();
      fs.writeFileSync(file, JSON.stringify(rec));
    } catch {}
  }
}

// Address translation: a peer's address comes from another machine, which may
// use another address space (Windows named pipe <> Unix socket path). The local
// mirror of such an address gets a local address, and the envelope's `from`
// attribute is rewritten so the local session can reply.
function isLocalAddressShape(addr) {
  return IS_WINDOWS ? /^[\\/]{2}[.?][\\/]pipe[\\/]/i.test(addr) : addr.startsWith("/");
}

function localAddressFor(remoteAddr) {
  if (isLocalAddressShape(remoteAddr)) return remoteAddr;
  const h = crypto.createHash("sha256").update(remoteAddr).digest("hex").slice(0, 32);
  return IS_WINDOWS ? `\\\\.\\pipe\\LOCAL\\cc-msg-${h}` : path.join(HOME, `mirror-${h.slice(0, 16)}.sock`);
}

function rewriteFrom(frame, localAddr, fromName) {
  if (typeof frame?.message?.content !== "string") return frame;
  let content = frame.message.content.replace(/(from="uds:)[^"]+/g, `$1${localAddr}`);
  if (fromName) content = content.replace(/(from-name=")[^"]*/g, `$1${fromName}`);
  return { ...frame, from: `uds:${localAddr}`, message: { ...frame.message, content } };
}

// ---------- transport ----------
function dir(...parts) {
  const d = path.join(args.transport, ...parts.map(safeSegment));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function writeAtomic(file, obj) {
  const data = JSON.stringify(obj, null, 2);
  try {
    if (fs.readFileSync(file, "utf8") === data) return false; // unchanged: no churn
  } catch {}
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data);
  // Syncthing may hold the destination open while scanning: retry briefly.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      if (i >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      const until = Date.now() + 100;
      while (Date.now() < until) {}
    }
  }
}

// ---------- daemon ----------

function loadState(machine) {
  try {
    return JSON.parse(fs.readFileSync(statePath(machine), "utf8"));
  } catch {
    return { grants: [], seen: {} };
  }
}

function saveState(machine, state) {
  fs.mkdirSync(HOME, { recursive: true });
  writeAtomic(statePath(machine), state);
}

async function daemon() {
  const machine = machineName();
  if (!args.transport) args.transport = transportPath();
  if (!args.transport) throw new Error("--transport is required");

  // singleton
  fs.mkdirSync(HOME, { recursive: true });
  const lock = lockPath(machine);
  try {
    const fd = fs.openSync(lock, "wx");
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch {
    const pid = Number(fs.readFileSync(lock, "utf8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    if (alive) {
      console.error(`relayd for "${machine}" already running (pid ${pid})`);
      process.exit(1);
    }
    fs.rmSync(lock, { force: true });
    const fd = fs.openSync(lock, "wx");
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  }

  const state = loadState(machine);
  const sessions = new Map(); // name -> record
  const mirrors = new Map(); // remote/local pipe address -> {machine, peer, server}
  let stopped = false;
  let wakeups = 0;
  let watching = false;
  let wakeResolve;
  let wakePromise = new Promise((r) => (wakeResolve = r));
  const wake = () => {
    wakeups++;
    wakeResolve?.();
    wakePromise = new Promise((r) => (wakeResolve = r));
  };
  let fsWatcher;
  try {
    let timer;
    fsWatcher = fs.watch(args.transport, { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(wake, 100); // debounce event bursts
    });
    fsWatcher.on("error", () => {});
    watching = true;
  } catch (e) {
    console.error(`fs.watch unavailable (${e.message}); polling only`);
  }

  const log = (...a) => console.error(new Date().toISOString(), ...a);

  function refreshSessions() {
    sessions.clear();
    const keeperPids = new Set([...records.values()].map((r) => r.pid));
    for (const r of listSessions()) {
      if (!r.name || r.pid === process.pid) continue;
      if (keeperPids.has(r.pid) || mirrors.has(r.messagingSocketPath)) continue; // our own mirror records
      try {
        process.kill(r.pid, 0);
      } catch {
        continue;
      }
      sessions.set(r.name, r);
    }
  }

  function grantedMachines(rec) {
    return state.grants
      .filter((g) => (g.sessionId ? g.sessionId === rec.sessionId : g.session === rec.name))
      .map((g) => g.to);
  }

  // A grant follows a session across renames via its sessionId.
  function grantMatches(g, sessionName) {
    const rec = sessions.get(sessionName);
    if (rec && g.sessionId) return g.sessionId === rec.sessionId;
    return g.session === sessionName;
  }

  // Keep the mirror record's name in step with the remote session's name.
  function updateMirrorName(addr, name) {
    const entry = mirrors.get(addr);
    if (entry) entry.session = name;
    for (const f of fs.readdirSync(SESSIONS)) {
      if (!/^\d+\.json$/.test(f)) continue;
      const file = path.join(SESSIONS, f);
      try {
        const rec = JSON.parse(fs.readFileSync(file, "utf8"));
        if (rec.messagingSocketPath !== addr || rec.name === name) continue;
        rec.name = name;
        rec.updatedAt = Date.now();
        fs.writeFileSync(file, JSON.stringify(rec));
      } catch {}
    }
  }

  function publishPresence() {
    const published = new Set();
    for (const [name, rec] of sessions) {
      const to = grantedMachines(rec);
      if (to.length === 0) continue;
      writeAtomic(path.join(dir(machine, "presence"), presenceFileName(rec)), {
        machine,
        session: name,
        pipe: rec.messagingSocketPath,
        caps: ["visible", "send", "receive"],
        status: rec.status ?? "idle",
        features: rec.peerFeatures ?? [],
        to,
      });
      published.add(presenceFileName(rec));
    }
    // Remove presence of sessions that exited or are no longer granted.
    for (const f of fs.readdirSync(dir(machine, "presence"))) {
      if (!published.has(f)) fs.rmSync(path.join(dir(machine, "presence"), f), { force: true });
    }
  }

  const pendingMirrors = new Map(); // remote addr -> in-flight promise

  async function ensureMirror(remoteAddr, peerMachine, peerSession, displayName = peerSession, source = "reply") {
    const localAddr = localAddressFor(remoteAddr);
    if (mirrors.has(localAddr)) return mirrors.get(localAddr);
    if (pendingMirrors.has(localAddr)) return pendingMirrors.get(localAddr);
    const job = (async () => {
      const server = net.createServer((sock) => {
        const rl = readline.createInterface({ input: sock });
        let authed = false;
        rl.on("line", (line) => {
          if (!line.trim()) return;
          let frame;
          try {
            frame = JSON.parse(line);
          } catch {
            return;
          }
          if (!authed) {
            if (frame.type === "auth" && frame.token === mirrors.get(localAddr)?.token) {
              authed = true;
              return;
            }
            sock.destroy();
            return;
          }
          const target = path.join(dir(peerMachine, "inbox"), `${stamp()}-${crypto.randomUUID()}.json`);
          writeAtomic(target, { fromMachine: machine, targetPipe: remoteAddr, peerMachine, peerSession, frame });
          log(`-> ${peerMachine}: ${frame.msg_id ?? "?"}`);
        });
        sock.on("error", () => {});
      });
      try {
        await new Promise((resolve, reject) => {
          const onError = (e) => reject(e);
          server.once("error", onError);
          server.listen(localAddr, () => {
            server.off("error", onError);
            resolve();
          });
        });
      } catch (e) {
        if (e.code === "EADDRINUSE") {
          // A real local session already owns this address; CC can reply directly.
          const entry = { machine: peerMachine, session: peerSession, server: undefined, remoteAddr, localAddr, source, external: true, token: undefined };
          mirrors.set(localAddr, entry);
          return entry;
        }
        throw e;
      }
      const record = ensureRecord(localAddr, displayName);
      const entry = { machine: peerMachine, session: peerSession, displayName, server, remoteAddr, localAddr, source, token: record.token };
      mirrors.set(localAddr, entry);
      log(`mirror ${localAddr} for ${peerMachine}/${peerSession}${localAddr === remoteAddr ? "" : ` (remote ${remoteAddr})`}`);
      return entry;
    })();
    pendingMirrors.set(localAddr, job);
    try {
      return await job;
    } finally {
      pendingMirrors.delete(localAddr);
    }
  }

  function consumePresence() {
    const aliases = fileConfig().machineAliases ?? {};
    const blocked = new Set(state.blocked ?? []);
    const expected = new Map(); // remote addr -> { machine, session, displayName, status }
    // Visibility is the choice of the machine that shares: any session exposed
    // to us is mirrored. This grants the other machine nothing of ours - our
    // sessions are shared only through our own grants. Machines we forgot are
    // ignored until they are exposed to again.
    for (const entry of fs.readdirSync(args.transport, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pdir = path.join(args.transport, entry.name, "presence");
      if (!fs.existsSync(pdir)) continue;
      for (const f of fs.readdirSync(pdir)) {
        if (!f.endsWith(".json")) continue;
        let p;
        try {
          p = JSON.parse(fs.readFileSync(path.join(pdir, f), "utf8"));
        } catch {
          continue;
        }
        if (!p.machine || p.machine === machine) continue;
        if (blocked.has(p.machine)) continue;
        if (!p.to?.includes(machine)) continue;
        expected.set(p.pipe, {
          machine: p.machine,
          session: p.session,
          // Names are only labels (routing uses uds: addresses), but they must
          // be unique across machines: always prefix with the machine label.
          displayName: `${aliases[p.machine] ?? p.machine}-${p.session}`,
          status: p.status ?? "idle",
          features: p.features ?? [],
        });
      }
    }
    // The remote session is gone (or no longer granted): drop its mirror so it
    // disappears from ListAgents exactly like an exited local session.
    for (const [addr, m] of [...mirrors]) {
      if (m.source !== "presence") continue;
      if (expected.has(m.remoteAddr)) continue;
      m.server?.close();
      mirrors.delete(addr);
      removeRecord(addr);
      log(`removed mirror ${addr} (${m.machine}/${m.session} gone)`);
    }
    for (const [pipe, info] of expected) {
      ensureMirror(pipe, info.machine, info.session, info.displayName, "presence")
        .then((entry) => {
          setMirrorStatus(entry.localAddr, info.status);
          updateMirrorName(entry.localAddr, info.displayName);
          setMirrorFeatures(entry.localAddr, info.features);
        })
        .catch((e) => log(`mirror ${pipe}: ${e.message}`));
    }
  }

  async function consumeInbox() {
    const inbox = dir(machine, "inbox");
    const done = dir(machine, "inbox", ".processed");
    for (const f of fs.readdirSync(inbox)) {
      if (!f.endsWith(".json")) continue;
      const full = path.join(inbox, f);
      try {
        const payload = JSON.parse(fs.readFileSync(full, "utf8"));
        let frame = payload.frame;
        // Idempotency: Syncthing can duplicate a file (conflict copy, re-sync),
        // so a message id is delivered at most once.
        const msgId = frame?.msg_id;
        state.delivered = state.delivered ?? [];
        if (msgId && state.delivered.includes(msgId)) {
          log(`duplicate ${msgId} ignored`);
          fs.renameSync(full, path.join(done, f));
          continue;
        }
        // CC may reply to any address it received as `from`; make sure that
        // address resolves locally (record + pipe) before it tries, and rewrite
        // the envelope when the remote address is from another address space.
        if (frame?.from?.startsWith("uds:")) {
          const replyAddr = frame.from.slice(4);
          // The reply mirror belongs to the machine that SENT us this frame
          // (payload.fromMachine), not to the mirror the frame arrived for.
          const remoteMachine = payload.fromMachine ?? payload.peerMachine;
          const fromName = /from-name="([^"]*)"/.exec(frame.message?.content ?? "")?.[1] ?? payload.peerSession;
          const aliases = fileConfig().machineAliases ?? {};
          const entry = await ensureMirror(
            replyAddr,
            remoteMachine,
            fromName,
            `${aliases[remoteMachine] ?? remoteMachine}-${fromName}`,
          );
          // The local peer list shows the mirror's name (prefixed with the
          // machine), so the envelope must show the same name or CC cannot
          // reply by name.
          frame = rewriteFrom(frame, entry.localAddr, entry.displayName);
        }
        const targetAddr = payload.targetPipe;
        if (targetAddr) {
          await deliver(targetAddr, frame).catch((e) => {
            log(`deliver to ${targetAddr} failed: ${e.message}`);
            refreshSessions();
          });
          log(`delivered ${frame?.msg_id ?? "?"} to ${targetAddr}`);
        }
        if (msgId) {
          state.delivered.push(msgId);
          if (state.delivered.length > 2000) state.delivered = state.delivered.slice(-2000);
          saveState(machine, state);
        }
      } catch (e) {
        log(`bad inbox file ${f}: ${e.message}`);
      }
      fs.renameSync(full, path.join(done, f));
    }
  }

  // Drop grants whose session no longer exists (leftovers from restarts) and
  // mirrors of machines nobody grants any more.
  function pruneGrants() {
    const liveIds = new Set([...sessions.values()].map((r) => r.sessionId));
    const liveNames = new Set(sessions.keys());
    const before = state.grants.length;
    state.grants = state.grants.filter((g) => (g.sessionId ? liveIds.has(g.sessionId) : liveNames.has(g.session)));
    const machines = new Set(state.grants.map((g) => g.to));
    for (const [addr, m] of [...mirrors]) {
      if (machines.has(m.machine)) continue;
      m.server?.close();
      mirrors.delete(addr);
      removeRecord(addr);
    }
    if (before !== state.grants.length) saveState(machine, state);
    return before - state.grants.length;
  }

  // control pipe
  const control = net.createServer((sock) => {
    readline.createInterface({ input: sock }).on("line", async (line) => {
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        sock.end(JSON.stringify({ ok: false, error: "bad json" }) + "\n");
        return;
      }
      const reply = (obj) => sock.end(JSON.stringify(obj) + "\n");
      try {
        switch (req.op) {
          case "status":
            reply({ ok: true, version: VERSION, pid: process.pid, machine, sessions: [...sessions.keys()], mirrors: [...mirrors.keys()], grants: state.grants, syncthing: syncthingInfo(), watching, wakeups });
            break;
          case "peers":
            reply({ ok: true, peers: [...mirrors.entries()].map(([addr, m]) => ({ addr, machine: m.machine, session: m.session })) });
            break;
          case "grant":
          case "expose": {
            const rec = sessions.get(req.session);
            if (!rec) throw new Error(`no live session "${req.session}"`);
            const targets = req.to === "all" ? await knownMachines(state) : [req.to];
            if (targets.length === 0) throw new Error("no other machines known");
            for (const to of targets) {
              if (!grantedMachines(rec).includes(to)) {
                state.grants.push({ session: rec.name, sessionId: rec.sessionId, to, caps: req.caps ?? "visible,send,receive", since: new Date().toISOString() });
              }
              state.blocked = (state.blocked ?? []).filter((m) => m !== to);
              state.seen = { ...(state.seen ?? {}), [to]: {} };
            }
            saveState(machine, state);
            reply({ ok: true, grants: state.grants });
            break;
          }
          case "revoke":
          case "unexpose": {
            state.grants = state.grants.filter((g) => !(grantMatches(g, req.session) && (req.to === "all" || g.to === req.to)));
            const touched = req.to === "all" ? [...new Set([...mirrors.values()].map((m) => m.machine))] : [req.to];
            for (const to of touched) {
              if (state.grants.some((g) => g.to === to)) continue;
              for (const [addr, m] of [...mirrors]) {
                if (m.machine !== to) continue;
                m.server.close();
                mirrors.delete(addr);
                removeRecord(addr);
              }
            }
            saveState(machine, state);
            reply({ ok: true, grants: state.grants });
            break;
          }
          case "prune":
            reply({ ok: true, removed: pruneGrants(), grants: state.grants });
            break;
          case "forget": {
            state.grants = state.grants.filter((g) => g.to !== req.to);
            // Stop seeing that machine until it is exposed to again.
            state.blocked = [...new Set([...(state.blocked ?? []), req.to])];
            for (const [addr, m] of [...mirrors]) {
              if (m.machine !== req.to) continue;
              m.server?.close();
              mirrors.delete(addr);
              removeRecord(addr);
            }
            if (state.seen) delete state.seen[req.to];
            saveState(machine, state);
            reply({ ok: true, grants: state.grants });
            break;
          }
          case "machines":
            reply({ ok: true, machines: Object.keys(state.seen ?? {}) });
            break;
          case "stop":
            reply({ ok: true });
            stopped = true;
            // Exit even if the loop is stuck in a pending delivery.
            setTimeout(() => process.exit(0), 200).unref();
            break;
          default:
            reply({ ok: false, error: `unknown op ${req.op}` });
        }
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    });
    sock.on("error", () => {});
  });
  await new Promise((r) => control.listen(controlPath(machine), r));
  log(`relayd "${machine}" listening on ${controlPath(machine)} (pid ${process.pid})`);

  const cleanup = () => {
    removeRecords();
    fs.rmSync(lockPath(machine), { force: true });
    for (const m of mirrors.values()) m.server.close();
    fsWatcher?.close();
    control.close();
  };
  process.on("exit", cleanup);

  let ticks = 0;
  while (!stopped) {
    try {
      refreshSessions();
      ticks++;
      if (ticks === 1 || ticks % 120 === 0) pruneGrants();
      publishPresence();
      consumePresence();
      await consumeInbox();
    } catch (e) {
      log(`tick failed: ${e.message}`);
    }
    await Promise.race([sleep(1000), wakePromise]);
  }
  process.exit(0);
}

// ---------- client ----------

function sessionIdentity() {
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (!sid) return undefined;
  for (const rec of listSessions()) if (rec.sessionId === sid && rec.name) return rec.name;
  return undefined;
}

async function ensureDaemon(machine) {
  const alive = () =>
    new Promise((resolve) => {
      const sock = net.connect(controlPath(machine));
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => resolve(false));
    });
  if (await alive()) {
    console.log(`relayd ${machine} already running`);
    return;
  }
  const transport = transportPath();
  const child = spawn(
    process.execPath,
    [process.argv[1], "start", "--machine", machine, ...(transport ? ["--transport", transport] : [])],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  child.unref();
  for (let i = 0; i < 50; i++) {
    if (await alive()) {
      console.log(`relayd ${machine} started (pid ${child.pid})`);
      return;
    }
    await sleep(200);
  }
  throw new Error("relayd did not start");
}

async function client() {
  const machine = machineName();
  if (command === "whoami") {
    console.log(sessionIdentity() ?? "unknown");
    return;
  }
  if (command === "ensure") {
    await ensureDaemon(machine);
    return;
  }
  const req = { op: command === "start" ? "status" : command, ...args };
  const sessionScoped = ["grant", "revoke", "expose", "unexpose"];
  if (sessionScoped.includes(command) && req.session === undefined) {
    const who = sessionIdentity();
    if (!who) throw new Error("no CLAUDE_CODE_SESSION_ID in the environment: pass --session explicitly");
    req.session = who;
  }
  await new Promise((resolve, reject) => {
    const sock = net.connect(controlPath(machine));
    sock.on("error", reject);
    sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
    const rl = readline.createInterface({ input: sock });
    rl.on("error", (e) => {
      console.error(e.message);
      process.exitCode = 1;
      resolve();
    });
    rl.on("line", (line) => {
      console.log(line);
      resolve();
    });
  });
}

const run = command === "start" ? daemon : client;
run().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
