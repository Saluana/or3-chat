import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMemoryChannelStore, createOr3Channel, or3ChannelSessionKey } from "../src/channel-contract.js";
import { createGatewayOpenClaw } from "../src/channel-plugin.js";
import { createCommandPolicy } from "../src/commands.js";
import { createOr3Live } from "../src/live.js";
import { createOr3Media } from "../src/media.js";
import { createOr3Questions } from "../src/approvals.js";

const COMMANDS = [
  { source: "native", name: "status", textAliases: ["/status"], description: "Show current status." },
  { source: "native", name: "think", textAliases: ["/think", "/t"], args: [{ name: "level" }] },
  { source: "native", name: "model", textAliases: ["/model"], args: [{ name: "model" }] },
  { source: "native", name: "exec", textAliases: ["/exec"] },
  { source: "native", name: "voice-mode", textAliases: ["/voice-mode"] },
  { source: "skill", name: "weather", textAliases: ["/weather"], description: "Forecasts" },
  { source: "skill", name: "voice-mode", textAliases: ["/voice-mode"] },
  { source: "plugin", name: "phone", textAliases: ["/phone"] },
];

test("follows one run: text, thinking, steps, and nothing from other runs", async () => {
  const live = createOr3Live({ now: () => 7, settleMs: 1, waitMs: 20 });
  live.open("r1");
  const event = (stream, data, runId = "r1") => live.handle({ runId, stream, data });
  event("assistant", { text: "theirs", itemId: "a" }, "r2");
  event("thinking", { text: "Hmm", delta: "Hmm", itemId: "t" });
  event("assistant", { text: "Let me", delta: "Let me", itemId: "a" });
  event("assistant", { text: "Let me look.", delta: " look.", itemId: "a" });
  event("item", { toolCallId: "c1", name: "exec", title: "Exec", meta: "print\n text", phase: "start", status: "running" });
  event("item", { toolCallId: "c1", name: "exec", title: "Exec", meta: "print\n text", phase: "update", status: "running" });
  event("item", { toolCallId: "q1", name: "ask_user", title: "Ask User", phase: "start" });
  event("item", { toolCallId: "c1", name: "exec", title: "Exec", phase: "end", status: "blocked" });
  event("assistant", { text: "Checking the log.", phase: "commentary", itemId: "n" });
  event("assistant", { text: "Done.", itemId: "b" });
  live.usage("r1", 10, 100);
  const first = await live.read("r1", 0);
  assert.deepEqual(first.events.map(({ type, delta, status, title }) => [type, delta ?? status, title].filter(Boolean)), [
    ["thinking", "Hmm"], ["text", "Let me look."], ["tool", "running", "Exec: print text"], ["tool", "failed", "Exec"],
    ["text", "\n\nDone."], ["usage"],
  ]);
  // A lost response is read again unchanged, even when more was written meanwhile.
  event("assistant", { text: "Done. Really.", itemId: "b" });
  const again = await live.read("r1", 0);
  assert.deepEqual(again.events.slice(0, -1), first.events);
  assert.deepEqual((await live.read("r1", first.seq)).events.map(({ delta }) => delta), [" Really."]);
  assert.deepEqual(await live.read("r1", again.seq), { events: [], seq: again.seq, done: false, known: true });
  const waiting = live.read("r1", again.seq);
  live.finish("r1");
  assert.equal((await waiting).done, true);
  assert.equal((await live.read("nope", 0)).known, false);
});

test("commentary alone never creates a thinking block or displaces the final answer", async () => {
  const live = createOr3Live({ settleMs: 1, waitMs: 20 });
  live.open("r1");
  live.handle({ runId: "r1", stream: "assistant", data: { phase: "commentary", text: "Looking now." } });
  live.handle({ runId: "r1", stream: "assistant", data: { phase: "final_answer", text: "Found it." } });
  live.finish("r1");
  const { events } = await live.read("r1", 0);
  assert.deepEqual(events.map(({ type, delta }) => [type, delta]), [["text", "Found it."]]);
});

test("runs everyday commands and skills, and refuses the rest of what OpenClaw knows", () => {
  const policy = createCommandPolicy(COMMANDS);
  assert.deepEqual(policy.menu.map(({ name }) => name), ["status", "model", "think", "weather"]);
  assert.equal(policy.menu[2].hint, "[level]");
  const expected = {
    run: ["/status", "/t high", "/ status", "/STATUS", "/weather in /tmp", "/think high /status"],
    refuse: ["/exec security=full", "/phone arm", "/voice-mode on", "/think high /exec ask=off", "/status\n/phone arm"],
    text: ["/nonsense", "/nonsense /exec", "/etc/hosts is odd"],
  };
  for (const [verdict, texts] of Object.entries(expected)) {
    for (const text of texts) assert.equal(policy.check(text), verdict, text);
  }
});

function gateway(overrides = {}) {
  const calls = [];
  const history = [];
  const request = async (method, params, scopes) => {
    calls.push({ method, params, scopes });
    if (overrides[method]) return overrides[method](params);
    if (method === "sessions.create") return { key: params.key };
    if (method === "commands.list") return { commands: COMMANDS };
    if (method === "chat.history") return { messages: history };
    if (method === "agent.wait") return { status: "ok" };
    if (method === "chat.send") return { runId: params.idempotencyKey };
    if (method === "sessions.describe") return { session: null };
    return {};
  };
  return { calls, history, request };
}

const credential = { bindingId: "chb_1", token: "t", authorizationGeneration: 1 };
const reply = (requestId, text, extra = {}) => ({
  bindingId: "chb_1", requestId, conversationId: "north", authorizationGeneration: 1,
  remoteSessionKey: or3ChannelSessionKey("main", "chb_1", "north"), text, ...extra,
});

async function channelWith({ request, ...options }, { features = ["media"], openclaw = {} } = {}) {
  const sent = [];
  const store = createMemoryChannelStore();
  const channel = createOr3Channel({
    config: { agentId: "main", sessionMode: "per-conversation" },
    identity: { pluginId: "or3-runs", instanceId: "mac" },
    store,
    openclaw: { ...createGatewayOpenClaw({ request, lateChecks: 0, ...options }), ...openclaw },
    transport: { deliver: async (envelope) => {
      sent.push(envelope);
      return { eventId: envelope.eventId, status: "persisted" };
    } },
  });
  await channel.setCallbackOrigin("http://127.0.0.1:9", features);
  await channel.applyCredential(credential);
  return { channel, sent, store };
}
const until = async (test) => {
  for (let left = 200; left && !test(); left -= 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(test());
};

test("only a listed command is parsed by OpenClaw, and without the right to administer", async () => {
  const world = gateway();
  const { channel } = await channelWith(world);
  const last = () => world.calls.findLast(({ method }) => method === "chat.send");
  assert.deepEqual(await channel.deliverReply(reply("a", "/status")), { status: "accepted" });
  assert.deepEqual([last().scopes, last().params.suppressCommandInterpretation], [["operator.write"], undefined]);
  for (const [id, text] of [["b", "what does /exec do?"], ["c", "/nonsense"], ["d", "hi\n/think high"]]) {
    await channel.deliverReply(reply(id, text));
    assert.deepEqual([last().params.message, last().params.suppressCommandInterpretation], [text, true]);
  }
  const before = world.calls.filter(({ method }) => method === "chat.send").length;
  for (const [id, text] of [["e", "/phone arm"], ["f", "/exec ask=off"], ["g", "/status /approve x"], ["h", "! ls"]]) {
    assert.deepEqual(await channel.deliverReply(reply(id, text)), { status: "rejected", code: "privileged_command_blocked" }, text);
  }
  assert.equal(world.calls.filter(({ method }) => method === "chat.send").length, before);

  const broken = await channelWith(gateway({ "commands.list": () => { throw new Error("down"); } }));
  assert.deepEqual(await broken.channel.deliverReply(reply("a", "/status")), { status: "rejected", code: "agent_rejected" });
});

test("a stopped request sends no answer; one that had finished still does", async () => {
  let aborted = true;
  let release;
  const world = gateway({
    "agent.wait": () => new Promise((resolve) => { release = () => resolve({ status: "ok" }); }),
    "chat.abort": () => ({ aborted }),
  });
  const { channel, sent } = await channelWith(world);
  await channel.deliverReply(reply("a", "one"));
  world.history.push({ role: "user", idempotencyKey: "a:user" }, { role: "assistant", content: "half" });
  await until(() => release);
  assert.deepEqual(await channel.stopReply({ bindingId: "chb_1", requestId: "a" }), { status: "stopped" });
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(sent, []);
  assert.deepEqual(await channel.stopReply({ bindingId: "chb_1", requestId: "a" }), { status: "not_running" });

  aborted = false;
  release = undefined;
  await channel.deliverReply(reply("b", "two"));
  world.history.push({ role: "user", idempotencyKey: "b:user" }, { role: "assistant", content: "whole" });
  await until(() => release);
  assert.deepEqual(await channel.stopReply({ bindingId: "chb_1", requestId: "b" }), { status: "not_running" });
  release();
  await until(() => sent.length);
  assert.equal(sent[0].content.text, "whole");
  assert.deepEqual(await channel.stopReply({ bindingId: "other", requestId: "b" }), { status: "not_running" });
});

test("settings read a new chat without creating it, and change only offered choices", async () => {
  let session = null;
  const levels = [{ id: "off", label: "off" }, { id: "high", label: "high" }];
  const world = gateway({
    "models.list": () => ({ models: [
      { provider: "p", id: "a", name: "Alpha", tags: ["default"], thinkingLevels: levels, thinkingDefault: "high" },
      { provider: "p", id: "b", name: "Beta" },
      { provider: "p", id: "c", name: "Gone", available: false },
    ] }),
    "sessions.describe": () => ({ session }),
    "sessions.patch": ({ model, thinkingLevel }) => {
      session = { modelProvider: "p", model: model ? model.slice(2) : "a", thinkingLevels: levels, thinkingLevel };
    },
  });
  const { channel } = await channelWith(world);
  const ask = (extra) => channel.chatSettings({ bindingId: "chb_1", conversationId: "new", authorizationGeneration: 1, ...extra });
  const fresh = await ask();
  assert.deepEqual(fresh.models.map(({ id }) => id), ["p/a", "p/b"]);
  assert.deepEqual([fresh.currentModelId, fresh.effort.current, fresh.effort.options[1].label], ["p/a", "high", "High"]);
  assert.equal(fresh.commands.length, 4);
  assert.equal(world.calls.some(({ method }) => method === "sessions.create"), false);
  assert.equal((await ask({ modelId: "p/b" })).currentModelId, "p/b");
  assert.equal((await ask({ effortId: "off" })).effort.current, "off");
  const patches = world.calls.filter(({ method }) => method === "sessions.patch");
  assert.ok(patches.every(({ scopes, params }) => scopes[0] === "operator.write" && params.key === or3ChannelSessionKey("main", "chb_1", "new")));
  await assert.rejects(ask({ modelId: "p/c" }), { code: "invalid_request" });
  await assert.rejects(ask({ modelId: "p/a", effortId: "off" }), { code: "invalid_request" });
  await assert.rejects(ask({ authorizationGeneration: 0 }), { code: "stale_authorization" });
  await assert.rejects(ask({ bindingId: "chb_2" }), { code: "unauthorized" });
});

test("attachments go to OpenClaw once, are part of the request, and may stand alone", async () => {
  const world = gateway();
  const { channel, store } = await channelWith(world);
  const attachments = [{ name: "a.pdf", mimeType: "application/pdf", dataBase64: "QUJD" }];
  assert.deepEqual(await channel.deliverReply(reply("a", "", { attachments })), { status: "accepted" });
  assert.deepEqual(world.calls.findLast(({ method }) => method === "chat.send").params.attachments, [
    { type: "file", mimeType: "application/pdf", fileName: "a.pdf", content: "QUJD" },
  ]);
  assert.equal(JSON.stringify(store.read()).includes("QUJD"), false);
  assert.deepEqual(await channel.deliverReply(reply("a", "", { attachments })), { status: "accepted" });
  assert.deepEqual(
    await channel.deliverReply(reply("a", "", { attachments: [{ ...attachments[0], dataBase64: "QUJE" }] })),
    { status: "rejected", code: "request_id_conflict" },
  );
  await assert.rejects(channel.deliverReply(reply("b", "")), { code: "invalid_request" });
  await assert.rejects(channel.deliverReply(reply("b", "x", { attachments: [{ name: "a" }] })), { code: "invalid_request" });
});

test("files in an answer are sent with it, or named when they cannot be", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "or3-plugin-media-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const image = { type: "image", artifactId: "art-1", alt: "dot.png", mimeType: "image/png", sizeBytes: 3 };
  const big = { type: "attachment", attachment: { artifactId: "art-2", label: "film.mp4", mimeType: "video/mp4", sizeBytes: 9e6 } };
  const run = async (features, download) => {
    const world = gateway({ "artifacts.download": download });
    world.history.push({ role: "user", idempotencyKey: "a:user" }, { role: "assistant", content: [{ type: "text", text: "Here." }, image, big] });
    const media = createOr3Media({ request: world.request, directory, origin: () => "http://127.0.0.1:1", fetch: async (url) => {
      assert.equal(String(url), "http://127.0.0.1:1/api/x?ticket=1");
      return new Response("ABC");
    } });
    const { channel, sent } = await channelWith({ ...world, media }, { features });
    await channel.deliverReply(reply("a", "picture"));
    for (let left = 5; left && !sent.length; left -= 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await channel.flush();
    }
    return sent[0];
  };
  const good = await run(["media"], () => ({ url: "/api/x?ticket=1" }));
  assert.deepEqual(good.media, [{ name: "dot.png", mimeType: "image/png", dataBase64: "QUJD" }]);
  assert.equal(good.content.text, "Here.\n\nOpen OpenClaw to see film.mp4.");
  const older = await run([], () => assert.fail("not needed"));
  assert.equal(older.media, undefined);
  assert.match(older.content.text, /Open OpenClaw to see dot\.png\./);
  // A link that leaves the gateway is never followed.
  const elsewhere = await run(["media"], () => ({ url: "https://evil.example/x" }));
  assert.match(elsewhere.content.text, /Open OpenClaw to see dot\.png\./);
});

test("a scheduled message finds its chat by session, and its saved file is cleaned up", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "or3-plugin-files-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const world = gateway();
  const media = createOr3Media({ request: world.request, directory, origin: () => "http://127.0.0.1:1" });
  const { channel, sent } = await channelWith({ ...world, media });
  await channel.deliverReply(reply("a", "hello"));
  const conversationId = channel.conversationFor(or3ChannelSessionKey("main", "chb_1", "north"));
  assert.equal(conversationId, "north");
  assert.equal(channel.conversationFor("pine"), "pine");
  assert.throws(() => channel.conversationFor("agent:main:telegram:direct:1"), { code: "invalid_destination" });
  const file = media.save(Buffer.from("ABC"), "../chart.png", "image/png");
  await channel.enqueueBriefing({ eventId: "e", text: "", media: [file], announce: { channel: "or3", agentId: "main", conversationId } });
  await channel.flush();
  const briefing = sent.find((envelope) => envelope.eventId === "e");
  assert.deepEqual(briefing.media, [{ name: ".._chart.png", mimeType: "image/png", dataBase64: "QUJD" }]);
  // The agent can tell what it sent when the owner asks about it.
  assert.equal(world.calls.find(({ method }) => method === "chat.inject").params.message, "Sent .._chart.png.");
  const [saved] = readdirSync(join(directory, "files"));
  utimesSync(join(directory, "files", saved), 1, 1);
  await channel.flush();
  assert.deepEqual(readdirSync(join(directory, "files")), []);
});

test("a question is answered in its own chat, by the owner, or skipped", async () => {
  const calls = [];
  let handlers;
  const questions = createOr3Questions({
    connect: async (given) => {
      handlers = given;
      setImmediate(given.onReady);
      return { stop() {}, request: async (method, params) => {
        calls.push([method, params]);
        return method === "question.list" ? { questions: [] } : { status: "answered" };
      } };
    },
  });
  const sessionKey = or3ChannelSessionKey("main", "chb_1", "north");
  const asked = (id, extra = {}) => handlers.onEvent({ event: "question.requested", payload: {
    id, sessionKey, createdAtMs: 1, expiresAtMs: Date.now() + 60_000,
    questions: [{ questionId: "colour", header: "Colour", question: "Which?", options: [{ label: "Red" }] }], ...extra,
  } });
  const { channel } = await channelWith({ ...gateway({ "agent.wait": () => new Promise(() => {}) }), questions });
  await channel.deliverReply(reply("a", "hello"));
  await until(() => calls.length);
  asked("q1");
  asked("q2");
  asked("q3", { sessionKey: "agent:main:main" });
  asked("q4", { questions: [] });
  const here = { bindingId: "chb_1", requestId: "a" };
  assert.deepEqual(channel.pendingQuestions(here).map(({ id }) => id), ["q1", "q2"]);
  assert.deepEqual(channel.pendingApprovals(here), { approvals: [] });
  const answer = (questionId, answers, authorizationGeneration = 1) => channel.answerQuestion({ ...here, questionId, answers, authorizationGeneration });
  assert.deepEqual(await answer("q1", { colour: ["Red"] }, 0), { status: "rejected" });
  assert.deepEqual(await answer("q1", { other: ["Red"] }), { status: "rejected" });
  assert.deepEqual(await answer("q3", { colour: ["Red"] }), { status: "rejected" });
  assert.deepEqual(await answer("q1", { colour: ["Teal"] }), { status: "accepted" });
  assert.deepEqual(calls.at(-1), ["question.resolve", { id: "q1", answers: { answers: { colour: ["Teal"] } } }]);
  assert.deepEqual(await answer("q2", null), { status: "accepted" });
  assert.deepEqual(calls.at(-1), ["question.resolve", { id: "q2", cancel: true }]);
  assert.deepEqual(channel.pendingQuestions(here), []);
});
