import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFileChannelStore, createOr3Channel, or3ChannelSessionKey } from "@or3/openclaw/channel";
import { createOr3Media } from "../src/media.js";

const bytesOf = (index) => Buffer.from([index, 0, 255, 13, 10, 128, 7]);
const FALLBACK = /Open OpenClaw to see file-0\.png/;

/**
 * A real queue file, real staged files and a clock the test moves. Each step is
 * one retry: "offline" or "online" says whether the connector answers, "reconnect"
 * is the connector coming back, and a trailing "!" makes the first file unreadable.
 */
async function setup(t, { artifact = false, files = 1 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "or3-media-budget-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const queue = join(directory, "queue.json");
  const origin = "http://127.0.0.1:18789";
  let clock = Date.now();
  let online = false;
  let failing = false;
  let refuseNext;
  const sent = [];

  const real = createOr3Media({
    directory,
    origin: () => origin,
    now: () => clock,
    request: async (_method, { artifactId }) => ({ url: `/artifacts/${artifactId}` }),
    fetch: async (url) => {
      const index = Number(url.pathname.split("/").at(-1));
      return failing && index === 0
        ? new Response("unavailable", { status: 503 })
        : new Response(bytesOf(index));
    },
  });
  const media = {
    sweep: real.sweep,
    load: async (sessionKey, file) => {
      if (failing && file.saved && file.name === "file-0.png") {
        throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      }
      return real.load(sessionKey, file);
    },
  };
  const start = () =>
    createOr3Channel({
      config: { agentId: "main", sessionMode: "per-conversation" },
      identity: { pluginId: "or3-channel", instanceId: "mac" },
      store: createFileChannelStore(queue),
      now: () => clock,
      openclaw: {
        media,
        resolveSessionKey: async ({ agentId, bindingId, conversationId }) =>
          or3ChannelSessionKey(agentId, bindingId, conversationId),
        transcript: { has: async () => true, append: async () => {} },
        dispatch: async () => ({ runId: "run-1" }),
      },
      transport: {
        deliver: async (envelope) => {
          if (!online) throw Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
          if (refuseNext) {
            const refusal = refuseNext;
            refuseNext = undefined;
            throw refusal();
          }
          sent.push(envelope);
          return { eventId: envelope.eventId, status: "persisted" };
        },
      },
    });

  let channel = start();
  await channel.setCallbackOrigin("http://127.0.0.1:9", ["media"]);
  await channel.applyCredential({ bindingId: "chb_1", token: "or3ch.chb_1.secret", authorizationGeneration: 1 });
  const attached = Array.from({ length: files }, (_, index) => {
    const name = `file-${index}.png`;
    return artifact
      ? { artifactId: String(index), name, mimeType: "image/png", sizeBytes: 7 }
      : real.save(bytesOf(index), name, "image/png");
  });
  const staged = attached.filter((file) => file.saved).map((file) => join(directory, "files", file.saved));
  // Older than the sweep's 60 s grace period, so only the queue entry protects them.
  for (const path of staged) utimesSync(path, 1, 1);

  const message = {
    eventId: "event-1",
    text: "Here is the chart.",
    media: attached,
    announce: { channel: "or3", agentId: "main", conversationId: "north" },
  };
  if (artifact) await channel.enqueueAnswer({ ...message, replyToRequestId: "req-1" });
  else await channel.enqueueBriefing(message);

  const stored = () => JSON.parse(readFileSync(queue, "utf8")).outbound[0];
  return {
    sent,
    staged,
    stored,
    setFailing: (value) => { failing = value; },
    refuseOnce: (refusal) => { refuseNext = refusal; },
    seed(patch) {
      const state = JSON.parse(readFileSync(queue, "utf8"));
      Object.assign(state.outbound[0], patch);
      writeFileSync(queue, JSON.stringify(state));
      channel = start();
    },
    async run(...steps) {
      for (const step of steps) {
        failing = step.endsWith("!");
        online = !step.startsWith("offline");
        if (step.startsWith("reconnect")) await channel.flushAfterReconnect();
        else {
          clock = Math.max(clock, stored().nextAttemptAt);
          await channel.flushDue();
        }
      }
    },
    assertWaiting() {
      assert.equal(sent.length, 0);
      assert.equal(stored().media?.length, files, "the queued message keeps its files");
      for (const path of staged) assert.ok(existsSync(path), "the staged copy is kept");
    },
    assertDelivered() {
      assert.equal(sent.length, 1);
      assert.equal(sent[0].content.text, "Here is the chart.");
      assert.deepEqual(
        sent[0].media,
        Array.from({ length: files }, (_, index) => ({
          name: `file-${index}.png`,
          mimeType: "image/png",
          dataBase64: bytesOf(index).toString("base64"),
        })),
      );
      for (const path of staged) assert.equal(existsSync(path), false, "the staged copy is swept after delivery");
    },
  };
}

for (const artifact of [false, true]) {
  const kind = artifact ? "an agent artifact answering 503" : "a staged file failing with EIO";

  test(`${kind} while offline after two offline retries is delivered on reconnect`, async (t) => {
    const world = await setup(t, { artifact });
    await world.run("offline", "offline", "offline!");
    world.assertWaiting();
    await world.run("reconnect");
    world.assertDelivered();
  });

  test(`${kind} on a timer retry after two offline retries is delivered on the next one`, async (t) => {
    const world = await setup(t, { artifact });
    await world.run("offline", "offline", "online!");
    world.assertWaiting();
    await world.run("online");
    world.assertDelivered();
  });
}

test("isolated media failures separated by successful loads never add up", async (t) => {
  const world = await setup(t);
  await world.run("offline!");
  assert.equal(world.stored().mediaAttempts, 1);
  await world.run("offline");
  assert.equal(world.stored().mediaAttempts, undefined, "a successful load clears the count");
  await world.run("offline", "offline!", "offline", "offline", "offline!", "offline");
  world.assertWaiting();
  await world.run("reconnect");
  world.assertDelivered();
});

test("a reconnect gives files a fresh budget", async (t) => {
  const world = await setup(t);
  await world.run("offline!", "offline!", "reconnect!");
  world.assertWaiting();
  await world.run("online");
  world.assertDelivered();
});

test("a queue entry from an older version survives one media failure", async (t) => {
  const world = await setup(t);
  world.seed({ attempts: 9 });
  assert.equal(Object.hasOwn(world.stored(), "mediaAttempts"), false);
  await world.run("online!");
  world.assertWaiting();
  assert.equal(world.stored().attempts, 10, "the delivery backoff still grows by one");
  await world.run("online");
  world.assertDelivered();
});

test("one unreadable file among several delays the message without losing any", async (t) => {
  const world = await setup(t, { files: 3 });
  await world.run("offline", "offline", "online!");
  world.assertWaiting();
  await world.run("online");
  world.assertDelivered();
});

test("two media failures in a row after offline retries still recover", async (t) => {
  const world = await setup(t);
  await world.run("offline", "offline", "online!", "online!");
  world.assertWaiting();
  await world.run("online");
  world.assertDelivered();
});

test("a load that succeeds clears the count for a resend in the same flush", async (t) => {
  const world = await setup(t, { artifact: true });
  await world.run("online!", "online!");
  // The request has closed: the answer is loaded again and resent on its own.
  world.refuseOnce(() => {
    world.setFailing(true);
    return Object.assign(new Error("closed"), { status: 409, code: "reply_correlation_rejected" });
  });
  await world.run("online");
  world.assertWaiting();
  await world.run("online");
  world.assertDelivered();
});

test("control: one media failure without offline retries is delivered", async (t) => {
  const world = await setup(t);
  await world.run("online!");
  world.assertWaiting();
  await world.run("online");
  world.assertDelivered();
});

test("control: two offline retries without a media failure are delivered", async (t) => {
  const world = await setup(t);
  await world.run("offline", "offline");
  world.assertWaiting();
  await world.run("online");
  world.assertDelivered();
});

test("control: two media failures then success are delivered", async (t) => {
  const world = await setup(t);
  await world.run("online!", "online!");
  world.assertWaiting();
  await world.run("online");
  world.assertDelivered();
});

for (const offline of [[], ["offline", "offline"]]) {
  test(`three media failures in a row after ${offline.length} offline retries send the text alone`, async (t) => {
    const world = await setup(t);
    await world.run(...offline, "online!", "online!");
    world.assertWaiting();
    await world.run("online!");
    assert.equal(world.sent.length, 1);
    assert.equal(world.sent[0].media, undefined);
    assert.match(world.sent[0].content.text, FALLBACK);
    assert.equal(existsSync(world.staged[0]), false, "a file nothing needs is swept");
  });
}
