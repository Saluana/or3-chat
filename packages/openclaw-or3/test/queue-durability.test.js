import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFileChannelStore, createOr3Channel, or3ChannelSessionKey } from "@or3/openclaw/channel";

const credential = { bindingId: "chb_1", token: "or3ch.chb_1.secret", authorizationGeneration: 1 };
const briefing = (eventId, text) => ({
  eventId,
  text,
  announce: { channel: "or3", agentId: "main", conversationId: "north" },
});
const TEXTS = { ascii: "hello".repeat(1_200), utf8: "🔥日本語é".repeat(600) };

const start = (path, delivered = []) =>
  createOr3Channel({
    config: { agentId: "main", sessionMode: "per-conversation" },
    identity: { pluginId: "or3-channel", instanceId: "mac" },
    store: createFileChannelStore(path),
    openclaw: {
      resolveSessionKey: async ({ agentId, bindingId, conversationId }) =>
        or3ChannelSessionKey(agentId, bindingId, conversationId),
      transcript: { has: async () => true, append: async () => undefined },
      dispatch: async () => ({ runId: "run-1" }),
    },
    transport: {
      deliver: async (envelope) => {
        delivered.push({ eventId: envelope.eventId, text: envelope.content.text });
        return { eventId: envelope.eventId, status: "persisted" };
      },
    },
    now: () => 1_000,
  });

function folder(t) {
  const directory = fs.mkdtempSync(join(tmpdir(), "or3-queue-durability-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, path: join(directory, "queue.json") };
}

/** A queue file that already holds the credential and one undelivered message. */
async function seeded(t) {
  const world = folder(t);
  const channel = start(world.path);
  await channel.applyCredential(credential);
  await channel.enqueueBriefing(briefing("first", "Offline note 🔥 that must survive"));
  return { ...world, before: fs.readFileSync(world.path) };
}

function assertUntouched({ directory, path, before }) {
  assert.ok(fs.readFileSync(path).equals(before), "the saved queue is byte-for-byte unchanged");
  assert.deepEqual(fs.readdirSync(directory), [basename(path)], "no temporary file is left behind");
}

/** After a restart with space again, a retry delivers both messages exactly once. */
async function assertRecovers(path, text) {
  const delivered = [];
  const channel = start(path, delivered);
  assert.deepEqual(await channel.enqueueBriefing(briefing("second", text)), { eventId: "second", status: "pending" });
  assert.deepEqual(await channel.flush(), { delivered: 2, pending: 0 });
  await channel.flush();
  await start(path, delivered).flush();
  assert.deepEqual(delivered, [
    { eventId: "first", text: "Offline note 🔥 that must survive" },
    { eventId: "second", text },
  ]);
}

/**
 * Queues the second message in a process whose files the OS caps at `limit` bytes.
 * That is a real short write, or EFBIG when nothing fits.
 */
function enqueueWithLimit(path, text, limit) {
  const child = `
    import { createFileChannelStore, createOr3Channel, or3ChannelSessionKey } from "@or3/openclaw/channel";
    const { path, input } = JSON.parse(process.env.OR3_TEST_ENQUEUE);
    const channel = createOr3Channel({
      config: { agentId: "main", sessionMode: "per-conversation" },
      identity: { pluginId: "or3-channel", instanceId: "mac" },
      store: createFileChannelStore(path),
      openclaw: {
        resolveSessionKey: ({ agentId, bindingId, conversationId }) => or3ChannelSessionKey(agentId, bindingId, conversationId),
        transcript: {},
        dispatch() {},
      },
      now: () => 1000,
    });
    const result = await channel.enqueueBriefing(input).catch((error) => ({ code: error.code }));
    console.log(JSON.stringify(result));
  `;
  const limited = [
    "import os, resource, signal, sys",
    "signal.signal(signal.SIGXFSZ, signal.SIG_IGN)",
    "resource.setrlimit(resource.RLIMIT_FSIZE, (int(sys.argv[1]),) * 2)",
    "os.execv(sys.argv[2], sys.argv[2:])",
  ].join("\n");
  const { status, stdout, stderr, error } = spawnSync(
    "python3",
    ["-c", limited, String(limit), process.execPath, "--input-type=module", "-e", child],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, OR3_TEST_ENQUEUE: JSON.stringify({ path, input: briefing("second", text) }) },
      encoding: "utf8",
    },
  );
  assert.ifError(error);
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout);
}

/** The exact file that queueing the second message should produce. */
async function completeQueue(t, before, text) {
  const { path } = folder(t);
  fs.writeFileSync(path, before);
  await start(path).enqueueBriefing(briefing("second", text));
  return fs.readFileSync(path);
}

const LIMITS = {
  "nothing can be written": () => 0,
  "half of it fits": (whole) => whole.length >> 1,
  "the last byte does not fit": (whole) => whole.length - 1,
};
const UTF8_LIMITS = {
  "as many bytes as the text has characters": (whole) => whole.toString("utf8").length,
  "it stops inside a character": (whole) => whole.lastIndexOf("🔥") + 2,
};

for (const [kind, text] of Object.entries(TEXTS)) {
  for (const [name, limitFor] of Object.entries(kind === "utf8" ? { ...LIMITS, ...UTF8_LIMITS } : LIMITS)) {
    test(`a full disk keeps the saved queue (${kind}, ${name})`, { skip: process.platform === "win32" }, async (t) => {
      const world = await seeded(t);
      const whole = await completeQueue(t, world.before, text);
      const limit = limitFor(whole);
      assert.ok(limit < whole.length);
      assert.deepEqual(enqueueWithLimit(world.path, text, limit), { code: "EFBIG" });
      assertUntouched(world);
      await assertRecovers(world.path, text);
    });
  }

  test(`a queue that just fits is saved whole (${kind})`, { skip: process.platform === "win32" }, async (t) => {
    const world = await seeded(t);
    const whole = await completeQueue(t, world.before, text);
    assert.deepEqual(enqueueWithLimit(world.path, text, whole.length), { eventId: "second", status: "pending" });
    assertUntouched({ ...world, before: whole });
    await assertRecovers(world.path, text);
  });

  test(`normal use queues, restarts and delivers once (${kind})`, async (t) => {
    const world = await seeded(t);
    await assertRecovers(world.path, text);
    assert.deepEqual(fs.readdirSync(world.directory), ["queue.json"]);
    assert.equal(fs.statSync(world.path).mode & 0o777, process.platform === "win32" ? 0o666 : 0o600);
  });
}

/** Replaces `node:fs` functions, also for modules that already imported them. */
function patchFs(t, replacements) {
  const original = Object.fromEntries(Object.keys(replacements).map((name) => [name, fs[name]]));
  const restore = () => {
    Object.assign(fs, original);
    syncBuiltinESMExports();
  };
  t.after(restore);
  Object.assign(fs, replacements);
  syncBuiltinESMExports();
  return restore;
}

const failure = (code) => Object.assign(new Error(code), { code });

/** A disk with `room` bytes left: a write takes what fits, and only a write that fits nothing fails. */
function diskWithRoom(room, { chunk = Infinity } = {}) {
  const { writeSync } = fs;
  return (file, data, offset = 0, length) => {
    const bytes = Buffer.from(data).subarray(offset, length === undefined ? undefined : offset + length);
    const taken = Math.min(bytes.length, room, chunk);
    if (!taken) throw failure("ENOSPC");
    room -= taken;
    return writeSync(file, bytes, 0, taken);
  };
}

test("a disk that fills up twice loses nothing, and the same process can retry", async (t) => {
  const world = await seeded(t);
  const delivered = [];
  const channel = start(world.path, delivered);
  const second = briefing("second", TEXTS.utf8);
  for (const room of [1_001, 0]) {
    const restore = patchFs(t, { writeSync: diskWithRoom(room) });
    await assert.rejects(channel.enqueueBriefing(second), { code: "ENOSPC" });
    restore();
    assertUntouched(world);
    assert.deepEqual(channel.pending().map((item) => item.eventId), ["first"]);
  }
  assert.deepEqual(await channel.enqueueBriefing(second), { eventId: "second", status: "pending" });
  assert.deepEqual(await channel.enqueueBriefing(second), { eventId: "second", status: "pending" });
  assert.deepEqual(await channel.flush(), { delivered: 2, pending: 0 });
  await start(world.path, delivered).flush();
  assert.deepEqual(delivered.map((item) => item.eventId), ["first", "second"]);
  assert.equal(delivered[1].text, TEXTS.utf8);
});

test("a failed cleanup does not hide the full disk or block the retry", async (t) => {
  const world = await seeded(t);
  const channel = start(world.path);
  const restore = patchFs(t, {
    writeSync: diskWithRoom(1_001),
    rmSync: () => {
      throw failure("EACCES");
    },
  });
  await assert.rejects(channel.enqueueBriefing(briefing("second", TEXTS.utf8)), { code: "ENOSPC" });
  restore();
  assert.ok(fs.readFileSync(world.path).equals(world.before));
  await assertRecovers(world.path, TEXTS.utf8);
});

for (const step of ["fsyncSync", "renameSync"]) {
  test(`a failed ${step} keeps the saved queue`, async (t) => {
    const world = await seeded(t);
    const restore = patchFs(t, {
      [step]: () => {
        throw failure("EIO");
      },
    });
    await assert.rejects(start(world.path).enqueueBriefing(briefing("second", TEXTS.ascii)), { code: "EIO" });
    restore();
    assertUntouched(world);
    await assertRecovers(world.path, TEXTS.ascii);
  });
}

test("writes that take only a few bytes at a time still save everything", async (t) => {
  const world = await seeded(t);
  const whole = await completeQueue(t, world.before, TEXTS.utf8);
  const restore = patchFs(t, { writeSync: diskWithRoom(Infinity, { chunk: 1_001 }) });
  await start(world.path).enqueueBriefing(briefing("second", TEXTS.utf8));
  restore();
  assertUntouched({ ...world, before: whole });
});

test("a write that makes no progress fails instead of looping", async (t) => {
  const world = await seeded(t);
  const restore = patchFs(t, { writeSync: () => 0 });
  await assert.rejects(start(world.path).enqueueBriefing(briefing("second", TEXTS.ascii)), /could not be saved/);
  restore();
  assertUntouched(world);
});
