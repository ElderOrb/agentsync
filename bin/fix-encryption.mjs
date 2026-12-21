#!/usr/bin/env node
// Clear whitespace-only encryptionPassword values from a Syncthing folder's
// device entries (they make Syncthing treat the folder as receive-encrypted).
//   node fix-encryption.mjs <syncthingHome> [folderId]
import fs from "node:fs";
import path from "node:path";

const home = process.argv[2];
const folderId = process.argv[3] ?? "bus";
if (!home) {
  console.error("usage: fix-encryption.mjs <syncthingHome> [folderId]");
  process.exit(2);
}
const xml = fs.readFileSync(path.join(home, "config.xml"), "utf8");
const gui = /<gui[^>]*>[\s\S]*?<address>([^<]+)<\/address>[\s\S]*?<apikey>([^<]+)<\/apikey>/.exec(xml);
const base = `http://${gui[1]}`;
const headers = { "X-API-Key": gui[2], "content-type": "application/json" };

const folders = await (await fetch(`${base}/rest/config/folders`, { headers })).json();
const folder = folders.find((f) => f.id === folderId);
if (!folder) throw new Error(`folder ${folderId} not found`);
let changed = 0;
for (const d of folder.devices) {
  if (d.encryptionPassword && d.encryptionPassword.length > 0) {
    console.log(`device ${d.deviceID.slice(0, 7)}: clearing encryptionPassword (${JSON.stringify(d.encryptionPassword)})`);
    d.encryptionPassword = "";
    changed++;
  }
}
if (changed === 0) {
  console.log("nothing to fix");
} else {
  const res = await fetch(`${base}/rest/config/folders/${folderId}`, { method: "PUT", headers, body: JSON.stringify(folder) });
  if (!res.ok) throw new Error(`PUT failed: ${res.status} ${await res.text()}`);
  console.log(`folder ${folderId} updated on ${gui[1]}`);
}
