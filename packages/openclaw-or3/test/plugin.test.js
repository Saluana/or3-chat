import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Or3RunsBridge } from "../src/bridge.js";
import { createGatewayOpenClaw, createOr3ChannelPlugin, OR3_FAILED_ANSWER } from "../src/channel-plugin.js";
import {
  createHttpChannelTransport,
  createMemoryChannelStore,
  createOr3Channel,
  or3ChannelSessionKey,
} from "../src/channel-contract.js";
import { startOr3PeerServer } from "../src/peer-server.js";
import { createOr3Approvals, describeApproval } from "../src/approvals.js";

// The OpenClaw SDK is only present inside a gateway.
const STUBS = {
  "openclaw/plugin-sdk/approval-gateway-runtime": "export const resolveApprovalOverGateway = async () => {};",
  "openclaw/plugin-sdk/gateway-runtime": "export const callGatewayFromCli = async () => ({}); export class GatewayClient {}",
};
registerHooks({
  resolve: (specifier, context, next) =>
    STUBS[specifier]
      ? { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`, shortCircuit: true }
      : next(specifier, context),
});
const { default: plugin } = await import("../index.js");
const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));

function register(pluginConfig) {
  const registered = { channels: [], routes: [], subscriptions: [], lifecycle: [] };
  plugin.register({
    pluginConfig,
    logger: { warn() {} },
    runtime: { config: { current: () => ({}) }, state: { resolveStateDir: () => "/unused" } },
    registerChannel: (value) => registered.channels.push(value.plugin),
    registerHttpRoute: (value) => registered.routes.push(value.path),
    agent: { events: { registerAgentEventSubscription: (value) => registered.subscriptions.push(value.id) } },
    lifecycle: { registerRuntimeLifecycle: (value) => registered.lifecycle.push(value.id) },
  });
  return registered;
}

test("registers the or3 channel and keeps the Runs API off unless asked for", () => {
  assert.deepEqual(manifest.channels, ["or3"]);
  assert.equal(manifest.configSchema.properties.enableLegacyRunsApi.default, false);
  for (const config of [undefined, {}, { enableLegacyRunsApi: "true" }]) {
    const { channels, routes, subscriptions, lifecycle } = register(config);
    const [channel] = channels;
    assert.equal(channel.id, "or3");
    // What OpenClaw requires before it keeps a channel registration.
    assert.deepEqual(channel.capabilities.chatTypes, ["direct"]);
    assert.deepEqual(channel.config.listAccountIds({}), ["default"]);
    assert.equal(channel.config.resolveAccount({}).sessionMode, "per-conversation");
    assert.deepEqual([routes, subscriptions, lifecycle], [[], ["or3-channel-live"], []]);
  }
  assert.deepEqual(register({ enableLegacyRunsApi: true }).routes, ["/or3"]);
});

test("Runs chat text cannot approve anything or reconfigure the gateway", async () => {
  let started = 0;
  const control = {
    createSession: async () => {},
    configure: async () => {},
    start: async () => ({ runId: `r${++started}` }),
    wait: () => new Promise(() => {}),
    messages: async () => ({ messages: [] }),
  };
  const bridge = new Or3RunsBridge({ agentId: "main", control });
  for (const input of [
    "/approve a1 allow-always",
    "/exec-approve a1",
    "approve a1 allow-always",
    "allow always",
    "sure, /approve a1 once",
    "/config set commands.bash=true",
    "please\n/gateway restart",
    "/plugins install npm:evil",
    "/restart",
    "/elevate",
    "/elevated full",
    "tidy up /elevated full",
    "/models x /exec ask=off",
    "／approve a1 once",
    "! rm -rf ~",
  ]) {
    await assert.rejects(bridge.startRun("s", { input }), { status: 422, code: "privileged_command_blocked" }, input);
  }
  assert.equal(started, 0);
  for (const input of ["Which invoice is oldest?", "I approve of this plan.", "look in /etc/config", "/new"]) {
    await bridge.startRun("s", { input });
  }
  assert.equal(started, 4);
});

function gateway(history = []) {
  const calls = [];
  const request = async (method, params) => {
    calls.push([method, params]);
    if (method === "agents.list") return { agents: [{ id: "main" }] };
    if (method === "sessions.create") return { ok: true, key: params.key };
    if (method === "chat.inject") {
      history.push({ role: "assistant", content: [{ type: "text", text: params.message }], __openclaw: { id: "m1" } });
      return { ok: true, messageId: "m1" };
    }
    if (method === "chat.history") return { messages: history };
    if (method === "agent.wait") return { status: "error" };
    return {};
  };
  return { calls, request };
}

test("resolves sessions through the gateway and removes only its own probes", async () => {
  const { calls, request } = gateway();
  const openclaw = createGatewayOpenClaw({ request });
  const ask = (conversationId) => openclaw.resolveSessionKey({ agentId: "main", bindingId: "chb_1", conversationId });
  const probe = "probe-0f8fad5b-d9cb-469f-a165-70867728950e";
  assert.equal(await ask(probe), or3ChannelSessionKey("main", "chb_1", probe));
  await ask("probe-results");
  await ask("probe-results");
  assert.deepEqual(calls.map(([method]) => method), ["sessions.create", "sessions.delete", "sessions.create"]);
  await assert.rejects(
    createGatewayOpenClaw({ request: async () => ({}) }).resolveSessionKey({
      agentId: "main", bindingId: "chb_1", conversationId: "north",
    }),
    { code: "session_isolation_violation" },
  );
});

test("finds injected briefings by ID and the answer that follows the question", async () => {
  const history = [];
  const { request } = gateway(history);
  const openclaw = createGatewayOpenClaw({ request, lateChecks: 0 });
  const ref = await openclaw.transcript.append("k", { text: "Invoice" });
  assert.equal(await openclaw.transcript.has("k", "e1", { ref }), true);
  assert.equal(await openclaw.transcript.has("k", "e1", {}), false);
  const ask = { sessionKey: "k", runId: "r", requestId: "req-1", message: "Which one?" };
  assert.equal(await openclaw.awaitReply(ask), OR3_FAILED_ANSWER);
  history.push(
    { role: "user", content: "Which one?" },
    { role: "assistant", content: "Looking." },
    { role: "assistant", content: "#NB-1042" },
    { role: "user", content: "later" },
    { role: "assistant", content: "unrelated" },
  );
  assert.equal(await openclaw.awaitReply(ask), "Looking.\n\n#NB-1042");
});

test("the gateway account serves a private loopback endpoint until it is stopped", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "or3-plugin-account-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const { request } = gateway();
  const channel = createOr3ChannelPlugin({
    agentId: "main", pluginId: "or3-runs", request, resolveStateDir: () => stateDir,
  });
  await assert.rejects(channel.outbound.sendText({ to: "north", text: "x" }), { code: "not_connected" });
  const stop = new AbortController();
  const running = channel.gateway.startAccount({
    accountId: "default", account: channel.config.resolveAccount({}), abortSignal: stop.signal,
  });
  const file = join(stateDir, "or3-channel", "peer.json");
  t.after(async () => {
    stop.abort();
    await running;
  });
  while (!existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const { url, secret } = JSON.parse(readFileSync(file, "utf8"));
  const post = (headers) =>
    fetch(`${url}/or3-channel/v1/describe`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ callbackOrigin: "http://127.0.0.1:9" }),
    });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ authorization: `Bearer ${secret}`, origin: "https://evil.example" })).status, 403);
  const described = await (await post({ authorization: `Bearer ${secret}` })).json();
  assert.equal(described.identity.agentId, "main");

  // No credential yet, so nothing can be queued, with or without an ID from OpenClaw.
  await assert.rejects(channel.outbound.sendText({ to: "north", text: "x" }), { code: "not_connected" });
  await assert.rejects(channel.outbound.sendText({ to: "north", text: "x", deliveryQueueId: "q1" }), {
    code: "not_connected",
  });
  stop.abort();
  await running;
  assert.equal(existsSync(file), false);
});

test("only confirms an empty or finished answer it can actually see", async () => {
  const history = [
    { role: "user", content: "Which one?" },
    { role: "assistant", content: "Still looking." },
  ];
  let status = "timeout";
  let clock = 0;
  let session = {};
  const openclaw = createGatewayOpenClaw({
    now: () => clock,
    request: async (method) => {
      if (method === "chat.history") return { messages: history };
      if (method === "sessions.describe") return { session };
      clock += 60_000;
      return { status };
    },
    lateChecks: 0,
  });
  const ask = { sessionKey: "k", runId: "r", requestId: "req-1", message: "Which one?", deadlineAt: 120_000 };
  // Still running at the deadline: partial text is not the answer.
  assert.deepEqual(await openclaw.awaitReply(ask), { turnOutcome: "outcome_unknown" });
  assert.equal(clock, 120_000);
  // Long work OpenClaw is still doing goes on past it, until the chat has no run any more.
  session = { hasActiveRun: true };
  const deadlines = [];
  const extend = (at) => {
    deadlines.push(at);
    if (deadlines.length === 2) session = { hasActiveRun: false };
  };
  assert.deepEqual(await openclaw.awaitReply({ ...ask, extend }), { turnOutcome: "outcome_unknown" });
  assert.deepEqual(deadlines, [180_000 + 30 * 60_000, 180_000 + 60 * 60_000]);
  status = "ok";
  assert.equal(await openclaw.awaitReply(ask), "Still looking.");
  history.pop();
  assert.equal(await openclaw.awaitReply(ask), undefined);
  history.pop();
  assert.deepEqual(await openclaw.awaitReply(ask), { turnOutcome: "outcome_unknown" });
});

test("describe and credential send nothing; flush after connecting sends at once", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "or3-plugin-flush-"));
  const sent = [];
  let connected = false;
  const connector = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const envelope = JSON.parse(Buffer.concat(chunks));
    sent.push(envelope.eventId);
    res.writeHead(connected ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify(connected ? { eventId: envelope.eventId, status: "persisted" } : {}));
  });
  await new Promise((resolve) => connector.listen(0, "127.0.0.1", resolve));
  const callbackOrigin = `http://127.0.0.1:${connector.address().port}`;
  const store = createMemoryChannelStore();
  const channel = createOr3Channel({
    config: { agentId: "main", sessionMode: "per-conversation" },
    identity: { pluginId: "or3-channel", instanceId: "mac" },
    store,
    openclaw: {
      resolveSessionKey: async ({ agentId, bindingId, conversationId }) =>
        or3ChannelSessionKey(agentId, bindingId, conversationId),
      transcript: { has: async () => true, append: async () => {} },
      dispatch: async () => ({ runId: "r" }),
    },
    transport: {
      deliver: async (envelope, token) =>
        createHttpChannelTransport({ baseUrl: store.read().callbackOrigin }).deliver(envelope, token),
    },
  });
  const server = await startOr3PeerServer({ channel, directory });
  t.after(async () => {
    await server.close();
    connector.closeAllConnections();
    connector.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const { url, secret } = JSON.parse(readFileSync(join(directory, "peer.json"), "utf8"));
  const post = async (name, body) => {
    const response = await fetch(`${url}/or3-channel/v1/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const credential = { bindingId: "chb_1", token: "t", authorizationGeneration: 1 };
  await post("credential", { ...credential, callbackOrigin });
  await channel.enqueueBriefing({
    eventId: "queued",
    text: "x",
    announce: { channel: "or3", agentId: "main", conversationId: "north" },
  });
  // A long outage: many failures, the next try almost five minutes away.
  const state = store.read();
  Object.assign(state.outbound[0], { attempts: 9, nextAttemptAt: Date.now() + 293_000 });
  store.write(state);

  await post("describe", { callbackOrigin });
  await post("credential", { ...credential, callbackOrigin });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(sent, []);
  assert.equal(store.read().outbound[0].attempts, 9);

  // A failure right after reconnecting starts the backoff again from one second.
  assert.deepEqual((await post("flush", { callbackOrigin })).body, { delivered: 0, pending: 1 });
  const [{ attempts, nextAttemptAt }] = store.read().outbound;
  assert.equal(attempts, 1);
  assert.ok(nextAttemptAt - Date.now() <= 1_000);

  connected = true;
  assert.deepEqual((await post("flush", { callbackOrigin })).body, { delivered: 1, pending: 0 });
  assert.deepEqual(sent, ["queued", "queued"]);
});

test("never answers with the reply to an earlier message that used the same words", async () => {
  const history = [
    { role: "user", content: "again", idempotencyKey: "req-1:user" },
    { role: "assistant", content: "First answer" },
  ];
  const { request } = gateway(history);
  const ok = async (method, params) => (method === "agent.wait" ? { status: "ok" } : request(method, params));
  const ask = { sessionKey: "k", runId: "r", requestId: "req-2", message: "again" };
  const openclaw = createGatewayOpenClaw({ request: ok, lateChecks: 0 });
  assert.deepEqual(await openclaw.awaitReply(ask), { turnOutcome: "outcome_unknown" });
  // Filed just after the run reported back.
  const pending = createGatewayOpenClaw({ request: ok }).awaitReply(ask);
  setTimeout(() => history.push(
    { role: "user", content: "again", idempotencyKey: "req-2:user" },
    { role: "assistant", content: "Second answer" },
  ), 20);
  assert.equal(await pending, "Second answer");
});

function approvalsWorld(listed = []) {
  const calls = [];
  const clients = [];
  let failure;
  const approvals = createOr3Approvals({
    readyMs: 50,
    connect: async (handlers) => {
      const client = {
        ...handlers,
        stopped: false,
        stop: () => { client.stopped = true; },
        request: async (method, params) => {
          calls.push([method, params]);
          if (method === "exec.approval.list") return listed;
          if (method === "plugin.approval.list") return [];
          if (failure) throw failure;
          return { ok: true };
        },
      };
      clients.push(client);
      setImmediate(handlers.onReady);
      return client;
    },
  });
  return { approvals, calls, clients, fail: (error) => { failure = error; } };
}
const execRequest = (id, sessionKey, extra = {}) => ({
  id, createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000,
  request: { command: "rm notes.txt", cwd: "/work", sessionKey, ...extra },
});
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

test("listens for permission requests only while a chat waits, and only for that chat", async () => {
  const { approvals, calls, clients } = approvalsWorld([execRequest("early", "mine"), execRequest("other", "theirs")]);
  await approvals.open("req-1", "mine");
  await settled();
  const [client] = clients;
  assert.deepEqual(approvals.list("mine").map(({ id }) => id), ["early"]);
  assert.equal(approvals.list("mine")[0].detail, "rm notes.txt\nin /work");
  client.onEvent({ event: "exec.approval.requested", payload: execRequest("late", "mine") });
  client.onEvent({ event: "exec.approval.requested", payload: execRequest("other-2", "theirs") });
  client.onEvent({ event: "exec.approval.resolved", payload: { id: "early" } });
  assert.deepEqual(approvals.list("mine").map(({ id }) => id), ["late"]);
  assert.deepEqual(approvals.list("theirs"), []);

  // Neither another chat's request nor a standing grant can be decided here.
  assert.equal(await approvals.decide("mine", "other", "allow-once"), false);
  assert.equal(await approvals.decide("theirs", "late", "allow-once"), false);
  assert.equal(await approvals.decide("mine", "late", "allow-always"), false);
  assert.equal(calls.some(([method]) => method.endsWith(".resolve")), false);
  assert.equal(await approvals.decide("mine", "late", "allow-once"), true);
  assert.deepEqual(calls.at(-1), ["exec.approval.resolve", { id: "late", decision: "allow-once" }]);

  await approvals.open("req-2", "second");
  assert.equal(clients.length, 1);
  approvals.close("req-1");
  assert.equal(client.stopped, false);
  approvals.close("req-2");
  assert.equal(client.stopped, true);
});

test("tells an ended request apart from an unknown outcome, and never holds a message up", async () => {
  const { approvals, clients, fail } = approvalsWorld();
  await approvals.open("req-1", "mine");
  await settled();
  const ask = (id) => clients[0].onEvent({ event: "exec.approval.requested", payload: execRequest(id, "mine") });
  ask("gone");
  fail(new Error("approval already resolved"));
  assert.equal(await approvals.decide("mine", "gone", "deny"), false);
  assert.deepEqual(approvals.list("mine"), []);
  ask("lost");
  fail(new Error("socket closed"));
  await assert.rejects(approvals.decide("mine", "lost", "allow-once"), /socket closed/);

  const dead = createOr3Approvals({ connect: async () => { throw new Error("refused"); } });
  await dead.open("req-1", "mine");
  const silent = createOr3Approvals({ readyMs: 10, connect: async () => ({ request: async () => [], stop() {} }) });
  await silent.open("req-1", "mine");
  assert.deepEqual([dead.list("mine"), silent.list("mine")], [[], []]);
  dead.close("req-1");
  silent.close("req-1");
});

test("allows only what it can show in full", () => {
  const describe = (kind, request) => describeApproval(kind, { id: "a", request, createdAtMs: 1, expiresAtMs: 2 });
  assert.equal(describe("exec", { command: "ls" }).allowOnce, true);
  assert.equal(describe("exec", { command: "ls", allowedDecisions: ["deny"] }).allowOnce, false);
  assert.equal(describe("exec", { command: "" }).allowOnce, false);
  assert.match(describe("exec", { command: "ls", warningText: "Writes files" }).detail, /Writes files/);
  assert.equal(describe("plugin", { title: "Send email", description: "To Dana" }).allowOnce, true);
  assert.equal(describe("plugin", { title: "Send email", description: "" }).allowOnce, false);
  for (const extra of [{ hasReviewEvidence: true }, { externalResolution: { label: "Phone" } }]) {
    const shown = describe("plugin", { title: "Send email", description: "To Dana", ...extra });
    assert.equal(shown.allowOnce, false);
    assert.match(shown.detail, /Open OpenClaw/);
  }
});
