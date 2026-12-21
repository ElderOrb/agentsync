// Tests for the CLI commands: pair.mjs (against a fake Syncthing REST API),
// drive-session.mjs, and the static shape of the plugin's slash commands.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { RELAYD, ROOT, fakeSession, tempDir, waitUntil } from "./helpers.mjs";

const run = promisify(execFile);

const NODE = process.execPath;
const PAIR = path.join(ROOT, "bin", "pair.mjs");
const DRIVE = path.join(ROOT, "bin", "drive-session.mjs");
const PLUGIN = path.join(ROOT, "plugin");

const devId = (ch) => Array.from({ length: 8 }, () => ch.repeat(7)).join("-");
const SELF = devId("A");
const PEER = devId("B");
const NEW = devId("C");

// Minimal Syncthing REST API so pair.mjs can be tested without a real instance.
async function startFakeSyncthing() {
  const echo = net.createServer((sock) => sock.end());
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  const echoPort = echo.address().port;

  const state = {
    devices: [
      { deviceID: SELF, name: "this-host", addresses: ["dynamic"] },
      { deviceID: PEER, name: "peer-win", addresses: [`tcp://127.0.0.1:${echoPort}`] },
    ],
    folders: [{ id: "bus", devices: [{ deviceID: SELF }, { deviceID: PEER, encryptionPassword: "\n " }] }],
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    if (req.headers["x-api-key"] !== "test-key") return send(401, { error: "bad key" });
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : undefined;
      const p = url.pathname;
      if (p === "/rest/system/status") return send(200, { myID: SELF });
      if (p === "/rest/system/connections") {
        return send(200, { connections: { [PEER]: { connected: true, address: `tcp://127.0.0.1:${echoPort}`, type: "tcp-server" } } });
      }
      if (p === "/rest/db/status") return send(200, { state: "idle", errors: 0, pullErrors: 0, globalFiles: 1, needFiles: 0 });
      if (p === "/rest/config/devices") {
        if (req.method === "GET") return send(200, state.devices);
        if (req.method === "POST") {
          state.devices.push({ addresses: ["dynamic"], ...json });
          return send(200);
        }
      }
      const dev = /^\/rest\/config\/devices\/(.+)$/.exec(p);
      if (dev) {
        const id = decodeURIComponent(dev[1]);
        if (req.method === "GET") return send(200, state.devices.find((d) => d.deviceID === id));
        if (req.method === "PUT") {
          state.devices = state.devices.map((d) => (d.deviceID === id ? json : d));
          return send(200);
        }
        if (req.method === "DELETE") {
          state.devices = state.devices.filter((d) => d.deviceID !== id);
          return send(200);
        }
      }
      if (p === "/rest/config/folders" && req.method === "GET") return send(200, state.folders);
      const fold = /^\/rest\/config\/folders\/(.+)$/.exec(p);
      if (fold && req.method === "PUT") {
        state.folders = state.folders.map((f) => (f.id === decodeURIComponent(fold[1]) ? json : f));
        return send(200);
      }
      send(404, { error: `no route ${req.method} ${p}` });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  const home = tempDir("fake-st-home-");
  fs.writeFileSync(
    path.join(home, "config.xml"),
    `<configuration><gui><address>127.0.0.1:${port}</address><apikey>test-key</apikey></gui></configuration>`,
  );
  const agentsyncHome = tempDir("fake-agentsync-home-");
  fs.writeFileSync(
    path.join(agentsyncHome, "config.json"),
    JSON.stringify({ machine: "test-mach", syncthingHome: home, folder: "bus" }),
  );
  return {
    state,
    env: { ...process.env, AGENTSYNC_HOME: agentsyncHome },
    close() {
      server.closeAllConnections?.();
      server.close();
      echo.close();
    },
  };
}

async function runPair(fake, ...args) {
  const { stdout } = await run(NODE, [PAIR, ...args], { env: fake.env, encoding: "utf8" });
  return stdout;
}

test("pair.mjs: id, machines, pair, rename, ping, unpair, doctor", async (t) => {
  const fake = await startFakeSyncthing();
  t.after(() => fake.close());

  assert.equal((await runPair(fake, "id")).trim(), `AGS1:test-mach:${SELF}`);

  const machines = await runPair(fake, "machines");
  assert.match(machines, /peer-win\s+connected/);
  assert.match(machines, /this-host\s+local\s+\(self\)/);

  const paired = await runPair(fake, "pair", `AGS1:other-win:${NEW}`);
  assert.match(paired, /paired with/);
  assert.match(paired, /as "other-win"/);
  const added = fake.state.devices.find((d) => d.deviceID === NEW);
  assert.equal(added.name, "other-win");
  assert.ok(fake.state.folders[0].devices.some((d) => d.deviceID === NEW), "folder shared with the new device");

  await runPair(fake, "rename", NEW, "renamed-host");
  assert.equal(fake.state.devices.find((d) => d.deviceID === NEW).name, "renamed-host");

  const ping = await runPair(fake, "ping");
  assert.match(ping, /peer-win\s+connected\s+rtt min [\d.]+ ms/);

  await runPair(fake, "unpair", "renamed-host");
  assert.equal(fake.state.devices.some((d) => d.deviceID === NEW), false);
  assert.equal(fake.state.folders[0].devices.some((d) => d.deviceID === NEW), false);

  const doctor = await (async () => {
    try {
      return await runPair(fake, "doctor");
    } catch (e) {
      return e.stdout; // exit code 1 when the relay daemon is not running
    }
  })();
  assert.match(doctor, /PASS\s+syncthing api/);
  assert.match(doctor, /PASS\s+folder bus/);
  assert.match(doctor, /PASS\s+device peer-win/);
  assert.match(doctor, /FAIL\s+relay daemon/); // no daemon in this isolated test
});

test("drive-session.mjs injects a peer message into a session pipe", async (t) => {
  const sessions = tempDir("drive-sessions-");
  const sess = await fakeSession("target", sessions);
  t.after(() => sess.close());

  await run(NODE, [DRIVE, "--sessions", sessions, "--name", "target", "--text", "hello driver"], { encoding: "utf8" });
  await waitUntil(() => sess.frames.length > 0);
  assert.match(sess.frames[0].message.content, /hello driver/);
  assert.match(sess.frames[0].message.content, /from-name="operator"/);
});

test("plugin and daemon versions match", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8"));
  const relayd = fs.readFileSync(path.join(PLUGIN, "bin", "relayd.mjs"), "utf8");
  const daemonVersion = /const VERSION = "([^"]+)"/.exec(relayd)?.[1];
  assert.ok(daemonVersion, "relayd.mjs has no VERSION constant");
  assert.equal(daemonVersion, manifest.version, "bump relayd VERSION and plugin.json together");
});

test("relayd CLI: a missing daemon fails cleanly, without an unhandled crash", async () => {
  await assert.rejects(
    run(NODE, [RELAYD, "status", "--machine", "no-such-machine-xyz"], { encoding: "utf8" }),
    (e) => {
      assert.notEqual(e.code, 0);
      assert.doesNotMatch(String(e.stderr), /Unhandled 'error' event/);
      return true;
    },
  );
});

test("pair.mjs: syncthing binary resolution order", async () => {
  const home = tempDir("bin-home-");
  const stHome = tempDir("bin-st-home-");
  fs.writeFileSync(path.join(stHome, "config.xml"), "<configuration><gui><address>127.0.0.1:1</address><apikey>x</apikey></gui></configuration>");
  const other = process.platform === "win32" ? "C:\\Windows\\System32\\cmd.exe" : "/bin/sh";
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ machine: "m", syncthingHome: stHome, syncthingBinary: other }));
  const baseEnv = { ...process.env, AGENTSYNC_HOME: home };

  const envOut = (await run(NODE, [PAIR, "binary"], { env: { ...baseEnv, AGENTSYNC_SYNCTHING_BIN: process.execPath }, encoding: "utf8" })).stdout;
  assert.match(envOut, /source: env/);
  assert.ok(envOut.includes(process.execPath), envOut);

  const cfgOut = (await run(NODE, [PAIR, "binary"], { env: baseEnv, encoding: "utf8" })).stdout;
  assert.match(cfgOut, /source: config/);
  assert.ok(cfgOut.includes(other), cfgOut);
});

test("plugin commands: namespaced frontmatter, allowed-tools, existing scripts", () => {
  const dir = path.join(PLUGIN, "commands");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  assert.ok(files.length >= 8, `only ${files.length} commands`);
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    assert.match(text, /^---\r?\n/, `${f}: frontmatter`);
    assert.match(text, /description:/, `${f}: description`);
    assert.match(text, /allowed-tools: Bash\(node:\*\)/, `${f}: allowed-tools`);
    for (const m of text.matchAll(/bin\/([a-z-]+\.mjs)/g)) {
      assert.ok(fs.existsSync(path.join(PLUGIN, "bin", m[1])), `${f} references missing bin/${m[1]}`);
    }
  }
});
