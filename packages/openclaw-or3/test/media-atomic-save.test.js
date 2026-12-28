import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMemoryChannelStore, createOr3Channel, or3ChannelSessionKey } from "../src/channel-contract.js";
import { createOr3Media } from "../src/media.js";

const BYTES = Buffer.alloc(200_000, "or3 staged file ");
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const NAME = sha256(BYTES);
const noFileLimit = process.platform === "win32" && "Windows has no file size limit";

function world(t) {
  const directory = mkdtempSync(join(tmpdir(), "or3-media-atomic-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const folder = join(directory, "files");
  return {
    directory,
    folder,
    media: createOr3Media({ directory, request: async () => assert.fail("not needed"), origin: () => "http://127.0.0.1:1" }),
    files: () => readdirSync(folder).sort(),
    path: (name) => join(folder, name),
    age: (name, ms) => utimesSync(join(folder, name), new Date(Date.now() - ms), new Date(Date.now() - ms)),
  };
}

/** Saves in a process that the system stops from writing more than about 10 or 20 KB to one file. */
function saveWithFileLimit(directory, bytes) {
  const script = `
    import { createOr3Media } from ${JSON.stringify(new URL("../src/media.js", import.meta.url).href)};
    import { readFileSync } from "node:fs";
    try {
      createOr3Media({ directory: process.argv[1] }).save(readFileSync(0), "a.png", "image/png");
      console.log("saved");
    } catch (error) { console.log(error.code ?? error.message); }`;
  const child = spawnSync("sh", ["-c", 'ulimit -f 20 && exec "$0" "$@"', process.execPath, "--input-type=module", "-e", script, directory], { input: bytes, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim();
}

/** A disk with room for only half of the file: the open succeeds, then the write stops. */
function fullDisk(t, { cleanupFails = false } = {}) {
  const { writeFileSync: write, rmSync: remove } = fs;
  const restore = () => {
    Object.assign(fs, { writeFileSync: write, rmSync: remove });
    syncBuiltinESMExports();
  };
  t.after(restore);
  fs.writeFileSync = (path, data, options) => {
    write(path, data.subarray(0, data.length / 2), options);
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  if (cleanupFails) fs.rmSync = () => { throw Object.assign(new Error("EIO: i/o error, rm"), { code: "EIO" }); };
  syncBuiltinESMExports();
  return restore;
}

async function channelWith(media) {
  const sent = [];
  let online = false;
  const channel = createOr3Channel({
    config: { agentId: "main", sessionMode: "per-conversation" },
    identity: { pluginId: "or3-runs", instanceId: "mac" },
    store: createMemoryChannelStore(),
    openclaw: {
      media,
      resolveSessionKey: ({ agentId, bindingId, conversationId }) => or3ChannelSessionKey(agentId, bindingId, conversationId),
      transcript: { has: async () => false, append: async () => "m1" },
      dispatch: async () => undefined,
    },
    transport: { deliver: async (envelope) => {
      if (!online) throw new Error("offline");
      sent.push(envelope);
      return { eventId: envelope.eventId, status: "persisted" };
    } },
  });
  await channel.setCallbackOrigin("http://127.0.0.1:9", ["media"]);
  await channel.applyCredential({ bindingId: "chb_1", token: "t", authorizationGeneration: 1 });
  return {
    sent,
    flush: () => channel.flush(),
    goOnline: () => { online = true; },
    queue: (eventId, file) => channel.enqueueBriefing({
      eventId, text: "Report", media: [file], announce: { channel: "or3", agentId: "main", conversationId: "north" },
    }),
  };
}

async function waitingMessageSurvives(t, failSecondSave) {
  const { directory, media, files, path } = world(t);
  const chat = await channelWith(media);
  await chat.queue("one", media.save(BYTES, "a.png", "image/png"));
  await chat.flush();
  assert.equal(chat.sent.length, 0);

  failSecondSave({ directory, media });

  assert.deepEqual(files(), [NAME]);
  assert.equal(sha256(readFileSync(path(NAME))), NAME);
  chat.goOnline();
  await chat.flush();
  assert.equal(chat.sent.length, 1);
  assert.equal(chat.sent[0].content.text, "Report");
  assert.equal(chat.sent[0].media.length, 1);
  assert.ok(Buffer.from(chat.sent[0].media[0].dataBase64, "base64").equals(BYTES));
}

test("a waiting message keeps its file when the same file is saved again under a real size limit", { skip: noFileLimit }, (t) =>
  waitingMessageSurvives(t, ({ directory }) => { saveWithFileLimit(directory, BYTES); }));

test("a waiting message keeps its file when the same file is saved again on a full disk", (t) =>
  waitingMessageSurvives(t, ({ media }) => {
    const freeSpace = fullDisk(t);
    try { media.save(BYTES, "a.png", "image/png"); } catch (error) { assert.equal(error.code, "ENOSPC"); }
    freeSpace();
  }));

test("an identical saved file is kept, not rewritten, and is new again for the sweep", { skip: noFileLimit }, (t) => {
  const { directory, media, files, path, age } = world(t);
  media.save(BYTES, "a.png", "image/png");
  age(NAME, 120_000);
  const before = statSync(path(NAME));
  assert.equal(saveWithFileLimit(directory, BYTES), "saved");
  const after = statSync(path(NAME));
  assert.equal(after.ino, before.ino);
  assert.ok(after.mtimeMs > before.mtimeMs + 60_000);
  media.sweep(new Set());
  assert.deepEqual(files(), [NAME]);
  assert.ok(readFileSync(path(NAME)).equals(BYTES));
});

test("a damaged saved file is replaced, whether it is short or has the right size", async (t) => {
  const { folder, media, files, path } = world(t);
  mkdirSync(folder, { recursive: true });
  for (const damaged of [BYTES.subarray(0, 10_000), Buffer.alloc(BYTES.length, 1)]) {
    writeFileSync(path(NAME), damaged);
    const before = statSync(path(NAME)).ino;
    const file = media.save(BYTES, "a.png", "image/png");
    assert.deepEqual(files(), [NAME]);
    assert.ok(Buffer.from((await media.load("s", file)).dataBase64, "base64").equals(BYTES));
    // A new file took its place; the old one was never open for writing.
    assert.notEqual(statSync(path(NAME)).ino, before);
  }
});

test("a failed repair leaves the old file as it was", { skip: noFileLimit }, (t) => {
  const { directory, folder, files, path } = world(t);
  mkdirSync(folder, { recursive: true });
  const damaged = Buffer.alloc(50_000, 1);
  writeFileSync(path(NAME), damaged);
  assert.equal(saveWithFileLimit(directory, BYTES), "EFBIG");
  assert.deepEqual(files(), [NAME]);
  assert.ok(readFileSync(path(NAME)).equals(damaged));
});

test("a damaged file is named in the message, never sent", async (t) => {
  const { media, path } = world(t);
  const chat = await channelWith(media);
  await chat.queue("one", media.save(BYTES, "a.png", "image/png"));
  writeFileSync(path(NAME), BYTES.subarray(0, 10_000));
  chat.goOnline();
  for (let left = 5; left && !chat.sent.length; left -= 1) await chat.flush();
  assert.equal(chat.sent.length, 1);
  assert.equal(chat.sent[0].media, undefined);
  assert.equal(chat.sent[0].content.text, "Report\n\nOpen OpenClaw to see a.png.");
});

test("the sweep removes old unfinished files and keeps recent, needed and unknown ones", (t) => {
  const { media, files, path, age } = world(t);
  const needed = media.save(BYTES, "a.png", "image/png").saved;
  const unneeded = media.save(Buffer.from("old"), "b.txt", "text/plain").saved;
  const orphan = `${NAME}.123.6f1c.tmp`;
  const active = `${NAME}.456.7a2d.tmp`;
  for (const name of [orphan, active, "notes.tmp"]) writeFileSync(path(name), "part");
  for (const name of [needed, unneeded, orphan, "notes.tmp"]) age(name, 120_000);
  age(active, 30_000);
  media.sweep(new Set([needed]));
  assert.deepEqual(files(), [needed, active, "notes.tmp"].sort());
});

test("a new file that fails twice leaves nothing behind, then saves when there is room", async (t) => {
  const { media, files, path } = world(t);
  const freeSpace = fullDisk(t);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.throws(() => media.save(BYTES, "a.png", "image/png"), { code: "ENOSPC" });
    assert.equal(existsSync(path(NAME)), false);
    assert.deepEqual(files(), []);
  }
  freeSpace();
  const file = media.save(BYTES, "a.png", "image/png");
  assert.deepEqual(files(), [NAME]);
  assert.ok(Buffer.from((await media.load("s", file)).dataBase64, "base64").equals(BYTES));
});

test("a failed cleanup does not hide why the save failed", (t) => {
  const { media, path } = world(t);
  const restore = fullDisk(t, { cleanupFails: true });
  assert.throws(() => media.save(BYTES, "a.png", "image/png"), { code: "ENOSPC" });
  restore();
  assert.equal(existsSync(path(NAME)), false);
});

test("different files are saved, loaded and swept on their own", async (t) => {
  const { media, files, path, age } = world(t);
  const contents = [Buffer.from("first"), Buffer.from("second")];
  const saved = contents.map((buffer, index) => media.save(buffer, `${index}.txt`, "text/plain"));
  assert.deepEqual(files(), contents.map(sha256).sort());
  for (const [index, file] of saved.entries()) {
    assert.deepEqual(await media.load("s", file), {
      name: `${index}.txt`, mimeType: "text/plain", dataBase64: contents[index].toString("base64"),
    });
    if (process.platform !== "win32") assert.equal(statSync(path(file.saved)).mode & 0o777, 0o600);
    age(file.saved, 120_000);
  }
  media.sweep(new Set([saved[1].saved]));
  assert.deepEqual(files(), [saved[1].saved]);
});
