// Shared helpers for the relayd/mailbox test suites.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const IS_WINDOWS = process.platform === "win32";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RELAYD = path.join(ROOT, "bin", "relayd.mjs");
export const MAILBOX = path.join(ROOT, "bin", "mailbox.mjs");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function waitUntil(fn, { timeout = 10000, interval = 100 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(interval);
  }
  throw new Error(`condition not met within ${timeout}ms (last: ${JSON.stringify(last)})`);
}

export function pipeOf(hex) {
  return `\\\\.\\pipe\\LOCAL\\cc-msg-${hex}`;
}

// A peer address: a Windows named pipe or a Unix socket path.
export function randomAddress(dir) {
  const hex = randomHex();
  return IS_WINDOWS ? pipeOf(hex) : path.join(dir ?? os.tmpdir(), `cc-msg-${hex}.sock`);
}

export function randomHex() {
  return crypto.randomBytes(16).toString("hex");
}

export function spawnKeeper() {
  if (IS_WINDOWS) return spawn("cmd.exe", ["/c", "ping", "-n", "1000000", "127.0.0.1"], { windowsHide: true, stdio: "ignore" });
  return spawn("sleep", ["1000000"], { stdio: "ignore" });
}

function sha(pipe) {
  return crypto.createHash("sha256").update(pipe.toLowerCase()).digest("hex");
}

// A fake Claude Code peer: a live keeper pid, a registry record, a key file and
// a pipe that speaks the peer protocol (auth frame, then NDJSON message frames).
export async function fakeSession(name, sessionsDir) {
  const pipe = randomAddress(sessionsDir);
  const token = crypto.randomBytes(16).toString("hex");
  const frames = [];
  const server = net.createServer((sock) => {
    let authed = false;
    readline.createInterface({ input: sock }).on("line", (line) => {
      let f;
      try {
        f = JSON.parse(line);
      } catch {
        return;
      }
      if (!authed) {
        if (f.type === "auth" && f.token === token) authed = true;
        else sock.destroy();
        return;
      }
      frames.push(f);
    });
    sock.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(pipe, resolve));
  const keeper = spawnKeeper();
  const record = {
    pid: keeper.pid,
    sessionId: crypto.randomUUID(),
    cwd: process.cwd(),
    startedAt: Date.now(),
    version: "2.1.353",
    peerProtocol: 1,
    peerFeatures: [],
    kind: "interactive",
    entrypoint: "cli",
    pidDomain: "win32:test",
    messagingSocketPath: pipe,
    name,
    nameSource: "user",
    nameSince: Date.now(),
    status: "idle",
    updatedAt: Date.now(),
    statusUpdatedAt: Date.now(),
  };
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, `${keeper.pid}.json`), JSON.stringify(record));
  fs.writeFileSync(path.join(sessionsDir, `${keeper.pid}.${sha(pipe)}.key`), JSON.stringify({ peerToken: token }));
  return {
    name,
    pipe,
    token,
    frames,
    keeper,
    close() {
      server.close();
      keeper.kill();
    },
  };
}

// Token of the mirror record the daemon created for an address.
export function mirrorToken(sessionsDir, addr) {
  for (const f of fs.readdirSync(sessionsDir)) {
    if (!/^\d+\.json$/.test(f)) continue;
    const rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), "utf8"));
    if (rec.messagingSocketPath !== addr) continue;
    const keyFile = fs.readdirSync(sessionsDir).find((x) => x.startsWith(`${rec.pid}.`) && x.endsWith(".key"));
    if (keyFile) return JSON.parse(fs.readFileSync(path.join(sessionsDir, keyFile), "utf8")).peerToken;
  }
  return undefined;
}

export function mirrorRecord(sessionsDir, addr) {
  for (const f of fs.readdirSync(sessionsDir)) {
    if (!/^\d+\.json$/.test(f)) continue;
    const rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), "utf8"));
    if (rec.messagingSocketPath === addr) return rec;
  }
  return undefined;
}

// Send one frame into a pipe after authenticating.
export async function speak(addr, token, frame) {
  await new Promise((resolve, reject) => {
    const sock = net.connect(addr);
    sock.on("error", reject);
    sock.on("connect", () => {
      sock.write(JSON.stringify({ type: "auth", token }) + "\n");
      sock.write(JSON.stringify(frame) + "\n");
      sock.end();
      resolve();
    });
  });
}

export function canConnect(addr) {
  return new Promise((resolve) => {
    const sock = net.connect(addr);
    sock.on("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.on("error", () => resolve(false));
  });
}

export function env(home, sessions) {
  return { ...process.env, RELAYD_HOME: home, RELAYD_SESSIONS: sessions };
}

export function ctl(ctx, op, extra = {}) {
  const cli = op === "start" ? "status" : op;
  const args = [RELAYD, cli, "--machine", ctx.machine];
  if (extra.session) args.push("--session", extra.session);
  if (extra.to) args.push("--to", extra.to);
  const out = execFileSync(process.execPath, args, { env: env(ctx.home, ctx.sessions), encoding: "utf8" });
  return JSON.parse(out);
}
