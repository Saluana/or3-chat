/** A first start on a full disk must not leave an ID file that every later start trips over. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createOr3ChannelPlugin } from "../src/channel-plugin.js";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const FILES = ["primary-agent", "instance-id"];

/** Starts the plugin, asks an agent who it is as the connector does, and stops it. */
async function start(state, agentId) {
  const peer = join(state, "or3-channel", "peer.json");
  rmSync(peer, { force: true });
  const plugin = createOr3ChannelPlugin({
    pluginId: "or3-runs",
    resolveStateDir: () => state,
    request: async (method) => (method === "agents.list" ? { agents: [{ id: "main" }, { id: "research" }] } : {}),
  });
  const controller = new AbortController();
  let ended = false;
  const running = plugin.gateway
    .startAccount({ account: plugin.config.resolveAccount({}), abortSignal: controller.signal })
    .finally(() => { ended = true; });
  running.catch(() => undefined);
  try {
    for (let tries = 0; !existsSync(peer) && !ended && tries < 500; tries++) await delay(10);
    if (ended) await running;
    const { secret, url } = JSON.parse(readFileSync(peer, "utf8"));
    const response = await fetch(url + "/or3-channel/v1/describe", {
      method: "POST",
      body: JSON.stringify({ agentId, callbackOrigin: "http://127.0.0.1:9" }),
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error("describe"), result.error);
    return result.identity.instanceId;
  } finally {
    controller.abort();
    await running;
  }
}

// The limit stops file writes with EFBIG after the file was created, as a full disk does with ENOSPC.
const LIMITED = `
import os, resource, signal, sys
signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
limit = int(sys.argv[1])
resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
os.execv(sys.argv[2], sys.argv[2:])
`;
const CHILD = `
const { createOr3ChannelPlugin } = await import(process.argv[1]);
const plugin = createOr3ChannelPlugin({
  pluginId: "or3-runs", resolveStateDir: () => process.argv[2], request: async () => ({ agents: [{ id: "main" }] }),
});
await plugin.gateway.startAccount({ account: plugin.config.resolveAccount({}), abortSignal: AbortSignal.timeout(300) })
  .then(() => console.log("started"), (error) => console.log(error.code));
`;
function startLimited(state, limit) {
  const source = new URL("../src/channel-plugin.js", import.meta.url).href;
  return execFileSync("python3", [
    "-c", LIMITED, String(limit), process.execPath, "--input-type=module", "-e", CHILD, source, state,
  ], { encoding: "utf8" }).trim();
}
const canLimit = process.platform !== "win32" && spawnSync("python3", ["-c", "import resource"]).status === 0;
const skip = canLimit || process.env.CI ? false : "needs python3 to limit file sizes";

function world(t, files = {}) {
  const state = mkdtempSync(join(tmpdir(), "or3-persistent-id-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const directory = join(state, "or3-channel");
  mkdirSync(directory, { mode: 0o700 });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text, { mode: 0o600 });
  return {
    state,
    directory,
    read: (name) => readFileSync(join(directory, name), "utf8"),
    leftovers: () => readdirSync(directory, { recursive: true }).filter((name) => name.endsWith(".tmp")),
  };
}

for (const [name, limits] of [["primary-agent", [0, 2]], ["instance-id", [0, 20]]]) {
  // Reaching the second file needs the first one in place.
  const before = name === "instance-id" ? { "primary-agent": "main" } : {};
  for (const limit of limits) {
    test(`${name}: failed writes after ${limit} bytes leave nothing behind, and the next start works`, { skip }, async (t) => {
      const { state, directory, read, leftovers } = world(t, before);
      for (const attempt of ["first", "second"]) {
        assert.equal(startLimited(state, limit), "EFBIG", attempt);
        assert.deepEqual(readdirSync(directory).sort(), Object.keys(before), attempt);
      }
      const id = await start(state);
      assert.match(id, UUID);
      assert.equal(read("instance-id"), id);
      assert.equal(read("primary-agent"), "main");
      for (const file of FILES) assert.equal(statSync(join(directory, file)).mode & 0o777, 0o600);
      assert.deepEqual(leftovers(), []);
      assert.equal(await start(state), id);
    });
  }

  for (const [kind, text] of [["empty", ""], ["blank", " \n"]]) {
    test(`${name}: a file left ${kind} by an earlier full disk is replaced`, async (t) => {
      const { state, read, leftovers } = world(t, { ...before, [name]: text });
      const id = await start(state);
      assert.match(id, UUID);
      assert.equal(read("instance-id"), id);
      assert.equal(read("primary-agent"), "main");
      assert.deepEqual(leftovers(), []);
      assert.equal(await start(state), id);
    });
  }

  test(`${name}: recovery of an empty file can itself fail, twice`, { skip }, async (t) => {
    const { state, read, leftovers } = world(t, { ...before, [name]: "" });
    for (const limit of limits) {
      assert.equal(startLimited(state, limit), "EFBIG");
      assert.equal(read(name), "");
      assert.deepEqual(leftovers(), []);
    }
    const id = await start(state);
    assert.match(id, UUID);
    assert.deepEqual(leftovers(), []);
    assert.equal(await start(state), id);
  });
}

test("another agent's empty instance-id is replaced too", async (t) => {
  const { state, directory, read, leftovers } = world(t);
  const folder = join(directory, "agents", "research");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "instance-id"), "", { mode: 0o600 });
  const id = await start(state, "research");
  assert.match(id, UUID);
  assert.equal(read("agents/research/instance-id"), id);
  assert.notEqual(read("instance-id"), id);
  assert.deepEqual(leftovers(), []);
});

test("existing IDs are kept exactly as they are", async (t) => {
  const { state, directory, read, leftovers } = world(t, { "primary-agent": "research\n", "instance-id": "existing\n" });
  const inodes = () => FILES.map((name) => statSync(join(directory, name)).ino);
  const before = inodes();
  for (let restart = 0; restart < 2; restart++) assert.equal(await start(state, "research"), "existing");
  assert.equal(read("primary-agent"), "research\n");
  assert.equal(read("instance-id"), "existing\n");
  assert.deepEqual(inodes(), before);
  assert.deepEqual(leftovers(), []);
});

/** Runs `before` just as an instance-id is about to be written. */
function beforeInstanceId(t, before) {
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, ...rest) => {
    if (String(file).includes("instance-id")) before(write);
    return write(file, ...rest);
  });
}
function applyMocks(t) {
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

for (const links of [true, false]) {
  test(`the first of two simultaneous starts names the instance ${links ? "with" : "without"} hard links`, async (t) => {
    const { state, directory, read, leftovers } = world(t);
    beforeInstanceId(t, (write) => write(join(directory, "instance-id"), "winner", { mode: 0o600 }));
    if (!links) t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("no links"), { code: "EPERM" }); });
    applyMocks(t);
    assert.equal(await start(state), "winner");
    assert.equal(read("instance-id"), "winner");
    assert.deepEqual(leftovers(), []);
  });
}

test("a file system without hard links still gets its IDs", async (t) => {
  const { state, read, leftovers } = world(t);
  t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("no links"), { code: "ENOTSUP" }); });
  applyMocks(t);
  const id = await start(state);
  assert.match(id, UUID);
  assert.equal(read("instance-id"), id);
  assert.equal(read("primary-agent"), "main");
  assert.deepEqual(leftovers(), []);
});

test("a failed cleanup does not hide why the write failed", async (t) => {
  const { state } = world(t);
  const fail = (code) => () => { throw Object.assign(new Error(code), { code }); };
  beforeInstanceId(t, fail("ENOSPC"));
  const remove = fs.rmSync;
  t.mock.method(fs, "rmSync", (file, ...rest) => (String(file).endsWith(".tmp") ? fail("EIO")() : remove(file, ...rest)));
  applyMocks(t);
  await assert.rejects(start(state), { code: "ENOSPC" });
});
