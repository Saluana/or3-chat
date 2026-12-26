/** Opt in with OR3_TEST_OPENCLAW=/absolute/path/to/openclaw.mjs. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { or3ChannelSessionKey } from "../src/channel-contract.js";

const cli = process.env.OR3_TEST_OPENCLAW;
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("isolated gateway serves two agents with a scripted loopback model", { skip: !cli }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "or3-gateway-"));
  const state = join(home, ".openclaw");

  const received = [];
  const models = [];
  const local = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === "GET") return res.end(JSON.stringify({ data: [] }));
    const body = JSON.parse(Buffer.concat(chunks));
    if (req.url === "/channel/v1/events") {
      received.push([req.headers.authorization, body.senderBindingId, body.content.text]);
      return res.end(JSON.stringify({ eventId: body.eventId, status: "persisted" }));
    }
    models.push(body.model);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, finish_reason = null) => res.write("data: " + JSON.stringify({
      id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n");
    chunk({ role: "assistant", content: "From " + body.model });
    chunk({}, "stop");
    res.end("data: [DONE]\n\n");
  });
  local.listen(0, "127.0.0.1");
  await once(local, "listening");

  const callbackOrigin = "http://127.0.0.1:" + local.address().port;
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const ids = ["main", "research"];
  const list = ids.map((id) => {
    const workspace = join(state, "workspace-" + id);
    mkdirSync(workspace, { recursive: true });
    const avatar = join(workspace, "face.png");
    if (id === "main") writeFileSync(avatar, Buffer.from(png, "base64"));
    else symlinkSync(join(state, "workspace-main", "face.png"), avatar);
    return { id, workspace, model: "fake/" + id, identity: { name: id + " agent", avatar: "face.png" } };
  });
  const config = join(state, "openclaw.json");
  const token = randomUUID();
  writeFileSync(config, JSON.stringify({
    gateway: { mode: "local", port, bind: "loopback", auth: { mode: "token", token } },
    models: { providers: { fake: {
      baseUrl: callbackOrigin + "/v1", api: "openai-completions", apiKey: "fake",
      models: ids.map((id) => ({ id, name: id, input: ["text"], contextWindow: 128000, maxTokens: 4000 })),
    } } },
    agents: { defaults: { model: { primary: "fake/main" }, skipBootstrap: true }, list },
    plugins: { allow: ["or3-runs"], load: { paths: [dirname(import.meta.dirname)] }, entries: { "or3-runs": { enabled: true } } },
    channels: { or3: { enabled: true } },
    update: { checkOnStart: false },
  }));
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: home, OPENCLAW_HOME: home, OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config, OPENCLAW_GATEWAY_PORT: String(port), OPENCLAW_DISABLE_BONJOUR: "1", OPENCLAW_NO_RESPAWN: "1",
  };
  const gateway = spawn(process.execPath, [cli, "gateway", "run", "--port", String(port)], { cwd: home, env });
  const exited = once(gateway, "exit");
  t.after(async () => {
    if (gateway.exitCode === null && !gateway.signalCode) {
      gateway.kill("SIGTERM");
      const timer = setTimeout(() => gateway.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(timer);
    }
    local.closeAllConnections();
    local.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  let log = "";
  const append = (chunk) => { log = (log + chunk).slice(-3000); };
  gateway.stdout.on("data", append);
  gateway.stderr.on("data", append);
  async function until(check) {
    for (let i = 0; i < 600 && gateway.exitCode === null && !gateway.signalCode; i++) {
      if (check()) return;
      await delay(100);
    }
    assert.fail(log);
  }
  const path = join(state, "or3-channel", "peer.json");
  await until(() => existsSync(path));
  const { url, secret } = JSON.parse(readFileSync(path, "utf8"));
  async function post(operation, body) {
    const response = await fetch(url + "/or3-channel/v1/" + operation, {
      method: "POST", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    });
    const result = await response.json();
    assert.ok(response.ok, operation + " " + JSON.stringify(result) + "\n" + log);
    return result;
  }
  const start = Date.now();
  const { agents } = await post("agents", {});
  t.diagnostic("Initial two-agent discovery took " + (Date.now() - start) + " ms");
  assert.deepEqual(agents.map(({ id, primary, name }) => [id, primary, name]), [
    ["main", true, "main agent"], ["research", false, "research agent"],
  ]);
  assert.match(agents[0].avatar ?? "", /^data:image\/(jpeg|png);base64,/);
  assert.equal(agents[1].avatar, undefined, "a symlink cannot read another workspace");
  for (const id of ids) {
    const scope = id === "main" ? {} : { agentId: id };
    const bindingId = "chb_" + id;
    const auth = { ...scope, bindingId, authorizationGeneration: 1 };
    assert.equal((await post("describe", { ...scope, callbackOrigin })).identity.agentId, id);
    await post("credential", { ...auth, callbackOrigin, token: "or3ch." + bindingId + ".secret" });
    const result = await post("reply", {
      ...auth, requestId: randomUUID(), conversationId: "north", text: "hello",
      remoteSessionKey: or3ChannelSessionKey(id, bindingId, "north"),
    });
    assert.equal(result.status, "accepted", JSON.stringify(result) + "\n" + log);
  }
  await until(() => received.length >= 2);
  // A chat asks these many times a second while a reply is written.
  const asking = Date.now();
  for (let i = 0; i < 10; i++) await post("approvals", { bindingId: "chb_main", requestId: "none" });
  t.diagnostic("Ten calls in a row took " + (Date.now() - asking) + " ms");
  assert.deepEqual(received.sort(), ids.map((id) => ["Bearer or3ch.chb_" + id + ".secret", "chb_" + id, "From " + id]));
  assert.deepEqual(models.sort(), ids);

  // Both agents know "north". Only the job's actual session can disambiguate it.
  await promisify(execFile)(process.execPath, [
    cli, "cron", "add", "--name", "test-briefing", "--agent", "research", "--session", "isolated",
    "--at", "4s", "--message", "briefing", "--announce", "--channel", "or3", "--to", "north",
    "--url", "ws://127.0.0.1:" + port, "--token", token,
  ], { cwd: home, env, timeout: 30_000 });
  await until(() => received.length >= 3);
  assert.deepEqual(received[2], ["Bearer or3ch.chb_research.secret", "chb_research", "From research"]);
});
