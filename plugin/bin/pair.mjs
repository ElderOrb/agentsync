#!/usr/bin/env node
// pair.mjs - pair this machine's Syncthing with another machine by device ID.
//
// The code exchanged between machines is just the Syncthing device ID, like
// normal Syncthing pairing. Exposing sessions is a separate concern (relayd).
//
// Usage:
//   node pair.mjs id
//   node pair.mjs machines
//   node pair.mjs pair <device-id>
//   node pair.mjs unpair <device-id|name|prefix>

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const opts = { _: [] };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) {
    const next = process.argv[i + 1];
    if (next === undefined || next.startsWith("--")) opts[a.slice(2)] = true;
    else {
      opts[a.slice(2)] = next;
      i++;
    }
  } else opts._.push(a);
}
const command = opts._[0];

const AGENTSYNC_HOME = process.env.AGENTSYNC_HOME ?? path.join(os.homedir(), ".claude-control");
function localConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(AGENTSYNC_HOME, "config.json"), "utf8"));
  } catch {
    return {};
  }
}
const config = localConfig();
const machineName = config.machine ?? os.hostname();
const stHome = opts["syncthing-home"] ?? process.env.AGENTSYNC_SYNCTHING_HOME ?? config.syncthingHome;
const folderId = opts.folder ?? config.folder ?? "bus";
if (!stHome) throw new Error("set syncthingHome in ~/.claude-control/config.json or pass --syncthing-home");

const xml = fs.readFileSync(path.join(stHome, "config.xml"), "utf8");
const gui = /<gui[^>]*>[\s\S]*?<address>([^<]+)<\/address>[\s\S]*?<apikey>([^<]+)<\/apikey>/.exec(xml);
if (!gui) throw new Error(`cannot read gui address / api key from ${path.join(stHome, "config.xml")}`);
const base = `http://${gui[1]}`;
const apiKey = gui[2];

const DEVICE_RE = /^[A-Z0-9]{7}(-[A-Z0-9]{7}){7}$/;

// Which Syncthing executable to use: explicit argument, then env, then our
// config, then a copy shipped next to these tools, then PATH. The system
// Syncthing is only ever used as a BINARY - we always start it with our own
// --home, ports and discovery port, never its profile or service.
function syncthingBinary() {
  const dir = path.dirname(path.resolve(process.argv[1] ?? "."));
  const exe = process.platform === "win32" ? "syncthing.exe" : "syncthing";
  const candidates = [
    [opts["syncthing-bin"], "argument"],
    [process.env.AGENTSYNC_SYNCTHING_BIN, "env"],
    [config.syncthingBinary, "config"],
    [path.join(dir, exe), "bundled"],
  ];
  for (const [p, source] of candidates) {
    if (p && fs.existsSync(p)) return { path: p, source };
  }
  return { path: "syncthing", source: "path" };
}

// A pairing code carries the machine name so the other side can label the
// device with a real name:  AGS1:<machine>:<device-id>
function parseCode(value) {
  if (!value) return {};
  const m = /^AGS1:([^:]+):(.+)$/i.exec(value);
  if (m) return { machine: m[1], id: m[2].toUpperCase() };
  return { id: value.toUpperCase() };
}

// The self device ID comes from the running instance, not from config.xml:
// Syncthing rewrites that file and does not keep the self device first.
let cachedMyId;
async function myId() {
  if (!cachedMyId) cachedMyId = (await api("GET", "/rest/system/status")).myID;
  return cachedMyId;
}

async function api(method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { "X-API-Key": apiKey, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${(await res.text()).trim()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : undefined;
}

function resolveDevice(devices, needle) {
  const n = needle.toUpperCase();
  return (
    devices.find((d) => d.deviceID === n) ??
    devices.find((d) => d.deviceID.startsWith(n)) ??
    devices.find((d) => d.name?.toLowerCase() === needle.toLowerCase())
  );
}

// ---------- control pipe ----------

function relayCtl(op) {
  const sockPath = process.platform === "win32"
    ? `\\\\.\\pipe\\cc-relayd-${machineName}`
    : path.join(AGENTSYNC_HOME, `relayd-${machineName}.sock`);
  return new Promise((resolve, reject) => {
    const sock = net.connect(sockPath);
    let buf = "";
    sock.on("connect", () => sock.write(JSON.stringify({ op }) + "\n"));
    sock.on("data", (d) => (buf += d.toString()));
    sock.on("end", () => {
      try {
        resolve(JSON.parse(buf));
      } catch {
        reject(new Error("bad relayd reply"));
      }
    });
    sock.on("error", reject);
  });
}

async function main() {
  switch (command) {
    case "id":
      console.log(`AGS1:${machineName}:${await myId()}`);
      break;
    case "machines": {
      const devices = await api("GET", "/rest/config/devices");
      const conns = (await api("GET", "/rest/system/connections")).connections ?? {};
      const selfId = await myId();
      for (const d of devices) {
        const self = d.deviceID === selfId;
        const status = self ? "local" : conns[d.deviceID]?.connected ? "connected" : "offline";
        console.log(`${(d.name ?? "?").padEnd(24)} ${status.padEnd(10)} ${self ? "(self)" : ""}`.padEnd(45) + d.deviceID);
      }
      break;
    }
    case "pair": {
      const { machine: peerName, id } = parseCode(opts._[1]);
      if (!DEVICE_RE.test(id ?? "")) throw new Error(`"${opts._[1]}" is not a pairing code or Syncthing device ID`);
      if (id === (await myId())) throw new Error("that is this machine's own device ID");
      const devices = await api("GET", "/rest/config/devices");
      if (devices.some((d) => d.deviceID === id)) {
        console.log(`already paired with ${id}`);
      } else {
        await api("POST", "/rest/config/devices", {
          deviceID: id,
          name: peerName ?? `peer-${id.slice(0, 7)}`,
          autoAcceptFolders: true,
        });
        console.log(`paired with ${id}${peerName ? ` as "${peerName}"` : ""}`);
      }
      const folders = await api("GET", "/rest/config/folders");
      const folder = folders.find((f) => f.id === folderId);
      if (!folder) throw new Error(`folder "${folderId}" is not configured in this Syncthing`);
      if (!folder.devices.some((d) => d.deviceID === id)) {
        folder.devices.push({ deviceID: id, introducedBy: "", encryptionPassword: "" });
        await api("PUT", `/rest/config/folders/${folderId}`, folder);
        console.log(`shared folder "${folderId}" with ${id}`);
      }
      console.log(`\non the other machine run:  /agentsync:pair AGS1:${machineName}:${await myId()}`);
      break;
    }
    case "rename": {
      const devices = await api("GET", "/rest/config/devices");
      const dev = resolveDevice(devices, opts._[1] ?? "");
      const newName = opts._[2];
      if (!dev) throw new Error(`no paired device matches "${opts._[1]}"`);
      if (!newName) throw new Error("usage: pair.mjs rename <device-id|name> <new name>");
      dev.name = newName;
      await api("PUT", `/rest/config/devices/${dev.deviceID}`, dev);
      console.log(`renamed ${dev.deviceID} to "${newName}"`);
      break;
    }
    case "unpair": {
      const devices = await api("GET", "/rest/config/devices");
      const dev = resolveDevice(devices, opts._[1] ?? "");
      if (!dev) throw new Error(`no paired device matches "${opts._[1]}"`);
      if (dev.deviceID === myId) throw new Error("cannot unpair this machine from itself");
      for (const folder of await api("GET", "/rest/config/folders")) {
        const idx = folder.devices.findIndex((d) => d.deviceID === dev.deviceID);
        if (idx >= 0) {
          folder.devices.splice(idx, 1);
          await api("PUT", `/rest/config/folders/${folder.id}`, folder);
        }
      }
      await api("DELETE", `/rest/config/devices/${dev.deviceID}`);
      console.log(`unpaired ${dev.name ?? ""} ${dev.deviceID}`);
      break;
    }
    case "ping": {
      // Syncthing's REST API does not expose RTT, so measure a TCP handshake
      // to each peer's configured address instead.
      const devices = await api("GET", "/rest/config/devices");
      const conns = (await api("GET", "/rest/system/connections")).connections ?? {};
      const selfId = await myId();
      let targets = devices.filter((d) => d.deviceID !== selfId);
      if (opts._[1]) {
        const dev = resolveDevice(devices, opts._[1]);
        if (!dev) throw new Error(`no device matches "${opts._[1]}"`);
        targets = [dev];
      }
      for (const d of targets) {
        const addr = (d.addresses ?? []).find((a) => a.startsWith("tcp://"));
        const connected = conns[d.deviceID]?.connected ? "connected" : "offline";
        if (!addr) {
          console.log(`${(d.name ?? "?").padEnd(24)} ${connected.padEnd(10)} no tcp address`);
          continue;
        }
        const [host, port] = addr.slice(6).split(":");
        const times = [];
        for (let i = 0; i < 5; i++) {
          const t = await new Promise((resolve) => {
            const t0 = process.hrtime.bigint();
            const sock = net.connect(Number(port), host);
            const done = (ok) => {
              sock.destroy();
              resolve(ok ? Number(process.hrtime.bigint() - t0) / 1e6 : undefined);
            };
            sock.setTimeout(2000, () => done(false));
            sock.once("connect", () => done(true));
            sock.once("error", () => done(false));
          });
          if (t !== undefined) times.push(t);
        }
        if (times.length === 0) {
          console.log(`${(d.name ?? "?").padEnd(24)} ${connected.padEnd(10)} unreachable (${addr})`);
        } else {
          const min = Math.min(...times);
          const max = Math.max(...times);
          const avg = times.reduce((a, b) => a + b, 0) / times.length;
          console.log(`${(d.name ?? "?").padEnd(24)} ${connected.padEnd(10)} rtt min ${min.toFixed(1)} ms  avg ${avg.toFixed(1)} ms  max ${max.toFixed(1)} ms  (${addr})`);
        }
      }
      break;
    }
    case "binary": {
      const b = syncthingBinary();
      let version = "could not run";
      try {
        version = execFileSync(b.path, ["--version"], { encoding: "utf8" }).split("\n")[0].trim();
      } catch (e) {
        version = `error: ${String(e.message).split("\n")[0]}`;
      }
      console.log(`${b.path}  (source: ${b.source})`);
      console.log(version);
      break;
    }
    case "doctor": {
      const results = [];
      const check = (name, ok, detail = "") => results.push({ name, ok, detail });
      const bin = syncthingBinary();
      check("syncthing binary", true, `${bin.path} (${bin.source})`);
      try {
        const status = await api("GET", "/rest/system/status");
        const devices = await api("GET", "/rest/config/devices");
        const conns = (await api("GET", "/rest/system/connections")).connections ?? {};
        check("syncthing api", true, `${base}  myID ${status.myID.slice(0, 7)}`);
        const folders = await api("GET", "/rest/config/folders");
        const folder = folders.find((f) => f.id === folderId);
        if (!folder) {
          check(`folder ${folderId}`, false, "not configured");
        } else {
          const st = await api("GET", `/rest/db/status?folder=${folderId}`);
          check(
            `folder ${folderId}`,
            !st.errors && !st.pullErrors,
            `state=${st.state} files=${st.globalFiles} need=${st.needFiles} errors=${st.errors} pullErrors=${st.pullErrors}`,
          );
          const peers = folder.devices.filter((d) => d.deviceID !== status.myID).length;
          check("folder peers", peers > 0, `${peers} shared device(s)`);
        }
        for (const d of devices.filter((d) => d.deviceID !== status.myID)) {
          const c = conns[d.deviceID];
          check(`device ${d.name}`, !!c?.connected, c?.connected ? `${c.address} (${c.type})` : "offline");
        }
      } catch (e) {
        check("syncthing api", false, e.message);
      }
      try {
        const st = await relayCtl("status");
        check("relay daemon", true, `pid ${st.pid}  sessions=${st.sessions.length}  mirrors=${st.mirrors.length}`);
        const grants = st.grants ?? [];
        check("grants", grants.length > 0, grants.map((g) => `${g.session}->${g.to}`).join(", ") || "none");
        const peers = await relayCtl("peers");
        const list = peers.peers ?? [];
        if (list.length === 0) check("mirrors", false, "no remote session is mirrored");
        for (const p of list) check(`mirror ${p.machine}`, true, `${p.session} @ ${p.addr}`);
      } catch (e) {
        check("relay daemon", false, e.message);
      }
      for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(22)} ${r.detail}`);
      const failed = results.filter((r) => !r.ok).length;
      console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
      process.exitCode = failed ? 1 : 0;
      break;
    }
    default:
      console.error("usage: pair.mjs <id|machines|pair <code>|unpair <device>|rename <device> <name>|ping [device]|binary|doctor>");
      process.exit(2);
  }
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
