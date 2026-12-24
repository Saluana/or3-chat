import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createFileChannelStore,
  createMemoryChannelStore,
  createOr3Channel,
  OR3_ANSWER_DEADLINE_MS,
  OR3_OUTCOME_NOTICES,
  or3ChannelSessionKey,
  validateOr3ChannelConfig,
} from "@or3/openclaw/channel";

function setup(t, { transport, store } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "or3-plugin-channel-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "queue.json");
  const sessions = new Map();
  const dispatches = [];
  const delivered = [];
  const openclaw = {
    resolveSessionKey: async ({ agentId, bindingId, conversationId }) =>
      or3ChannelSessionKey(agentId, bindingId, conversationId),
    transcript: {
      has: async (key, eventId) => (sessions.get(key) ?? []).some((entry) => entry.eventId === eventId),
      append: async (key, entry) => sessions.set(key, [...(sessions.get(key) ?? []), entry]),
    },
    dispatch: async (params) => {
      dispatches.push({ params, context: [...(sessions.get(params.sessionKey) ?? [])] });
      return { runId: "run-1" };
    },
  };
  const acknowledge = {
    deliver: async (envelope) => {
      delivered.push(envelope);
      return { eventId: envelope.eventId, status: "persisted" };
    },
  };
  const start = (override) =>
    createOr3Channel({
      config: { agentId: "main", sessionMode: "per-conversation" },
      identity: { pluginId: "or3-channel", instanceId: "mac" },
      store: store ?? createFileChannelStore(path),
      openclaw,
      transport: override ?? transport ?? acknowledge,
      now: () => 1_000,
    });
  return { path, sessions, dispatches, delivered, openclaw, start };
}

const credential = { bindingId: "chb_1", token: "or3ch.chb_1.secret", authorizationGeneration: 1 };
const briefing = (conversationId, text, extra = {}) => ({
  jobId: "morning",
  runId: "run-2026-12-22",
  text,
  announce: { channel: "or3", agentId: "main", conversationId },
  ...extra,
});
const reply = (conversationId, eventId, extra = {}) => ({
  bindingId: "chb_1",
  requestId: "req-1",
  conversationId,
  replyTargetEventId: eventId,
  remoteSessionKey: or3ChannelSessionKey("main", "chb_1", conversationId),
  authorizationGeneration: 1,
  text: "Which invoice is oldest?",
  ...extra,
});

test("requires explicit per-conversation isolation and an explicit agent", () => {
  for (const sessionMode of [undefined, "shared", "main", "per-peer", "per-channel-peer"]) {
    assert.throws(
      () => validateOr3ChannelConfig({ agentId: "main", sessionMode }),
      (error) => error.code === "incompatible_session_isolation" && /per-conversation/.test(error.remediation),
    );
  }
  assert.throws(() => validateOr3ChannelConfig({ sessionMode: "per-conversation" }), { code: "invalid_config" });
  assert.notEqual(
    or3ChannelSessionKey("main", "chb_1", "north"),
    or3ChannelSessionKey("main", "chb_1", "pine"),
  );
});

test("persists before sending and retries the same event ID after a restart", async (t) => {
  const world = setup(t);
  const attempts = [];
  const failing = world.start({
    deliver: async (envelope) => {
      attempts.push(envelope.eventId);
      assert.equal(createFileChannelStore(world.path).read().outbound[0].eventId, envelope.eventId);
      throw new Error("offline");
    },
  });
  await failing.applyCredential(credential);
  const queued = await failing.enqueueBriefing(briefing("north", "Invoice #NB-1042"));
  assert.deepEqual(await failing.enqueueBriefing(briefing("north", "Invoice #NB-1042")), queued);
  await assert.rejects(
    failing.enqueueBriefing(briefing("north", "different", { eventId: queued.eventId })),
    { code: "event_id_conflict" },
  );
  assert.deepEqual(await failing.flush(), { delivered: 0, pending: 1 });
  assert.equal(world.sessions.size, 0, "an unacknowledged briefing is not recorded");

  const restarted = world.start();
  assert.deepEqual(await restarted.flush(), { delivered: 1, pending: 0 });
  await restarted.flush();
  assert.equal(world.delivered.length, 1);
  assert.equal(world.delivered[0].eventId, attempts[0]);
  assert.equal([...world.sessions.values()][0].length, 1);
  assert.equal(statSync(world.path).mode & 0o777, 0o600);
});

test("refuses implicit, foreign-agent and other-channel destinations", async (t) => {
  const channel = setup(t).start();
  await assert.rejects(channel.enqueueBriefing(briefing("north", "x")), { code: "not_connected" });
  await channel.applyCredential(credential);
  for (const announce of [
    undefined,
    "last",
    { channel: "or3", agentId: "main" },
    { channel: "or3", agentId: "other", conversationId: "north" },
    { channel: "telegram", agentId: "main", conversationId: "north" },
  ]) {
    await assert.rejects(channel.enqueueBriefing({ jobId: "j", text: "x", announce }), {
      code: "invalid_destination",
    });
  }
  assert.deepEqual(channel.pending(), []);
});

test("records the briefing in its own session before the follow-up runs, once", async (t) => {
  const world = setup(t);
  const channel = world.start({ deliver: async () => Promise.reject(new Error("ack lost")) });
  await channel.applyCredential(credential);
  const north = await channel.enqueueBriefing(briefing("north", "Invoice #NB-1042"));
  await channel.enqueueBriefing(briefing("pine", "Invoice #PS-8811"));
  await channel.flush();

  assert.deepEqual(await channel.deliverReply(reply("north", north.eventId)), { status: "accepted" });
  const [{ params, context }] = world.dispatches;
  assert.deepEqual(context.map((entry) => entry.text), ["Invoice #NB-1042"]);
  assert.deepEqual(params, {
    sessionKey: or3ChannelSessionKey("main", "chb_1", "north"),
    message: "Which invoice is oldest?",
    deliver: false,
    idempotencyKey: "req-1",
    suppressCommandInterpretation: true,
  });

  const restarted = world.start();
  assert.deepEqual(await restarted.deliverReply(reply("north", north.eventId)), { status: "accepted" });
  assert.deepEqual(await restarted.lookupReply("chb_1", "req-1"), { status: "accepted" });
  assert.deepEqual(await restarted.lookupReply("chb_1", "never"), { status: "unknown" });
  await restarted.flush();
  await restarted.applyCredential({ ...credential, bindingId: "chb_2" });
  assert.deepEqual(await restarted.lookupReply("chb_2", "req-1"), { status: "unknown" });
  assert.equal(world.dispatches.length, 1);
  assert.equal(world.sessions.get(params.sessionKey).length, 1);
});

test("refuses cross-conversation, stale, revoked and command replies without dispatching", async (t) => {
  const world = setup(t);
  const channel = world.start();
  await channel.applyCredential(credential);
  const north = await channel.enqueueBriefing(briefing("north", "Invoice #NB-1042"));
  await channel.flush();
  const cases = [
    [reply("pine", north.eventId), "destination_mismatch"],
    [reply("north", north.eventId, { remoteSessionKey: "agent:main:main" }), "destination_mismatch"],
    [reply("north", north.eventId, { authorizationGeneration: 0 }), "stale_authorization"],
    [reply("north", north.eventId, { bindingId: "chb_2" }), "unauthorized"],
    [reply("north", north.eventId, { text: "approve a1 allow-always" }), "privileged_command_blocked"],
  ];
  for (const [value, code] of cases) {
    assert.deepEqual(await channel.deliverReply(value), { status: "rejected", code });
  }
  assert.equal(world.dispatches.length, 0);
});

test("never dispatches a request twice when the outcome is unknown", async (t) => {
  const world = setup(t);
  let calls = 0;
  world.openclaw.dispatch = async () => {
    calls += 1;
    throw new Error("closed");
  };
  const channel = world.start();
  await channel.applyCredential(credential);
  const north = await channel.enqueueBriefing(briefing("north", "Invoice #NB-1042"));
  await channel.flush();
  const value = reply("north", north.eventId);
  const results = await Promise.all([channel.deliverReply(value), channel.deliverReply(value)]);
  assert.deepEqual(results, [{ status: "uncertain" }, { status: "uncertain" }]);
  assert.deepEqual(await world.start().deliverReply(value), { status: "uncertain" });
  assert.equal(calls, 1);
});

test("a permanent refusal is kept and not retried; a bad credential blocks the queue", async (t) => {
  const world = setup(t);
  let status = 401;
  let calls = 0;
  const channel = world.start({
    deliver: async () => {
      calls += 1;
      throw Object.assign(new Error("no"), { status, code: "refused" });
    },
  });
  await channel.applyCredential(credential);
  await channel.enqueueBriefing(briefing("north", "one"));
  await channel.enqueueBriefing(briefing("pine", "two"));
  assert.deepEqual(await channel.flush(), { delivered: 0, pending: 2 });
  assert.equal(calls, 1);
  status = 409;
  await channel.flush();
  await channel.flush();
  assert.equal(calls, 3);
  assert.deepEqual(channel.pending().map((entry) => entry.status), ["rejected", "rejected"]);
});

test("a corrupt queue file stops the channel instead of resetting it", async (t) => {
  const world = setup(t);
  writeFileSync(world.path, "{broken");
  assert.throws(() => createFileChannelStore(world.path).read(), SyntaxError);
});

test("refuses to start without OpenClaw's session resolver", (t) => {
  const world = setup(t);
  delete world.openclaw.resolveSessionKey;
  assert.throws(() => world.start(), { code: "incompatible_session_isolation" });
});

test("a scheduled delivery needs a stable run ID, and a retry never becomes a second message", async (t) => {
  const world = setup(t);
  const channel = world.start();
  await channel.applyCredential(credential);
  const announce = { channel: "or3", agentId: "main", conversationId: "north" };
  await assert.rejects(channel.enqueueBriefing({ jobId: "morning", text: "x", announce }), { code: "invalid_request" });
  const first = await channel.enqueueBriefing({ jobId: "morning", runId: "7", text: "x", announce, timestamp: 1 });
  assert.equal(
    (await channel.enqueueBriefing({ jobId: "morning", runId: "7", text: "x", announce, timestamp: 2 })).eventId,
    first.eventId,
  );
  assert.equal(channel.pending().length, 1);
});

test("acknowledged items leave the queue but still de-duplicate and can be answered", async (t) => {
  const world = setup(t);
  const channel = world.start();
  await channel.applyCredential(credential);
  const north = await channel.enqueueBriefing(briefing("north", "Invoice #NB-1042"));
  await channel.flush();
  const state = createFileChannelStore(world.path).read();
  assert.deepEqual(state.outbound, []);
  assert.doesNotMatch(JSON.stringify(state.history), /NB-1042/, "history keeps no message text");
  assert.deepEqual(await channel.enqueueBriefing(briefing("north", "Invoice #NB-1042")), {
    eventId: north.eventId,
    status: "delivered",
  });
  await assert.rejects(channel.enqueueBriefing(briefing("north", "changed")), { code: "event_id_conflict" });
  assert.deepEqual(await channel.deliverReply(reply("north", north.eventId)), { status: "accepted" });
  assert.equal(world.delivered.length, 1);
});

test("the dedup history is bounded and keeps the newest delivery of each chat", async (t) => {
  const world = setup(t);
  const store = createMemoryChannelStore();
  const channel = createOr3Channel({
    config: { agentId: "main", sessionMode: "per-conversation" },
    identity: { pluginId: "or3-channel", instanceId: "mac" },
    store,
    openclaw: world.openclaw,
    transport: { deliver: async (envelope) => ({ eventId: envelope.eventId, status: "persisted" }) },
  });
  await channel.applyCredential(credential);
  await channel.enqueueBriefing(briefing("quiet", "old but the newest here", { eventId: "quiet-1" }));
  await channel.flush();
  const state = store.read();
  state.history.push(
    ...Array.from({ length: 2_100 }, (_, index) => ({ eventId: `e${index}`, conversationId: "busy", fingerprint: "" })),
  );
  store.write(state);
  await channel.flush();
  const { history } = store.read();
  assert.equal(history.length, 2_000);
  assert.ok(history.some((item) => item.eventId === "quiet-1"));
  assert.equal(history.at(-1).eventId, "e2099");
});

test("the scheduler backs off exponentially; an explicit flush sends now", async (t) => {
  const world = setup(t);
  let clock = 1_000;
  let calls = 0;
  const channel = createOr3Channel({
    config: { agentId: "main", sessionMode: "per-conversation" },
    identity: { pluginId: "or3-channel", instanceId: "mac" },
    store: createMemoryChannelStore(),
    openclaw: world.openclaw,
    transport: {
      deliver: async () => {
        calls += 1;
        throw new Error("offline");
      },
    },
    now: () => clock,
  });
  await channel.applyCredential(credential);
  await channel.enqueueBriefing(briefing("north", "x"));
  for (const [advance, expected] of [[0, 1], [999, 1], [1, 2], [1_999, 2], [1, 3], [3_999, 3], [1, 4]]) {
    clock += advance;
    await channel.flushDue();
    assert.equal(calls, expected);
  }
  await channel.flush();
  assert.equal(calls, 5);
  assert.equal((await channel.diagnostics()).lastError, "connector_unreachable");
});

test("the agent's answer goes back to the request that asked, also when the owner wrote first", async (t) => {
  const world = setup(t);
  let release;
  world.openclaw.awaitReply = () => new Promise((resolve) => (release = resolve));
  const channel = world.start();
  await channel.applyCredential(credential);
  const first = reply("fresh", undefined, { replyTargetEventId: undefined, text: "Hello there" });
  assert.deepEqual(await channel.deliverReply(first), { status: "accepted" });
  assert.equal(world.dispatches[0].params.sessionKey, or3ChannelSessionKey("main", "chb_1", "fresh"));
  await new Promise((resolve) => setImmediate(resolve));
  release("Hi!");
  await new Promise((resolve) => setImmediate(resolve));
  await channel.flush();
  assert.equal(world.delivered.length, 1);
  assert.equal(world.delivered[0].replyToRequestId, "req-1");
  assert.equal(world.delivered[0].conversationId, "fresh");
  assert.equal(world.delivered[0].content.text, "Hi!");
});

test("an answer still owed is collected after a restart", async (t) => {
  const world = setup(t);
  world.openclaw.awaitReply = async () => {
    throw new Error("gateway restarting");
  };
  const channel = world.start();
  await channel.applyCredential(credential);
  await channel.deliverReply(reply("fresh", undefined, { replyTargetEventId: undefined }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(world.delivered.length, 0);
  world.openclaw.awaitReply = async () => "Recovered";
  const restarted = world.start();
  await restarted.resumeAnswers();
  await restarted.resumeAnswers();
  assert.deepEqual(world.delivered.map((envelope) => envelope.content.text), ["Recovered"]);
});

test("work OpenClaw picks up again after a restart answers the request that is still open", async (t) => {
  const world = setup(t);
  world.openclaw.awaitReply = () => new Promise(() => {});
  const channel = world.start();
  await channel.applyCredential(credential);
  await channel.deliverReply(reply("fresh", undefined, { replyTargetEventId: undefined }));
  await channel.enqueueBriefing(briefing("fresh", "A reminder", { eventId: "before" }));
  const restarted = world.start();
  void restarted.resumeAnswers();
  await restarted.enqueueBriefing(briefing("elsewhere", "Another chat", { eventId: "other" }));
  const answer = briefing("fresh", "Carried on, done", { eventId: "resumed" });
  await restarted.enqueueBriefing(answer);
  assert.equal((await restarted.enqueueBriefing(answer)).status, "pending");
  await restarted.enqueueBriefing(briefing("fresh", "A later reminder", { eventId: "later" }));
  await restarted.flush();
  assert.deepEqual(world.delivered.map(({ content, replyToRequestId }) => [content.text, replyToRequestId]), [
    ["A reminder", undefined], ["Another chat", undefined], ["Carried on, done", "req-1"], ["A later reminder", undefined],
  ]);
  assert.deepEqual(await restarted.stopReply({ bindingId: "chb_1", requestId: "req-1" }), { status: "not_running" });
});

test("an answer to a closed request is still delivered, as a new message, and noted", async (t) => {
  const world = setup(t);
  const sent = [];
  const channel = world.start({
    deliver: async (envelope) => {
      sent.push(envelope);
      if (envelope.replyToRequestId) {
        throw Object.assign(new Error("no"), { status: 409, code: "reply_correlation_rejected" });
      }
      return { eventId: envelope.eventId, status: "persisted" };
    },
  });
  await channel.applyCredential(credential);
  await channel.enqueueAnswer(briefing("north", "Done", { eventId: "a1", replyToRequestId: "gone" }));
  assert.deepEqual(await channel.flush(), { delivered: 1, pending: 0 });
  assert.equal(sent.length, 2);
  assert.equal("replyToRequestId" in sent[1], false);
  assert.deepEqual((await channel.diagnostics()).rejected, [
    { eventId: "a1", conversationId: "north", code: "reply_correlation_rejected" },
  ]);
});

test("refused deliveries and replaced connections show up in diagnostics", async (t) => {
  const world = setup(t);
  const statuses = [];
  const channel = createOr3Channel({
    config: { agentId: "main", sessionMode: "per-conversation" },
    identity: { pluginId: "or3-channel", instanceId: "mac" },
    store: createMemoryChannelStore(),
    openclaw: world.openclaw,
    transport: {
      deliver: async () => {
        throw Object.assign(new Error("no"), { status: 409, code: "event_id_conflict" });
      },
    },
    onStatus: (status) => statuses.push(status),
  });
  await channel.applyCredential(credential);
  await channel.enqueueBriefing(briefing("north", "one"));
  await channel.flush();
  assert.equal(statuses.at(-1).lastError, "event_id_conflict");
  await channel.enqueueBriefing(briefing("pine", "two"));
  await channel.applyCredential({ ...credential, bindingId: "chb_2" });
  assert.deepEqual(
    (await channel.diagnostics()).rejected.map((item) => item.code),
    ["event_id_conflict", "binding_replaced"],
  );
});

const settled = async (check) => {
  for (let turn = 0; turn < 100 && !check(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

test("a run that ends without text tells its request so, exactly once", async (t) => {
  for (const [result, turnOutcome] of [
    [undefined, "completed_no_reply"],
    ["  \n", "completed_no_reply"],
    [{ turnOutcome: "outcome_unknown" }, "outcome_unknown"],
  ]) {
    const world = setup(t);
    world.openclaw.awaitReply = async () => result;
    const channel = world.start();
    await channel.applyCredential(credential);
    await channel.deliverReply(reply("fresh", undefined, { replyTargetEventId: undefined }));
    await settled(() => world.delivered.length);
    await channel.resumeAnswers();
    assert.equal(world.delivered.length, 1);
    const [notice] = world.delivered;
    assert.deepEqual(
      [notice.eventId, notice.replyToRequestId, notice.turnOutcome, notice.content.text],
      [`or3-${turnOutcome}-req-1`, "req-1", turnOutcome, OR3_OUTCOME_NOTICES[turnOutcome]],
    );
  }
});

test("a failing answer check gives up at the deadline, which a restart does not extend", async (t) => {
  const world = setup(t);
  let clock = 1_000;
  const deadlines = [];
  world.openclaw.awaitReply = async ({ deadlineAt }) => {
    deadlines.push(deadlineAt);
    throw new Error("gateway restarting");
  };
  const start = () =>
    createOr3Channel({
      config: { agentId: "main", sessionMode: "per-conversation" },
      identity: { pluginId: "or3-channel", instanceId: "mac" },
      store: createFileChannelStore(world.path),
      openclaw: world.openclaw,
      transport: {
        deliver: async (envelope) => {
          world.delivered.push(envelope);
          return { eventId: envelope.eventId, status: "persisted" };
        },
      },
      now: () => clock,
    });
  const channel = start();
  await channel.applyCredential(credential);
  await channel.deliverReply(reply("fresh", undefined, { replyTargetEventId: undefined }));
  await settled(() => deadlines.length);
  clock += OR3_ANSWER_DEADLINE_MS - 1;
  await start().resumeAnswers();
  assert.equal(world.delivered.length, 0, "before the deadline it is asked again");
  clock += 1;
  const restarted = start();
  await restarted.resumeAnswers();
  await restarted.resumeAnswers();
  assert.deepEqual(deadlines, Array(3).fill(1_000 + OR3_ANSWER_DEADLINE_MS));
  assert.deepEqual(world.delivered.map((envelope) => envelope.turnOutcome), ["outcome_unknown"]);
  assert.doesNotMatch(createFileChannelStore(world.path).read().replies[JSON.stringify(["chb_1", "req-1"])].answer, /awaiting/);
});

test("an outcome notice for a closed request is dropped, never posted as a new message", async (t) => {
  const world = setup(t);
  const sent = [];
  world.openclaw.awaitReply = async () => undefined;
  const channel = world.start({
    deliver: async (envelope) => {
      sent.push(envelope);
      throw Object.assign(new Error("no"), { status: 409, code: "reply_correlation_rejected" });
    },
  });
  await channel.applyCredential(credential);
  await channel.deliverReply(reply("fresh", undefined, { replyTargetEventId: undefined }));
  await settled(() => sent.length);
  await channel.flush();
  assert.equal(sent.length, 1);
  assert.deepEqual(channel.pending().map((entry) => entry.status), ["rejected"]);
});
