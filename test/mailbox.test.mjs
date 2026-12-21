// Tests for the mailbox: signing, TOFU pinning, tamper detection, acks and the
// MCP stdio surface.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { MAILBOX, tempDir, waitUntil } from "./helpers.mjs";

const bus = tempDir("mb-bus-");
const keys = tempDir("mb-keys-");
const keys2 = tempDir("mb-keys-other-");
const base = ["--bus", bus, "--keyring", keys];

function mb(args) {
  return execFileSync(process.execPath, [MAILBOX, ...args], { encoding: "utf8" });
}

function inboxFiles() {
  const dir = path.join(bus, "agents", "bob", "inbox");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
}

test("send and verify: first read pins the key, the second verifies", () => {
  assert.match(mb(["send", ...base, "--from", "alice", "--to", "bob", "--text", "hello bob"]), /sent/);
  assert.match(mb(["inbox", ...base, "--as", "bob"]), /new-key/);
  assert.match(mb(["inbox", ...base, "--as", "bob"]), /ok/);
});

test("tampering is detected", () => {
  const file = path.join(bus, "agents", "bob", "inbox", inboxFiles()[0]);
  const msg = JSON.parse(fs.readFileSync(file, "utf8"));
  msg.text = "tampered";
  fs.writeFileSync(file, JSON.stringify(msg));
  assert.match(mb(["inbox", ...base, "--as", "bob"]), /BAD-SIG/);
});

test("a different key claiming the same agent name is flagged", () => {
  mb(["send", "--bus", bus, "--keyring", keys2, "--from", "alice", "--to", "bob", "--text", "impostor"]);
  const lines = mb(["inbox", ...base, "--as", "bob"]).split("\n");
  assert.ok(lines.some((l) => l.startsWith("KEY-MISMATCH")), lines.join("\n"));
});

test("unsigned messages are marked UNSIGNED, never trusted", () => {
  const dir = path.join(bus, "agents", "bob", "inbox");
  fs.writeFileSync(
    path.join(dir, "20261220T000000Z-unsigned.json"),
    JSON.stringify({ v: 1, id: "unsigned", from: "carol", to: "bob", ts: new Date().toISOString(), text: "no signature", sig: null }),
  );
  const lines = mb(["inbox", ...base, "--as", "bob"]).split("\n");
  assert.ok(lines.some((l) => l.startsWith("UNSIGNED")), lines.join("\n"));
});

test("ack moves a message to the archive", () => {
  const before = inboxFiles().length;
  const first = inboxFiles()[0];
  const id = JSON.parse(fs.readFileSync(path.join(bus, "agents", "bob", "inbox", first), "utf8")).id;
  mb(["ack", ...base, "--as", "bob", "--id", id]);
  assert.equal(inboxFiles().length, before - 1);
  assert.ok(fs.existsSync(path.join(bus, "agents", "bob", "archive", first)));
});

test("a duplicated message file is shown once", () => {
  const dir = path.join(bus, "agents", "bob", "inbox");
  const first = inboxFiles()[0];
  const msg = JSON.parse(fs.readFileSync(path.join(dir, first), "utf8"));
  fs.writeFileSync(path.join(dir, "duplicate-copy.json"), JSON.stringify(msg));
  const lines = mb(["inbox", ...base, "--as", "bob"]).split("\n").filter((l) => l.includes(msg.id.slice(0, 8)));
  assert.equal(lines.length, 1);
});

test("structured payloads round-trip and are signed", () => {
  mb(["send", ...base, "--from", "alice", "--to", "bob", "--payload", '{"plan":"approve","steps":[1,2]}']);
  const out = mb(["inbox", ...base, "--as", "bob"]);
  const line = out.split("\n").find((l) => l.includes("[payload]"));
  assert.ok(line, out);
  const id = /id=([0-9a-f]{8})/.exec(line)[1];
  const read = JSON.parse(mb(["read", ...base, "--as", "bob", "--id", id]));
  assert.deepEqual(read.payload, { plan: "approve", steps: [1, 2] });
  assert.equal(read.status, "OK");
});

test("tampering with a structured payload is detected", () => {
  const dir = path.join(bus, "agents", "bob", "inbox");
  const file = fs
    .readdirSync(dir)
    .map((f) => path.join(dir, f))
    .find((f) => {
      try {
        return JSON.parse(fs.readFileSync(f, "utf8")).payload;
      } catch {
        return false;
      }
    });
  const msg = JSON.parse(fs.readFileSync(file, "utf8"));
  msg.payload.plan = "reject";
  fs.writeFileSync(file, JSON.stringify(msg));
  const out = mb(["inbox", ...base, "--as", "bob"]);
  assert.ok(out.split("\n").some((l) => l.startsWith("BAD-SIG")), out);
});

test("attachments are stored as blobs and fetched with verification", () => {
  const src = path.join(tempDir("attach-"), "hello.txt");
  fs.writeFileSync(src, "attachment body");
  mb(["send", ...base, "--from", "alice", "--to", "bob", "--text", "see attached", "--attach", src]);
  const sha = crypto.createHash("sha256").update("attachment body").digest("hex");
  assert.ok(fs.existsSync(path.join(bus, "blobs", sha)), "blob stored");
  const line = mb(["inbox", ...base, "--as", "bob"]).split("\n").find((l) => l.includes("see attached"));
  const id = /id=([0-9a-f]{8})/.exec(line)[1];
  const fetched = mb(["fetch", ...base, "--as", "bob", "--id", id, "--out", path.join(tempDir("fetched-"), "x")]).trim();
  assert.equal(fs.readFileSync(fetched, "utf8"), "attachment body");
  // a corrupted blob must be refused
  fs.writeFileSync(path.join(bus, "blobs", sha), "corrupted");
  assert.throws(() => mb(["fetch", ...base, "--as", "bob", "--id", id]));
});

test("large attachments stream through the blob store", () => {
  const src = path.join(tempDir("big-"), "big.bin");
  const data = crypto.randomBytes(2 * 1024 * 1024);
  fs.writeFileSync(src, data);
  mb(["send", ...base, "--from", "alice", "--to", "bob", "--text", "big file", "--attach", src]);
  const sha = crypto.createHash("sha256").update(data).digest("hex");
  assert.ok(fs.existsSync(path.join(bus, "blobs", sha)));
  const line = mb(["inbox", ...base, "--as", "bob"]).split("\n").find((l) => l.includes("big file"));
  const id = /id=([0-9a-f]{8})/.exec(line)[1];
  const fetched = mb(["fetch", ...base, "--as", "bob", "--id", id, "--out", path.join(tempDir("big-fetch-"), "o")]).trim();
  assert.equal(fs.statSync(fetched).size, data.length);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(fetched)).digest("hex"), sha);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("wait --follow streams new messages as they arrive", async () => {
  const child = spawn(process.execPath, [MAILBOX, "wait", "--as", "bob", "--follow", ...base], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d.toString()));
  await sleep(1000);
  mb(["send", ...base, "--from", "alice", "--to", "bob", "--text", "streamed message"]);
  await waitUntil(() => out.includes("streamed message"), { timeout: 10000 });
  child.kill();
  await new Promise((r) => child.on("exit", r));
});

test("the mailbox never writes into the relay's transport tree", () => {
  assert.equal(fs.existsSync(path.join(bus, "transport")), false);
});

test("MCP channel: new mail is pushed as notifications/claude/channel", async () => {
  const child = spawn(process.execPath, [MAILBOX, "mcp", "--as", "bob", ...base], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  child.stdout.on("data", (d) => lines.push(...d.toString().split("\n").filter(Boolean)));
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n",
  );
  await waitUntil(() => lines.length >= 1);
  const init = JSON.parse(lines[0]);
  assert.ok(init.result.capabilities.experimental["claude/channel"], "channel capability declared");
  mb(["send", ...base, "--from", "alice", "--to", "bob", "--text", "wake up"]);
  await waitUntil(() => lines.some((l) => l.includes("notifications/claude/channel") && l.includes("wake up")), { timeout: 15000 });
  child.stdin.end();
  child.kill();
});

test("MCP stdio: initialize and tools/list answer correctly", async () => {
  const child = spawn(process.execPath, [MAILBOX, "mcp", "--as", "bob", ...base], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  child.stdout.on("data", (d) => lines.push(...d.toString().split("\n").filter(Boolean)));
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) + "\n",
  );
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  await waitUntil(() => lines.length >= 2);
  child.stdin.end();
  const init = JSON.parse(lines[0]);
  assert.equal(init.id, 1);
  assert.equal(init.result.serverInfo.name, "cc-mailbox");
  const tools = JSON.parse(lines[1]);
  const names = tools.result.tools.map((t) => t.name);
  for (const expected of ["send", "inbox", "read", "ack", "wait", "peers"]) assert.ok(names.includes(expected), names.join(","));
});
