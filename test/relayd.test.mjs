// Integration tests for relayd: singleton daemon, grants, presence, mirrors,
// routing and frame transparency. Runs against a temp registry - never the
// real Claude Code session directory.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  RELAYD,
  canConnect,
  ctl,
  env,
  fakeSession,
  mirrorToken,
  mirrorRecord,
  randomAddress,
  randomHex,
  sleep,
  speak,
  tempDir,
  waitUntil,
} from "./helpers.mjs";

const machine = `test-${randomHex().slice(0, 8)}`;
const home = tempDir("relayd-home-");
const sessions = tempDir("relayd-sessions-");
const transport = tempDir("relayd-transport-");
const ctx = { machine, home, sessions };

let daemon;
let daemonErr = "";
let s1;
let s2;
let remote1;
let remote2;

function inboxFiles(agent) {
  const dir = path.join(transport, agent, "inbox");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
}

function dropInbound(agent, payload) {
  const dir = path.join(transport, agent, "inbox");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${Date.now()}-${randomHex().slice(0, 8)}.json`), JSON.stringify(payload));
}

before(async () => {
  s1 = await fakeSession("session-one", sessions);
  s2 = await fakeSession("session-two", sessions);
  remote1 = randomAddress();
  remote2 = randomAddress();
  daemon = spawn(process.execPath, [RELAYD, "start", "--machine", machine, "--transport", transport], {
    env: env(home, sessions),
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  daemon.stderr.on("data", (d) => {
    daemonErr += d.toString();
  });
  await waitUntil(() => {
    try {
      return ctl(ctx, "status").ok;
    } catch {
      return false;
    }
  }, { timeout: 20000 });
});

after(async () => {
  try {
    ctl(ctx, "stop");
  } catch {}
  daemon?.kill();
  s1?.close();
  s2?.close();
  await sleep(300);
});

test("singleton: a second daemon for the same machine refuses to start", async () => {
  const second = spawn(process.execPath, [RELAYD, "start", "--machine", machine, "--transport", transport], {
    env: env(home, sessions),
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  second.stderr.on("data", (d) => (err += d.toString()));
  const code = await new Promise((resolve) => second.on("exit", resolve));
  assert.equal(code, 1);
  assert.match(err, /already running/);
});

test("grant + presence: a granted session is published and a remote presence becomes a mirror", async () => {
  const g = ctl(ctx, "grant", { session: "session-one", to: "peer-wsl" });
  assert.equal(g.ok, true);
  assert.ok(g.grants.some((x) => x.session === "session-one" && x.to === "peer-wsl"));

  const presenceDir = path.join(transport, machine, "presence");
  const presence = await waitUntil(() => {
    if (!fs.existsSync(presenceDir)) return undefined;
    for (const f of fs.readdirSync(presenceDir)) {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(presenceDir, f), "utf8"));
        if (p.session === "session-one") return p;
      } catch {}
    }
    return undefined;
  });
  assert.equal(presence.pipe, s1.pipe);
  assert.deepEqual(presence.to, ["peer-wsl"]);

  const remotePresence = path.join(transport, "peer-wsl", "presence");
  fs.mkdirSync(remotePresence, { recursive: true });
  fs.writeFileSync(
    path.join(remotePresence, "remote-1.json"),
    JSON.stringify({ machine: "peer-wsl", session: "remote-1", pipe: remote1, caps: ["visible", "send", "receive"], to: [machine] }),
  );
  await waitUntil(() => mirrorRecord(sessions, remote1));
  assert.equal(await canConnect(remote1), true);
  // regression: the key file hashes the pipe path lowercased (CC does the same)
  const mirrorRec = mirrorRecord(sessions, remote1);
  const expectedKey = crypto.createHash("sha256").update(remote1.toLowerCase()).digest("hex");
  assert.ok(fs.existsSync(path.join(sessions, `${mirrorRec.pid}.${expectedKey}.key`)), "key file must hash the lowercased pipe path");
  // regression: our own mirror records must never appear as local sessions
  assert.equal(ctl(ctx, "status").sessions.includes(mirrorRec.name), false, "mirror records are not local sessions");
});

test("presence files are not rewritten when nothing changed", async () => {
  // regression: a presence file that changes every second wedges Syncthing sync
  const presenceDir = path.join(transport, machine, "presence");
  const file = fs
    .readdirSync(presenceDir)
    .map((f) => path.join(presenceDir, f))
    .find((f) => {
      try {
        return JSON.parse(fs.readFileSync(f, "utf8")).session === "session-one";
      } catch {
        return false;
      }
    });
  const before = fs.statSync(file).mtimeMs;
  await sleep(2500);
  assert.equal(fs.statSync(file).mtimeMs, before, "unchanged presence must not be rewritten");
});

test("naming: the same session name on two machines gets distinct mirror names", async () => {
  ctl(ctx, "grant", { session: "session-one", to: "peer-two" });
  const pipe2 = randomAddress();
  fs.mkdirSync(path.join(transport, "peer-two", "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(transport, "peer-two", "presence", "remote-1.json"),
    JSON.stringify({ machine: "peer-two", session: "remote-1", pipe: pipe2, caps: [], to: [machine], status: "idle" }),
  );
  await waitUntil(() => mirrorRecord(sessions, pipe2), { timeout: 20000 });
  assert.equal(mirrorRecord(sessions, remote1).name, "peer-wsl-remote-1");
  assert.equal(mirrorRecord(sessions, pipe2).name, "peer-two-remote-1");
});

test("rename: grants follow the session and the remote mirror name follows presence", async () => {
  // rename the local fake session in the registry
  const own = fs
    .readdirSync(sessions)
    .filter((f) => /^\d+\.json$/.test(f))
    .map((f) => ({ f, rec: JSON.parse(fs.readFileSync(path.join(sessions, f), "utf8")) }))
    .find((x) => x.rec.name === "session-one");
  const weird = "session-one:renamed?";
  fs.writeFileSync(path.join(sessions, own.f), JSON.stringify({ ...own.rec, name: weird }));
  await waitUntil(() => {
    const presenceDir = path.join(transport, machine, "presence");
    return fs.readdirSync(presenceDir).some((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(presenceDir, f), "utf8")).session === weird;
      } catch {
        return false;
      }
    });
  }, { timeout: 20000 });
  assert.equal(fs.existsSync(path.join(transport, machine, "presence", "session-one.json")), false, "old presence must be gone");

  // rename the remote session: the local mirror record follows
  const presenceFile = path.join(transport, "peer-wsl", "presence", "remote-1.json");
  const presence = JSON.parse(fs.readFileSync(presenceFile, "utf8"));
  fs.writeFileSync(presenceFile, JSON.stringify({ ...presence, session: "remote-1-renamed" }));
  await waitUntil(() => mirrorRecord(sessions, remote1)?.name === "peer-wsl-remote-1-renamed", { timeout: 20000 });
  assert.equal(mirrorRecord(sessions, remote1).messagingSocketPath, remote1, "the address must not change on rename");
});

test("delivery: inbound frames reach the right session and replies get a mirror", async () => {
  const frame = {
    msgV: 1,
    msg_id: "inbound-1",
    type: "user",
    message: { role: "user", content: `<cross-session-message from="uds:${remote2}" from-name="remote-2">\nhi one\n</cross-session-message>` },
    priority: "next",
    from: `uds:${remote2}`,
  };
  dropInbound(machine, { fromMachine: "peer-wsl", targetPipe: s1.pipe, peerMachine: "peer-wsl", peerSession: "remote-2", frame });
  await waitUntil(() => s1.frames.some((f) => f.msg_id === "inbound-1"));
  assert.equal(await waitUntil(() => canConnect(remote2)), true);
  const token = mirrorToken(sessions, remote2);
  assert.ok(token);

  const reply = { msgV: 1, msg_id: "reply-1", type: "user", message: { role: "user", content: "pong" }, from: `uds:${s1.pipe}` };
  await speak(remote2, token, reply);
  await waitUntil(() => inboxFiles("peer-wsl").some((p) => p.frame?.msg_id === "reply-1"));
});

test("routing: a second session gets only its own message", async () => {
  ctl(ctx, "grant", { session: "session-two", to: "peer-wsl" });
  const frame = { msgV: 1, msg_id: "inbound-2", type: "user", message: { role: "user", content: "hi two" }, from: `uds:${remote2}` };
  dropInbound(machine, { fromMachine: "peer-wsl", targetPipe: s2.pipe, peerMachine: "peer-wsl", peerSession: "remote-2", frame });
  await waitUntil(() => s2.frames.some((f) => f.msg_id === "inbound-2"));
  assert.equal(s1.frames.some((f) => f.msg_id === "inbound-2"), false);
});

test("expose --to all grants every known machine except this one", async () => {
  const res = ctl(ctx, "expose", { session: "session-two", to: "all" });
  assert.equal(res.ok, true);
  assert.ok(res.grants.some((g) => g.session === "session-two" && g.to === "peer-wsl"));
  assert.ok(!res.grants.some((g) => g.to === machine), "must never grant this machine itself");
});

test("transparency: arbitrary structured frames pass through unchanged", async () => {
  const token = await waitUntil(() => mirrorToken(sessions, remote1));
  const structured = {
    msgV: 1,
    msg_id: "structured-1",
    type: "control_response",
    response: { subtype: "success", request_id: "req-1", nested: { list: [1, 2.5, true, null], text: "кириллица и <xml>" } },
    from: `uds:${remote1}`,
  };
  await speak(remote1, token, structured);
  const got = await waitUntil(() => inboxFiles("peer-wsl").find((p) => p.frame?.msg_id === "structured-1"));
  assert.deepEqual(got.frame, structured);
});

test("translation: an address from another OS is mirrored locally and rewritten", async () => {
  // A unix socket path on Windows (or a Windows pipe on Linux) is not a valid
  // local address; the daemon must mirror it under a local address.
  const foreign = process.platform === "win32" ? "/root/fake-session.sock" : `\\\\.\\pipe\\LOCAL\\cc-msg-${"ab".repeat(16)}`;
  const frame = {
    msgV: 1,
    msg_id: "x-os-1",
    type: "user",
    message: { role: "user", content: `<cross-session-message from="uds:${foreign}" from-name="remote-other-os">\nhi\n</cross-session-message>` },
    from: `uds:${foreign}`,
  };
  dropInbound(machine, { fromMachine: "peer-wsl", targetPipe: s1.pipe, peerMachine: "peer-wsl", peerSession: "remote-other-os", frame });
  const got = await waitUntil(() => s1.frames.find((f) => f.msg_id === "x-os-1"), { timeout: 20000 });
  assert.notEqual(got.from, `uds:${foreign}`, "address must be rewritten");
  assert.ok(got.message.content.includes(`from="uds:${got.from.slice(4)}"`), got.message.content);
  assert.ok(got.message.content.includes('from-name="peer-wsl-remote-other-os"'), got.message.content);
  const mirrorAddr = got.from.slice(4);
  await speak(mirrorAddr, mirrorToken(sessions, mirrorAddr), {
    msgV: 1,
    msg_id: "x-os-reply",
    type: "user",
    message: { role: "user", content: "pong" },
    from: `uds:${s1.pipe}`,
  });
  const sent = await waitUntil(() => inboxFiles("peer-wsl").find((p) => p.frame?.msg_id === "x-os-reply"));
  assert.equal(sent.targetPipe, foreign, "reply must be routed back to the original address");
});

test("peer features are mirrored from presence", async () => {
  const addr = randomAddress();
  fs.mkdirSync(path.join(transport, "peer-wsl", "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(transport, "peer-wsl", "presence", "feat.json"),
    JSON.stringify({ machine: "peer-wsl", session: "feat", pipe: addr, caps: [], to: [machine], status: "idle", features: ["notify_idle", "artifact_yield"] }),
  );
  await waitUntil(() => {
    const rec = mirrorRecord(sessions, addr);
    return rec && JSON.stringify(rec.peerFeatures) === JSON.stringify(["notify_idle", "artifact_yield"]);
  }, { timeout: 20000 });
});

test("lifecycle: a vanished remote presence removes its mirror and record", async () => {
  const addr = randomAddress();
  const presenceFile = path.join(transport, "peer-wsl", "presence", "remote-3.json");
  fs.writeFileSync(
    presenceFile,
    JSON.stringify({ machine: "peer-wsl", session: "remote-3", pipe: addr, caps: [], to: [machine], status: "idle" }),
  );
  await waitUntil(() => mirrorRecord(sessions, addr), { timeout: 20000 });
  assert.equal(await canConnect(addr), true);
  fs.rmSync(presenceFile, { force: true });
  await waitUntil(() => mirrorRecord(sessions, addr) === undefined, { timeout: 20000 });
  assert.equal(await canConnect(addr), false);
});

test("idempotency: a duplicated transport file is delivered once", async () => {
  const frame = { msgV: 1, msg_id: "dup-1", type: "user", message: { role: "user", content: "dup" }, from: `uds:${remote2}` };
  const payload = { fromMachine: "peer-wsl", targetPipe: s1.pipe, peerMachine: "peer-wsl", peerSession: "remote-2", frame };
  dropInbound(machine, payload);
  dropInbound(machine, payload);
  await waitUntil(() => s1.frames.some((f) => f.msg_id === "dup-1"), { timeout: 20000 });
  await sleep(800);
  assert.equal(s1.frames.filter((f) => f.msg_id === "dup-1").length, 1);
});

test("transparency: structured message content (blocks) passes through unchanged", async () => {
  const token = await waitUntil(() => mirrorToken(sessions, remote1));
  const structured = {
    msgV: 1,
    msg_id: "structured-blocks",
    type: "shutdown_response",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "ok" },
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } },
      ],
    },
    from: `uds:${remote1}`,
  };
  await speak(remote1, token, structured);
  const got = await waitUntil(() => inboxFiles("peer-wsl").find((p) => p.frame?.msg_id === "structured-blocks"));
  assert.deepEqual(got.frame, structured);
});

test("visibility is one-sided: a remote presence is mirrored without any local grant", async () => {
  const addr = randomAddress();
  fs.mkdirSync(path.join(transport, "peer-third", "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(transport, "peer-third", "presence", "r.json"),
    JSON.stringify({ machine: "peer-third", session: "s", pipe: addr, to: [machine], status: "idle" }),
  );
  await waitUntil(() => mirrorRecord(sessions, addr), { timeout: 20000 });
  assert.equal(await canConnect(addr), true);
});

test("reply mirrors are attributed to the sending machine, not the mirror addressed", async () => {
  // regression: a reply mirror labelled with the receiving machine loops the
  // answer back to ourselves instead of reaching the peer.
  const addr = randomAddress();
  const frame = {
    msgV: 1,
    msg_id: "attr-1",
    type: "user",
    message: { role: "user", content: `<cross-session-message from="uds:${addr}" from-name="sender-name">\nhi\n</cross-session-message>` },
    from: `uds:${addr}`,
  };
  dropInbound(machine, { fromMachine: "peer-wsl", targetPipe: s1.pipe, peerMachine: machine, peerSession: "local-mirror", frame });
  await waitUntil(() => s1.frames.some((f) => f.msg_id === "attr-1"), { timeout: 20000 });
  const mirror = await waitUntil(() => mirrorRecord(sessions, addr), { timeout: 20000 });
  assert.equal(mirror.name, "peer-wsl-sender-name");
  await speak(addr, mirrorToken(sessions, addr), { msgV: 1, msg_id: "attr-reply", type: "user", message: { role: "user", content: "pong" }, from: `uds:${s1.pipe}` });
  await waitUntil(() => inboxFiles("peer-wsl").find((p) => p.frame?.msg_id === "attr-reply"));
  assert.equal(inboxFiles(machine).some((p) => p.frame?.msg_id === "attr-reply"), false, "must not loop back to ourselves");
});

test("large frames pass through intact", async () => {
  const token = await waitUntil(() => mirrorToken(sessions, remote1));
  const big = "x".repeat(200 * 1024);
  const frame = { msgV: 1, msg_id: "big-1", type: "user", message: { role: "user", content: big }, from: `uds:${remote1}` };
  await speak(remote1, token, frame);
  const got = await waitUntil(() => inboxFiles("peer-wsl").find((p) => p.frame?.msg_id === "big-1"), { timeout: 20000 });
  assert.equal(got.frame.message.content.length, big.length);
});

test("streaming: frames are forwarded as they arrive, not at connection close", async () => {
  const token = await waitUntil(() => mirrorToken(sessions, remote1));
  const sock = net.connect(remote1);
  await new Promise((r, j) => {
    sock.on("connect", r);
    sock.on("error", j);
  });
  sock.write(JSON.stringify({ type: "auth", token }) + "\n");
  sock.write(JSON.stringify({ msgV: 1, msg_id: "stream-1", type: "user", message: { role: "user", content: "one" }, from: `uds:${remote1}` }) + "\n");
  // the socket stays open: frame 1 must already be in the transport
  await waitUntil(() => inboxFiles("peer-wsl").find((p) => p.frame?.msg_id === "stream-1"), { timeout: 20000 });
  sock.write(JSON.stringify({ msgV: 1, msg_id: "stream-2", type: "user", message: { role: "user", content: "two" }, from: `uds:${remote1}` }) + "\n");
  await waitUntil(() => inboxFiles("peer-wsl").find((p) => p.frame?.msg_id === "stream-2"), { timeout: 20000 });
  sock.destroy();
});

test("streaming: a frame split across writes arrives once and intact", async () => {
  const token = await waitUntil(() => mirrorToken(sessions, remote1));
  const payload = JSON.stringify({ msgV: 1, msg_id: "split-1", type: "user", message: { role: "user", content: "x".repeat(5000) }, from: `uds:${remote1}` });
  const sock = net.connect(remote1);
  await new Promise((r, j) => {
    sock.on("connect", r);
    sock.on("error", j);
  });
  sock.write(JSON.stringify({ type: "auth", token }) + "\n");
  sock.write(payload.slice(0, 100));
  await sleep(300);
  sock.write(payload.slice(100) + "\n");
  const got = await waitUntil(() => inboxFiles("peer-wsl").find((p) => p.frame?.msg_id === "split-1"), { timeout: 20000 });
  assert.equal(got.frame.message.content.length, 5000);
  sock.destroy();
});

test("forget: clears grants and mirrors, and blocks the machine until exposed again", async () => {
  ctl(ctx, "forget", { to: "peer-wsl" });
  await waitUntil(() => mirrorRecord(sessions, remote1) === undefined, { timeout: 20000 });
  assert.equal(await canConnect(remote1), false);
  await sleep(1500);
  assert.equal(mirrorRecord(sessions, remote1), undefined, "a forgotten machine must not be re-mirrored");
  ctl(ctx, "expose", { session: "session-two", to: "peer-wsl" });
  await waitUntil(() => mirrorRecord(sessions, remote1), { timeout: 20000 });
});

test("unexpose auto-fills the session from CLAUDE_CODE_SESSION_ID", async () => {
  ctl(ctx, "expose", { session: "session-two", to: "peer-wsl" });
  const rec = fs
    .readdirSync(sessions)
    .filter((f) => /^\d+\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(path.join(sessions, f), "utf8")))
    .find((r) => r.name === "session-two");
  execFileSync(process.execPath, [RELAYD, "unexpose", "--machine", machine, "--to", "all"], {
    env: { ...env(home, sessions), CLAUDE_CODE_SESSION_ID: rec.sessionId },
    encoding: "utf8",
  });
  assert.ok(!ctl(ctx, "status").grants.some((g) => g.sessionId === rec.sessionId), "grant should be gone");
});

test("prune removes grants of sessions that no longer exist", async () => {
  ctl(ctx, "expose", { session: "session-two", to: "peer-wsl" });
  s2.close();
  await sleep(1500);
  const res = ctl(ctx, "prune");
  assert.ok(res.removed >= 1, `removed=${res.removed}`);
  assert.ok(!res.grants.some((g) => g.session === "session-two"));
});

test("concurrency: presence and inbound for the same address in one tick", async () => {
  // regression: two concurrent listen() calls on one mirror crashed the daemon
  const addr = randomAddress();
  fs.mkdirSync(path.join(transport, "peer-wsl", "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(transport, "peer-wsl", "presence", "race.json"),
    JSON.stringify({ machine: "peer-wsl", session: "race", pipe: addr, to: [machine], status: "idle" }),
  );
  dropInbound(machine, {
    fromMachine: "peer-wsl",
    targetPipe: s1.pipe,
    peerMachine: "peer-wsl",
    peerSession: "race",
    frame: { msgV: 1, msg_id: "race-1", type: "user", message: { role: "user", content: "x" }, from: `uds:${addr}` },
  });
  await waitUntil(() => s1.frames.some((f) => f.msg_id === "race-1"), { timeout: 20000 });
  assert.equal(ctl(ctx, "status").ok, true, "daemon must survive concurrent mirror creation");
});

test("singleton: a stale lock from a dead daemon is taken over", async () => {
  const staleMachine = `${machine}-stale`;
  fs.writeFileSync(path.join(home, `relayd-${staleMachine}.lock`), "999999");
  const child = spawn(process.execPath, [RELAYD, "start", "--machine", staleMachine, "--transport", transport], {
    env: env(home, sessions),
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (d) => (err += d.toString()));
  const ctxStale = { machine: staleMachine, home, sessions };
  await waitUntil(() => {
    try {
      return ctl(ctxStale, "status").ok;
    } catch {
      return false;
    }
  }, { timeout: 20000 });
  ctl(ctxStale, "stop");
  await new Promise((r) => child.on("exit", r));
  assert.doesNotMatch(err, /already running/);
});

test("stop: the daemon exits, removes its lock and all mirror records", async () => {
  const exited = new Promise((resolve) => daemon.on("exit", resolve));
  ctl(ctx, "stop");
  await exited;
  assert.equal(fs.existsSync(path.join(home, `relayd-${machine}.lock`)), false);
  for (const f of fs.readdirSync(sessions)) {
    if (!/^\d+\.json$/.test(f)) continue;
    const rec = JSON.parse(fs.readFileSync(path.join(sessions, f), "utf8"));
    assert.ok(!rec.messagingSocketPath?.includes("11111111"), `leftover mirror record ${f}`);
    assert.ok(
      ["session-one", "session-one:renamed?", "session-two"].includes(rec.name),
      `unexpected record ${f} ${rec.name}`,
    );
  }
});
