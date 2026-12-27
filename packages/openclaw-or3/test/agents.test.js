import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { agentCards, agentRoster } from "../src/agents.js";
import { or3ChannelSessionKey } from "../src/channel-contract.js";
import { createOr3ChannelPlugin } from "../src/channel-plugin.js";

const main = { bindingId: "chb_1", authorizationGeneration: 1 };
const research = { agentId: "research", bindingId: "chb_2", authorizationGeneration: 1 };
const idOf = (auth) => auth.agentId ?? "main";
const token = ({ bindingId }) => "or3ch." + bindingId + ".secret";
const session = (auth, chat) => or3ChannelSessionKey(idOf(auth), auth.bindingId, chat);
const reply = (auth, chat) => ({
  ...auth, conversationId: chat, requestId: "req-" + idOf(auth), text: "hello", remoteSessionKey: session(auth, chat),
});
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const until = async (check) => {
  for (let tries = 0; tries < 300; tries++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("Timed out waiting for the plugin");
};

test("cards are bounded, deduplicated and primary first, using only inline image bytes", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const uri = (bytes, type = "png") => "data:image/" + type + ";base64," + bytes.toString("base64");
  const agents = [
    { id: "main", name: "ignored", identity: { name: "One\u202e\nTwo\u2028" + "a".repeat(100), avatarUrl: uri(png, "jpeg") } },
    { id: "main" }, { id: "X" }, { id: "../" }, { id: "y".repeat(65) }, null,
    { id: "http", identity: { avatar: "https://example.org/face.png" } },
    { id: "file", identity: { avatar: "../../secret.png" } },
    { id: "fake", identity: { avatar: uri(Buffer.from("<svg>hello</svg>")) } },
    { id: "big", identity: { avatar: uri(Buffer.concat([png, Buffer.alloc(50_000)])) } },
    { id: "huge", identity: { avatar: uri(Buffer.concat([png, Buffer.alloc(2 ** 21)])) } },
    ...Array.from({ length: 80 }, (_, i) => ({ id: "a" + i })),
    { id: "research", name: "R" },
  ];
  const roster = agentRoster({ agents });
  const cards = (await agentCards(roster, "research")).agents;
  assert.equal(cards.length, 64);
  assert.deepEqual(cards[0], { id: "research", primary: true, name: "R" });
  assert.deepEqual(cards[1], { id: "main", primary: false, name: "One Two " + "a".repeat(72), avatar: uri(png) });
  assert.deepEqual(cards.slice(2, 8).map((item) => item.id), ["http", "file", "fake", "big", "huge", "a0"]);
  assert.ok(cards.slice(2).every((card) => !card.primary && !card.avatar));
  const sizes = [];
  const resized = await agentCards(roster, "gone", undefined, async (bytes) => { sizes.push(bytes.length); return png; });
  assert.deepEqual(sizes, [png.length, png.length + 50_000]);
  assert.equal(resized.agents.find((row) => row.id === "big").avatar, uri(png));
  assert.ok(resized.agents.every((row) => !row.primary));
  assert.throws(() => agentRoster({}), { code: "agent_offline" });
});

test("workspace identity and picture types come from the matching agent and the actual bytes", async () => {
  const jpeg = Buffer.from("ffd8ffe000104a4649460001", "hex").toString("base64");
  const webp = Buffer.from("RIFF1234WEBP").toString("base64");
  const roster = agentRoster({ agents: [
    { id: "a", identity: { avatarUrl: "data:image/png;base64," + jpeg } },
    { id: "b", name: "B" },
  ] });
  const { agents } = await agentCards(roster, "b", async () => ({
    agentId: "b", name: "Workspace", avatar: "data:image/jpeg;base64," + webp,
  }));
  assert.deepEqual(agents, [
    { id: "b", primary: true, name: "Workspace", avatar: "data:image/webp;base64," + webp },
    { id: "a", primary: false, avatar: "data:image/jpeg;base64," + jpeg },
  ]);
});

async function world(t) {
  const state = mkdtempSync(join(tmpdir(), "or3-agents-"));
  const directory = join(state, "or3-channel");
  mkdirSync(directory);
  writeFileSync(join(directory, "instance-id"), "existing", { mode: 0o600 });
  const peer = join(directory, "peer.json");
  const sent = [];
  const calls = [];
  const clients = [];
  const connect = async (handlers) => {
    clients.push(handlers);
    setImmediate(handlers.onReady);
    return { stop() {}, request: async (method, args) => { calls.push([method, args]); return []; } };
  };
  const gateway = { ids: ["research", "main"], accepting: true };
  const connector = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const envelope = JSON.parse(Buffer.concat(chunks));
    sent.push({ ...envelope, auth: req.headers.authorization });
    res.writeHead(gateway.accepting ? 200 : 503);
    res.end(JSON.stringify({ eventId: envelope.eventId, status: "persisted" }));
  });
  connector.listen(0, "127.0.0.1");
  await once(connector, "listening");
  const callbackOrigin = "http://127.0.0.1:" + connector.address().port;
  const plugin = createOr3ChannelPlugin({
    pluginId: "or3-runs",
    resolveStateDir: () => state,
    subscribe: (fn) => { gateway.emit = fn; },
    connectApprovals: connect, connectQuestions: connect,
    gatewayOrigin: () => callbackOrigin,
    loadFile: async () => ({ buffer: Buffer.from("hello"), fileName: "h.txt", contentType: "text/plain" }),
    request: async (method, args, scopes) => {
      calls.push([method, args, scopes]);
      if (method === "agents.list") return { agents: gateway.ids.map((id) => ({ id })) };
      if (method === "sessions.create") return { key: args.key };
      if (method === "chat.send") return { runId: args.idempotencyKey };
      if (method === "agent.wait") return new Promise(() => {});
      if (method === "chat.abort") return { aborted: true };
      if (method === "chat.inject") return { messageId: args.sessionKey };
      if (method === "chat.history") return { messages: [{ id: args.sessionKey }] };
      return {};
    },
  });
  let stop;
  const start = async () => {
    const controller = new AbortController();
    const running = plugin.gateway.startAccount({ account: plugin.config.resolveAccount({}), abortSignal: controller.signal });
    stop = async () => { controller.abort(); await running; };
    await until(() => existsSync(peer));
  };
  t.after(async () => {
    await stop();
    connector.closeAllConnections();
    connector.close();
    rmSync(state, { recursive: true, force: true });
  });
  await start();
  const post = async (name, body = {}) => {
    const { secret, url } = json(peer);
    const response = await fetch(url + "/or3-channel/v1/" + name, {
      method: "POST", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(name), result.error);
    return result;
  };
  const connectAgent = async (auth) => {
    const identity = (await post("describe", { agentId: auth.agentId, callbackOrigin, features: ["media"] })).identity;
    await post("credential", { ...auth, callbackOrigin, token: token(auth) });
    return identity;
  };
  return {
    post, gateway, calls, sent, clients, connectAgent, callbackOrigin, directory,
    send: plugin.outbound.sendText, sendMedia: plugin.outbound.sendMedia,
    restart: async () => { await stop(); await start(); },
  };
}

test("primary keeps existing files, additions and deletions are live and preserve queues", async (t) => {
  const { gateway, connectAgent, post, calls, directory, callbackOrigin, send } = await world(t);
  gateway.ids = ["main"];
  assert.deepEqual((await post("agents")).agents, [{ id: "main", primary: true }]);
  assert.deepEqual(calls.at(-1), ["agents.list", {}, ["operator.read"]]);
  assert.equal((await connectAgent(main)).instanceId, "existing");
  await send({ to: "first", text: "Hi" });
  for (const agentId of ["research", "../", "MAIN", null]) {
    await assert.rejects(post("describe", { agentId, callbackOrigin }), { code: "agent_offline" });
  }
  gateway.ids.unshift("research");
  const other = await connectAgent(research);
  assert.notEqual(other.instanceId, "existing");
  const folder = join(directory, "agents", "research");
  const file = join(folder, "queue.json");
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const before = json(file);
  gateway.ids.pop();
  await assert.rejects(post("diagnostics"), { code: "agent_offline" });
  assert.deepEqual((await post("agents")).agents, [{ id: "research", primary: false }]);
  assert.equal((await post("diagnostics", research)).pending, 0);
  gateway.ids = ["main"];
  await assert.rejects(post("flush", { agentId: "research", callbackOrigin }), { code: "agent_offline" });
  await assert.rejects(send({ sessionKey: "agent:research:cron:task", to: "x", text: "x" }), { code: "agent_offline" });
  assert.deepEqual(json(file), before);
  assert.equal(json(join(directory, "queue.json")).credential.bindingId, main.bindingId);
});

test("requests, settings, events, permissions, questions and stop stay with their agent", async (t) => {
  const { post, gateway, calls, clients, connectAgent, callbackOrigin } = await world(t);
  for (const auth of [main, research]) {
    await connectAgent(auth);
    assert.equal((await post("reply", reply(auth, "chat"))).status, "accepted");
    await post("settings", { ...auth, conversationId: "chat" });
    for (const method of ["commands.list", "models.list", "sessions.create"]) {
      assert.equal(calls.findLast(([name]) => name === method)[1].agentId, idOf(auth));
    }
  }
  for (const [auth, other] of [[main, research], [research, main]]) {
    const { requestId, remoteSessionKey: sessionKey } = reply(auth, "chat");
    const id = idOf(auth);
    const here = { ...auth, requestId };
    const wrong = { ...here, agentId: idOf(other) };
    for (const operation of ["resolve-session", "diagnostics", "reply-status", "events", "approvals", "stop", "settings"]) {
      await assert.rejects(post(operation, wrong), { code: "unauthorized" });
    }
    await assert.rejects(post("credential", { ...wrong, callbackOrigin, token: token(auth) }), { code: "unauthorized" });
    await assert.rejects(post("credential", { ...other, callbackOrigin, token: token(auth) }), { code: "unauthorized" });
    await assert.rejects(post("reply", { ...reply(other, "chat"), requestId }), { code: "unauthorized" });
    gateway.emit({ runId: requestId, sessionKey: session(other, "chat"), stream: "assistant", data: { delta: "wrong" } });
    gateway.emit({ runId: requestId, sessionKey, stream: "assistant", data: { delta: id } });
    const asked = calls.filter(([method]) => method === "agents.list").length;
    assert.deepEqual((await post("events", here)).events.map((event) => event.delta), [id]);
    assert.equal(calls.filter(([method]) => method === "agents.list").length, asked, "watching a reply asks nothing extra");
    const common = { id, expiresAtMs: Date.now() + 30_000 };
    for (const client of clients) {
      client.onEvent({ event: "exec.approval.requested", payload: { ...common, request: { sessionKey, command: "echo hello" } } });
      client.onEvent({ event: "question.requested", payload: { ...common, sessionKey, questions: [{ questionId: "a", question: "ok?" }] } });
    }
    const { approvals, questions } = await post("approvals", here);
    assert.deepEqual([approvals[0].id, questions[0].id], [id, id]);
    const there = { ...other, requestId: reply(other, "chat").requestId };
    for (const [op, extra] of [["decide", { approvalId: id, decision: "deny" }], ["answer", { questionId: id, answers: null }]]) {
      assert.equal((await post(op, { ...there, ...extra })).status, "rejected");
      assert.equal((await post(op, { ...here, ...extra })).status, "accepted");
    }
  }
  for (const auth of [main, research]) {
    assert.equal((await post("stop", reply(auth, "chat"))).status, "stopped");
    assert.equal(calls.at(-1)[1].sessionKey, session(auth, "chat"));
  }
});

test("briefings follow the sending session or a unique saved route, including after restart", async (t) => {
  const { connectAgent, post, send, sendMedia, sent, callbackOrigin, restart, directory } = await world(t);
  for (const auth of [main, research]) await connectAgent(auth);
  await assert.rejects(send({ to: "new", text: "no route" }), { code: "invalid_destination" });
  await send({ to: "news", sessionKey: "agent:research:cron:job", text: "research" });
  await send({ to: "news", text: "by route" });
  await send({ to: "news", agentId: "main", text: "main" });
  await assert.rejects(send({ to: "news", text: "ambiguous" }), { code: "invalid_destination" });
  await assert.rejects(send({ to: session(main, "news"), agentId: "research", text: "conflict" }), { code: "invalid_destination" });
  await sendMedia({ to: session(research, "news"), text: "file", mediaUrl: "local" });
  for (const auth of [main, research]) await post("flush", { ...auth, callbackOrigin });
  assert.equal(sent.length, 4);
  for (const item of sent) {
    const auth = item.content.text === "main" ? main : research;
    assert.equal(item.senderBindingId, auth.bindingId);
    assert.equal(item.auth, "Bearer " + token(auth));
    assert.equal(item.sessionKey, session(auth, "news"));
  }
  assert.equal(sent.find((item) => item.content.text === "file").media[0].dataBase64, "aGVsbG8=");
  assert.ok(!existsSync(join(directory, "files")));
  await restart();
  await assert.rejects(send({ to: "news", text: "still ambiguous" }), { code: "invalid_destination" });
  await send({ to: session(research, "news"), text: "again" });
  await post("flush", { ...research, callbackOrigin });
  assert.equal(sent.at(-1).senderBindingId, research.bindingId);
});

test("both pending deliveries and waiting answers restart without any connector call", async (t) => {
  const { connectAgent, gateway, post, send, sent, calls, callbackOrigin, directory, restart } = await world(t);
  gateway.accepting = false;
  for (const auth of [main, research]) {
    await connectAgent(auth);
    await send({ agentId: idOf(auth), to: idOf(auth), text: "queued" });
    await post("flush", { ...auth, callbackOrigin });
    assert.equal((await post("reply", reply(auth, "waiting"))).status, "accepted");
  }
  await until(() => calls.filter(([method]) => method === "agent.wait").length === 2);
  await post("credential", { ...research, callbackOrigin, token: token(research) + "2", authorizationGeneration: 2 });
  for (const dir of [directory, join(directory, "agents", "research")]) {
    const file = join(dir, "queue.json");
    const queue = json(file);
    queue.outbound[0].nextAttemptAt = 0;
    writeFileSync(file, JSON.stringify(queue));
  }
  gateway.accepting = true;
  sent.length = calls.length = 0;
  await restart();
  await until(() => sent.length === 2 && calls.filter(([method]) => method === "agent.wait").length === 2);
  assert.deepEqual(sent.map((item) => item.auth).sort(), ["Bearer " + token(main), "Bearer " + token(research) + "2"]);
  for (const auth of [main, research]) await post("flush", { ...auth, callbackOrigin });
  await send({ to: "research", text: "routed" });
  await post("flush", { ...research, callbackOrigin });
  assert.equal(sent.at(-1).senderBindingId, research.bindingId);
});
