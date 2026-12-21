// Transport test: one relay daemon whose transport folder is replicated
// (copied) to a second root that stands for the other machine. Exercises
// presence replication, mirror creation, outbound frames and inbound delivery
// without Syncthing, Claude Code or the network.
//
// A true two-daemon test needs two hosts: Windows named pipes are global to
// the machine, so a mirror of the other side's session address collides with
// that session's real pipe when both run on one host.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  RELAYD,
  ctl,
  env,
  fakeSession,
  mirrorToken,
  randomAddress,
  randomHex,
  sleep,
  speak,
  tempDir,
  waitUntil,
} from "./helpers.mjs";

const machine = `ma-${randomHex().slice(0, 6)}`;
const peerMachine = `mb-${randomHex().slice(0, 6)}`;
const transportA = tempDir("tr-a-");
const transportB = tempDir("tr-b-");
const sessions = tempDir("tr-sessions-");
const home = tempDir("tr-home-");
const ctx = { machine, home, sessions };
const remotePipe = randomAddress();

let daemon;
let session;
let copier;

function replicate(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name.endsWith(".tmp")) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) replicate(s, d);
    else {
      // like Syncthing, also propagate modifications of existing files
      const sStat = fs.statSync(s);
      const dStat = fs.existsSync(d) ? fs.statSync(d) : undefined;
      if (!dStat || sStat.mtimeMs > dStat.mtimeMs || sStat.size !== dStat.size) fs.copyFileSync(s, d);
    }
  }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
}

before(async () => {
  session = await fakeSession("session-a", sessions);
  daemon = spawn(process.execPath, [RELAYD, "start", "--machine", machine, "--transport", transportA], {
    env: env(home, sessions),
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  daemon.stderr.pipe(fs.createWriteStream(path.join(home, "daemon.err")));
  await waitUntil(() => {
    try {
      return ctl(ctx, "status").ok;
    } catch {
      return false;
    }
  }, { timeout: 20000 });
  copier = setInterval(() => {
    replicate(transportA, transportB);
    replicate(transportB, transportA);
  }, 300);
});

after(async () => {
  clearInterval(copier);
  try {
    ctl(ctx, "stop");
  } catch {}
  daemon?.kill();
  session?.close();
  await sleep(300);
});

test("presence replicated from the peer machine creates a mirror", async () => {
  ctl(ctx, "grant", { session: "session-a", to: peerMachine });
  writeJson(path.join(transportB, peerMachine, "presence", "remote-x.json"), {
    machine: peerMachine,
    session: "remote-x",
    pipe: remotePipe,
    caps: ["visible", "send", "receive"],
    to: [machine],
  });
  await waitUntil(() => mirrorToken(sessions, remotePipe), { timeout: 20000 });
});

test("outbound frame from the session reaches the peer machine", async () => {
  const frame = {
    msgV: 1,
    msg_id: "out-1",
    type: "user",
    message: { role: "user", content: "hello from A" },
    from: `uds:${session.pipe}`,
  };
  await speak(remotePipe, mirrorToken(sessions, remotePipe), frame);
  const received = await waitUntil(() => {
    const dir = path.join(transportB, peerMachine, "inbox");
    if (!fs.existsSync(dir)) return undefined;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const payload = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (payload.frame?.msg_id === "out-1") return payload;
    }
    return undefined;
  }, { timeout: 20000 });
  assert.deepEqual(received.frame, frame);
});

test("inbound frame replicated from the peer machine is delivered to the session", async () => {  const frame = {
    msgV: 1,
    msg_id: "in-1",
    type: "user",
    message: { role: "user", content: "hello from B" },
    from: `uds:${remotePipe}`,
  };
  writeJson(path.join(transportB, machine, "inbox", `${Date.now()}-in1.json`), {
    fromMachine: peerMachine,
    targetPipe: session.pipe,
    peerMachine,
    peerSession: "remote-x",
    frame,
  });
  await waitUntil(() => session.frames.some((f) => f.msg_id === "in-1"), { timeout: 20000 });
});

test("a renamed session is re-published under the new name with the same address", async () => {
  const file = path.join(sessions, `${session.keeper.pid}.json`);
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...rec, name: "session-a-renamed" }));
  await waitUntil(() => {
    const dir = path.join(transportB, machine, "presence");
    if (!fs.existsSync(dir)) return false;
    return fs.readdirSync(dir).some((f) => {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        return p.session === "session-a-renamed" && p.pipe === session.pipe;
      } catch {
        return false;
      }
    });
  }, { timeout: 20000 });
});
