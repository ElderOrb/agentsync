#!/usr/bin/env node
// cc-mailbox - a small agent mailbox that rides on a Syncthing-synced folder.
//
// Layout of the bus folder (synced between machines):
//   agents/<agent>/inbox/      immutable message files
//   agents/<agent>/archive/    messages after ack
//   agents/<agent>/pubkey.json pinned public key of that agent
//
// Private keys live OUTSIDE the bus (%USERPROFILE%\.claude-control\keys\<agent>.json),
// so they never sync to another machine.
//
// Modes:
//   node mailbox.mjs send --from A --to B --text "hi"
//   node mailbox.mjs inbox --as B
//   node mailbox.mjs read --as B --id <id>
//   node mailbox.mjs ack --as B --id <id>
//   node mailbox.mjs peers
//   node mailbox.mjs wait --as B --timeout 60
//   node mailbox.mjs mcp --as B          (MCP server over stdio)
//
// Global flag: --bus <path> (default: $CLAUDE_CONTROL_BUS or ./bus)

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const VERSION = "0.1.0";

// ---------- paths ----------

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) opts[key] = true;
      else {
        // repeated flags accumulate (e.g. --attach a --attach b)
        opts[key] = opts[key] === undefined ? next : [].concat(opts[key], next);
        i++;
      }
    } else opts._.push(a);
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

// Debug: dump the environment Claude Code hands to MCP servers.
if (process.env.CC_MAILBOX_DEBUG) {
  const relevant = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => /CLAUDE|SESSION|MCP/i.test(k)),
  );
  fs.writeFileSync(
    path.join(os.tmpdir(), `cc-mailbox-debug-${process.pid}.json`),
    JSON.stringify({ ppid: process.ppid, argv: process.argv, env: relevant }, null, 2),
  );
}
const command = opts._[0];
const bus = path.resolve(opts.bus ?? process.env.CLAUDE_CONTROL_BUS ?? "./bus");
const keyring = path.resolve(
  opts.keyring ?? process.env.CLAUDE_CONTROL_KEYRING ?? path.join(os.homedir(), ".claude-control", "keys"),
);

// Identity, in order of preference:
//   1. --as / CC_MAILBOX_AGENT (explicit override)
//   2. the name of the running Claude Code session (CLAUDE_CODE_SESSION_ID
//      matched against ~/.claude/sessions/<pid>.json)
//   3. a short form of the session id, or "agent" outside Claude Code
function resolveAgent() {
  if (opts.as) return opts.as;
  if (process.env.CC_MAILBOX_AGENT) return process.env.CC_MAILBOX_AGENT;
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (!sid) return "agent";
  const sessions = path.join(os.homedir(), ".claude", "sessions");
  try {
    for (const file of fs.readdirSync(sessions)) {
      if (!/^\d+\.json$/.test(file)) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(sessions, file), "utf8"));
        if (rec.sessionId === sid && rec.name) return rec.name;
      } catch {
        // a half-written or stale record: ignore it
      }
    }
  } catch {
    // no registry (not Claude Code): fall through
  }
  return `claude-${sid.slice(0, 8)}`;
}

function agentDir(name) {
  return path.join(bus, "agents", name);
}
function inboxDir(name) {
  return path.join(agentDir(name), "inbox");
}
function archiveDir(name) {
  return path.join(agentDir(name), "archive");
}

function ensureAgent(name) {
  for (const d of [inboxDir(name), archiveDir(name)]) fs.mkdirSync(d, { recursive: true });
}

// ---------- keys ----------

function loadOrCreateKey(agent) {
  const file = path.join(keyring, `${agent}.json`);
  if (fs.existsSync(file)) {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return { privateKey: createPrivateKey(j.privateKey), publicKey: createPublicKey(j.publicKey) };
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  fs.mkdirSync(keyring, { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        agent,
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
        publicKey: publicKey.export({ type: "spki", format: "pem" }),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  return { privateKey, publicKey };
}

function fingerprint(publicKeyPem) {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

// ---------- messages ----------

function canonical(m) {
  return JSON.stringify({ v: m.v, id: m.id, from: m.from, to: m.to, ts: m.ts, text: m.text, payload: m.payload, attachments: m.attachments });
}

// ---------- blobs (attachments) ----------

const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;

function blobDir() {
  const d = path.join(bus, "blobs");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function storeBlob(file) {
  // Streamed: hash while copying, so a large attachment is never fully in memory.
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let size = 0;
    const tmp = path.join(blobDir(), `.tmp-${randomUUID()}`);
    const rs = fs.createReadStream(file);
    const ws = fs.createWriteStream(tmp);
    rs.on("data", (chunk) => {
      hash.update(chunk);
      size += chunk.length;
      if (size > MAX_ATTACHMENT_BYTES) rs.destroy(new Error(`attachment ${file} is larger than ${MAX_ATTACHMENT_BYTES} bytes`));
    });
    rs.on("error", reject);
    ws.on("error", reject);
    ws.on("finish", () => {
      const sha = hash.digest("hex");
      const target = path.join(blobDir(), sha);
      if (fs.existsSync(target)) fs.rmSync(tmp, { force: true });
      else fs.renameSync(tmp, target); // content-addressed, immutable
      resolve({ name: path.basename(file), sha256: sha, size });
    });
    rs.pipe(ws);
  });
}

async function fetchAttachments(as, id, outDir) {
  const msg = readInbox(as).find((m) => (m.id ?? "").startsWith(id) || (m.file ?? "").includes(id));
  if (!msg) throw new Error(`no message ${id}`);
  if (!msg.attachments?.length) return [];
  const files = [];
  for (const a of msg.attachments) {
    const blob = path.join(blobDir(), a.sha256);
    if (!fs.existsSync(blob)) throw new Error(`blob missing for ${a.name} (${a.sha256})`);
    const dir = outDir ?? path.join(os.tmpdir(), "cc-mailbox", msg.id);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, path.basename(a.name));
    const tmp = `${target}.tmp`;
    // Streamed copy with hash verification before the file gets its final name.
    const hash = createHash("sha256");
    const ws = fs.createWriteStream(tmp);
    for await (const chunk of fs.createReadStream(blob)) {
      hash.update(chunk);
      if (!ws.write(chunk)) await new Promise((r) => ws.once("drain", r));
    }
    await new Promise((r) => ws.end(r));
    if (hash.digest("hex") !== a.sha256) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`hash mismatch for ${a.name}`);
    }
    fs.renameSync(tmp, target);
    files.push(target);
  }
  return files;
}

async function send({ from, to, text, payload, attachments }) {
  ensureAgent(from);
  ensureAgent(to);
  if (text === undefined && payload === undefined && !attachments?.length) {
    throw new Error("nothing to send: text, payload or attachments required");
  }
  const { privateKey, publicKey } = loadOrCreateKey(from);
  const msg = {
    v: 1,
    id: randomUUID(),
    from,
    to,
    ts: new Date().toISOString(),
  };
  if (text !== undefined) msg.text = text;
  if (payload !== undefined) msg.payload = payload;
  if (attachments?.length) msg.attachments = await Promise.all(attachments.map(storeBlob));
  msg.pubkey = publicKey.export({ type: "spki", format: "pem" }).toString();
  msg.sig = sign(null, Buffer.from(canonical(msg)), privateKey).toString("base64");

  const stamp = msg.ts.replace(/[-:]/g, "").replace(/\..*/, "Z");
  const file = path.join(inboxDir(to), `${stamp}-${msg.id}.json`);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(msg, null, 2));
  fs.renameSync(tmp, file); // atomic: readers never see a half-written message
  return { file, msg };
}

function pinnedKey(agent) {
  const file = path.join(agentDir(agent), "pubkey.json");
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, "utf8")).publicKey;
}

function pinKey(agent, publicKeyPem) {
  const file = path.join(agentDir(agent), "pubkey.json");
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify({ agent, publicKey: publicKeyPem, pinnedAt: new Date().toISOString() }, null, 2));
    return "pinned";
  }
  return "already";
}

function readInbox(as) {
  ensureAgent(as);
  const out = [];
  const seen = new Set();
  for (const name of fs.readdirSync(inboxDir(as)).sort()) {
    if (!name.endsWith(".json") || name.endsWith(".tmp")) continue;
    let msg;
    try {
      msg = JSON.parse(fs.readFileSync(path.join(inboxDir(as), name), "utf8"));
    } catch {
      out.push({ file: name, status: "BAD_JSON" });
      continue;
    }
    // Syncthing can duplicate files (conflict copies): show a message once.
    if (msg.id) {
      if (seen.has(msg.id)) continue;
      seen.add(msg.id);
    }
    let status = "UNSIGNED";
    if (msg.sig && msg.pubkey) {
      const pinned = pinnedKey(msg.from);
      if (pinned === undefined) {
        pinKey(msg.from, msg.pubkey);
        status = "NEW_KEY";
      } else if (pinned !== msg.pubkey) {
        status = "KEY_MISMATCH";
      } else {
        status = verify(
          null,
          Buffer.from(canonical(msg)),
          createPublicKey(msg.pubkey),
          Buffer.from(msg.sig, "base64"),
        )
          ? "OK"
          : "BAD_SIG";
      }
    }
    out.push({ file: name, ...msg, status });
  }
  return out;
}

function ack(as, id) {
  ensureAgent(as);
  for (const name of fs.readdirSync(inboxDir(as))) {
    if (!name.includes(id)) continue;
    fs.renameSync(path.join(inboxDir(as), name), path.join(archiveDir(as), name));
    return name;
  }
  throw new Error(`no message ${id} in ${as}'s inbox`);
}

// ---------- output ----------

function fmt(msg) {
  const mark = { OK: "ok", NEW_KEY: "new-key", KEY_MISMATCH: "KEY-MISMATCH", BAD_SIG: "BAD-SIG", UNSIGNED: "UNSIGNED" }[msg.status] ?? msg.status;
  const text = (msg.text ?? (msg.payload ? `[payload] ${JSON.stringify(msg.payload)}` : "")).replace(/\s+/g, " ").slice(0, 140);
  const att = msg.attachments?.length ? `  [${msg.attachments.length} file(s)]` : "";
  return `${mark.padEnd(12)} ${msg.ts ?? "?"}  from=${msg.from ?? "?"}  id=${(msg.id ?? msg.file).slice(0, 8)}  ${text}${att}`;
}

// ---------- MCP server ----------

const TOOLS = [
  {
    name: "send",
    description: "Send a message to another agent's mailbox: text, a structured payload, and/or file attachments.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string" },
        text: { type: "string" },
        payload: { type: "object", description: "arbitrary structured content" },
        attachments: { type: "array", items: { type: "string" }, description: "absolute paths of files to attach" },
      },
      required: ["to"],
    },
  },
  {
    name: "fetch",
    description: "Extract the attachments of a message (verifies sha256).",
    inputSchema: { type: "object", properties: { id: { type: "string" }, out: { type: "string" } }, required: ["id"] },
  },
  {
    name: "inbox",
    description: "List messages in your mailbox with signature status.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "read",
    description: "Read one message by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "ack",
    description: "Archive a message after handling it.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "wait",
    description: "Wait until a new message arrives in your mailbox.",
    inputSchema: { type: "object", properties: { timeoutS: { type: "number" } } },
  },
  {
    name: "peers",
    description: "List agents in the bus with pinned key fingerprints.",
    inputSchema: { type: "object", properties: {} },
  },
];

async function callTool(as, name, args) {
  switch (name) {
    case "send": {
      const { msg } = await send({ from: as, to: args.to, text: args.text, payload: args.payload, attachments: args.attachments });
      return `sent ${msg.id} to ${args.to}`;
    }
    case "fetch":
      return (await fetchAttachments(as, args.id, args.out)).join("\n") || "no attachments";
    case "inbox":
      return readInbox(as).map(fmt).join("\n") || "(empty)";
    case "read": {
      const m = readInbox(as).find((x) => (x.id ?? "").startsWith(args.id) || (x.file ?? "").includes(args.id));
      if (!m) return `no message ${args.id}`;
      const { file, ...rest } = m;
      return JSON.stringify(rest, null, 2);
    }
    case "ack":
      return `archived ${ack(as, args.id)}`;
    case "wait": {
      const deadline = Date.now() + (args.timeoutS ?? 60) * 1000;
      const before = new Set(readInbox(as).map((m) => m.file));
      while (Date.now() < deadline) {
        const fresh = readInbox(as).filter((m) => !before.has(m.file));
        if (fresh.length) return fresh.map(fmt).join("\n");
        await new Promise((r) => setTimeout(r, 500));
      }
      return "timeout: no new message";
    }
    case "peers": {
      const agents = fs.existsSync(path.join(bus, "agents")) ? fs.readdirSync(path.join(bus, "agents")).sort() : [];
      return agents
        .map((a) => {
          const k = pinnedKey(a);
          return `${a}${k ? `  fingerprint=${fingerprint(k)}` : "  (no pinned key)"}`;
        })
        .join("\n") || "(no agents)";
    }
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

function mcp() {
  ensureAgent(resolveAgent());
  const rl = readline.createInterface({ input: process.stdin });
  const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const fail = (id, code, message) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
  const notify = (params) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/claude/channel", params }) + "\n");

  // Wake-up: Claude Code accepts channel notifications from an MCP server that
  // declares the capability; they arrive as inbound messages and start a turn.
  const notified = new Set(readInbox(resolveAgent()).map((m) => m.file));
  const watcher = setInterval(() => {
    for (const m of readInbox(resolveAgent())) {
      if (notified.has(m.file)) continue;
      notified.add(m.file);
      notify({ content: fmt(m), meta: { kind: "mail", id: (m.id ?? m.file).slice(0, 8), from: m.from ?? "?", status: m.status ?? "?" } });
    }
  }, 1000);
  rl.on("close", () => clearInterval(watcher));

  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      fail(null, -32700, "parse error");
      return;
    }
    try {
      switch (req.method) {
        case "initialize":
          reply(req.id, {
            protocolVersion: req.params?.protocolVersion ?? "2024-11-05",
            capabilities: { tools: {}, experimental: { "claude/channel": {} } },
            serverInfo: { name: "cc-mailbox", version: VERSION },
          });
          break;
        case "notifications/initialized":
        case "notifications/cancelled":
          break;
        case "ping":
          reply(req.id, {});
          break;
        case "tools/list":
          reply(req.id, { tools: TOOLS });
          break;
        case "tools/call": {
          const text = await callTool(resolveAgent(), req.params.name, req.params.arguments ?? {});
          reply(req.id, { content: [{ type: "text", text }] });
          break;
        }
        default:
          fail(req.id, -32601, `method not found: ${req.method}`);
      }
    } catch (e) {
      fail(req.id, -32603, String(e.message ?? e));
    }
  });
}

// ---------- CLI ----------

async function main() {
  const agentName = resolveAgent();
  switch (command) {
    case "whoami":
      console.log(agentName);
      break;
    case "send": {
      const payload = opts.payload
        ? JSON.parse(opts.payload)
        : opts["payload-file"]
          ? JSON.parse(fs.readFileSync(opts["payload-file"], "utf8"))
          : undefined;
      const attachments = opts.attach ? [].concat(opts.attach) : undefined;
      const { msg, file } = await send({ from: opts.from, to: opts.to, text: opts.text, payload, attachments });
      console.log(`sent ${msg.id} -> ${file}`);
      break;
    }
    case "inbox": {
      const msgs = readInbox(agentName);
      console.log(msgs.map(fmt).join("\n") || "(empty)");
      break;
    }
    case "read": {
      const m = readInbox(agentName).find((x) => (x.id ?? "").startsWith(opts.id) || (x.file ?? "").includes(opts.id));
      if (!m) throw new Error(`no message ${opts.id}`);
      const { file, ...rest } = m;
      console.log(JSON.stringify(rest, null, 2));
      break;
    }
    case "ack":
      console.log(`archived ${ack(agentName, opts.id)}`);
      break;
    case "fetch": {
      const files = await fetchAttachments(agentName, opts.id, opts.out);
      console.log(files.join("\n") || "no attachments");
      break;
    }
    case "wait": {
      // --follow: keep streaming new messages instead of returning after the first.
      const follow = !!opts.follow;
      const deadline = Date.now() + Number(opts.timeout ?? 60) * 1000;
      const before = new Set(readInbox(agentName).map((m) => m.file));
      while (follow || Date.now() < deadline) {
        const fresh = readInbox(agentName).filter((m) => !before.has(m.file));
        for (const m of fresh) {
          before.add(m.file);
          console.log(fmt(m));
        }
        if (fresh.length && !follow) return;
        await new Promise((r) => setTimeout(r, 500));
      }
      console.log("timeout: no new message");
      process.exitCode = 3;
      break;
    }
    case "peers": {
      const agents = fs.existsSync(path.join(bus, "agents")) ? fs.readdirSync(path.join(bus, "agents")).sort() : [];
      for (const a of agents) {
        const k = pinnedKey(a);
        console.log(`${a}${k ? `  fingerprint=${fingerprint(k)}` : "  (no pinned key)"}`);
      }
      break;
    }
    case "mcp":
      mcp();
      break;
    default:
      console.error("usage: mailbox.mjs <send|inbox|read|ack|fetch|wait|peers|whoami|mcp> [--bus DIR] [--as AGENT] ...");
      process.exit(2);
  }
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
