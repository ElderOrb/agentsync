#!/usr/bin/env node
// Inject one peer message into a running Claude Code session (like an operator
// typing a cross-session message). Works on Windows pipes and Unix sockets.
//
//   node drive-session.mjs --sessions <dir> --name <session> --text "..." [--from-name operator]

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const args = { _: [] };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) {
    args[a.slice(2)] = process.argv[++i];
  }
}
const sessionsDir = args.sessions ?? path.join(process.env.HOME ?? process.env.USERPROFILE, ".claude", "sessions");
const name = args.name;
const text = args.text;
const fromName = args["from-name"] ?? "operator";
if (!name || !text) {
  console.error("usage: drive-session.mjs --sessions DIR --name SESSION --text TEXT [--from-name NAME]");
  process.exit(2);
}

let record;
for (const f of fs.readdirSync(sessionsDir)) {
  if (!/^\d+\.json$/.test(f)) continue;
  try {
    const r = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), "utf8"));
    if (r.name === name) record = r;
  } catch {}
}
if (!record) {
  console.error(`no session named ${name}`);
  process.exit(1);
}

const sha = crypto.createHash("sha256").update(record.messagingSocketPath.toLowerCase()).digest("hex");
const keyFile = fs.readdirSync(sessionsDir).find((f) => f.startsWith(`${record.pid}.`) && f.endsWith(`.${sha}.key`))
  ?? fs.readdirSync(sessionsDir).find((f) => f.startsWith(`${record.pid}.`) && f.endsWith(".key"));
const token = JSON.parse(fs.readFileSync(path.join(sessionsDir, keyFile), "utf8")).peerToken;

const addr = record.messagingSocketPath;
const envelope = `<cross-session-message from="uds:${addr}" from-name="${fromName}" from-mode="prompting">\n${text}\n</cross-session-message>`;
const frame = {
  msgV: 1,
  msg_id: crypto.randomUUID(),
  type: "user",
  message: { role: "user", content: envelope },
  priority: "next",
  from: `uds:${addr}`,
};

const sock = net.connect(addr, () => {
  sock.write(JSON.stringify({ type: "auth", token }) + "\n");
  sock.write(JSON.stringify(frame) + "\n");
  sock.end();
  console.log(`injected ${frame.msg_id} into ${name} (${addr})`);
});
sock.on("error", (e) => {
  console.error(`connect failed: ${e.message}`);
  process.exit(1);
});
