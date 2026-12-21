#!/usr/bin/env node
// Set a Syncthing copy's listen address and a peer's dial address via REST.
//   node set-addresses.mjs --syncthing-home <dir> --listen tcp://0.0.0.0:22110 \
//        --peer <device id prefix> --peer-address tcp://192.0.2.10:22120
import fs from "node:fs";
import path from "node:path";

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) args[a.slice(2)] = process.argv[++i];
}
const home = args["syncthing-home"];
if (!home || !args.listen || !args.peer || !args["peer-address"]) {
  console.error("usage: set-addresses.mjs --syncthing-home DIR --listen ADDR --peer ID-PREFIX --peer-address ADDR");
  process.exit(2);
}
const xml = fs.readFileSync(path.join(home, "config.xml"), "utf8");
const gui = /<gui[^>]*>[\s\S]*?<address>([^<]+)<\/address>[\s\S]*?<apikey>([^<]+)<\/apikey>/.exec(xml);
const base = `http://${gui[1]}`;
const headers = { "X-API-Key": gui[2], "content-type": "application/json" };

async function get(p) {
  const r = await fetch(base + p, { headers });
  if (!r.ok) throw new Error(`GET ${p}: ${r.status}`);
  return r.json();
}
async function put(p, body) {
  const r = await fetch(base + p, { method: "PUT", headers, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`PUT ${p}: ${r.status} ${(await r.text()).trim()}`);
}

const options = await get("/rest/config/options");
options.listenAddress = args.listen;
await put("/rest/config/options", options);

const devices = await get("/rest/config/devices");
const peer = devices.find((d) => d.deviceID.startsWith(args.peer.toUpperCase()));
if (!peer) throw new Error(`no device starting with ${args.peer}`);
peer.addresses = [args["peer-address"]];
await put(`/rest/config/devices/${peer.deviceID}`, peer);
console.log(`listen=${options.listenAddress}  peer ${peer.deviceID.slice(0, 7)} -> ${peer.addresses.join(",")}`);
