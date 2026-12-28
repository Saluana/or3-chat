/**
 * Registers the OR3 channel with OpenClaw. All gateway access goes through the
 * injected `request(method, params, scopes, options)`, so this file has no
 * OpenClaw import and can be tested without a gateway.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  createFileChannelStore,
  createHttpChannelTransport,
  createOr3Channel,
  Or3ChannelError,
  OR3_ANSWER_DEADLINE_MS,
  OR3_CHANNEL_ID,
  OR3_SESSION_MODE,
  or3ChannelSessionKey,
  validateOr3ChannelConfig,
} from "./channel-contract.js";
import { agentCards, agentRoster, offline, outboundAgent, routeIndex, validAgentId } from "./agents.js";
import { createOr3Approvals, createOr3Questions } from "./approvals.js";
import { createCommandPolicy } from "./commands.js";
import { createOr3Live } from "./live.js";
import { createOr3Media, messageMedia } from "./media.js";
import { startOr3PeerServer } from "./peer-server.js";

const ADMIN = ["operator.admin"];
const READ = ["operator.read"];
// Enough for a chat's own commands and settings, and too little to approve or administer.
const WRITE = ["operator.write"];
const COMMANDS_MS = 60_000;
const PUMP_MS = 5_000;
/** One second apart. */
const LATE_CHECKS = 30;
const PROBE_CONVERSATION = /^probe-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const OR3_FAILED_ANSWER = "OpenClaw could not finish this request.";

const messageId = (message) => message?.__openclaw?.id ?? message?.id ?? message?.messageId;

function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return typeof message?.text === "string" ? message.text : "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string" && !narration(part))
    .map((part) => part.text)
    .join("\n");
}

/** Some models mark text between steps as commentary. OR3 shows it with the thinking. */
function narration({ textSignature }) {
  try {
    return JSON.parse(textSignature).phase === "commentary";
  } catch {
    return false;
  }
}

/** The channel contract's OpenClaw access, over the gateway's own RPC methods. */
export function createGatewayOpenClaw({
  request, agentId = "main", approvals, questions, live, media, now = Date.now, stopped = () => false, lateChecks = LATE_CHECKS,
}) {
  const openPrompts = async (requestId, sessionKey) => {
    // Unlike permission requests, a question waits until someone can answer it.
    if (stopped()) throw offline();
    void questions?.open(requestId, sessionKey);
    await approvals?.open(requestId, sessionKey);
  };
  const finish = (requestId) => {
    approvals?.close(requestId);
    questions?.close(requestId);
    live?.finish(requestId);
  };
  const sessions = new Map();
  let listed;
  const commands = async () => {
    if (!listed || now() - listed.at > COMMANDS_MS) {
      const result = await request("commands.list", { agentId, includeArgs: true, scope: "text" }, READ);
      listed = { at: now(), policy: createCommandPolicy(Array.isArray(result?.commands) ? result.commands : []) };
    }
    return listed.policy;
  };
  const describe = async (key) => (await request("sessions.describe", { key }, READ))?.session ?? undefined;
  const history = async (sessionKey) => {
    const result = await request("chat.history", { sessionKey, limit: 200 }, READ);
    return Array.isArray(result?.messages) ? result.messages : [];
  };

  return {
    /** Creates or adopts the chat's session and returns the key OpenClaw files it under. */
    async resolveSessionKey({ agentId, bindingId, conversationId }) {
      const key = or3ChannelSessionKey(agentId, bindingId, conversationId);
      if (sessions.has(key)) return sessions.get(key);
      const created = await request("sessions.create", { key, agentId }, ADMIN);
      if (created?.key !== key) {
        throw new Or3ChannelError("session_isolation_violation", "OpenClaw did not report a session for this chat.");
      }
      // Isolation probes are throwaway; only an exact generated probe ID is removed.
      if (PROBE_CONVERSATION.test(conversationId)) {
        await request("sessions.delete", { key: created.key, deleteTranscript: true }, ADMIN).catch(() => undefined);
      } else {
        sessions.set(key, created.key);
      }
      return created.key;
    },

    transcript: {
      async has(sessionKey, _eventId, hint) {
        if (!hint?.ref) return false;
        return (await history(sessionKey)).some((message) => messageId(message) === hint.ref);
      },
      async append(sessionKey, entry) {
        // Adopts the existing session, or recreates one deleted since it was resolved.
        await request("sessions.create", { key: sessionKey, agentId: sessionKey.split(":")[1] }, ADMIN);
        const result = await request("chat.inject", { sessionKey, message: entry.text }, ADMIN);
        return result?.messageId;
      },
    },

    ...(approvals ? { approvals } : {}),
    ...(questions ? { questions } : {}),
    ...(live ? { live } : {}),
    ...(media ? { media } : {}),

    checkCommand: async (text) => (await commands()).check(text),

    async abort({ sessionKey, runId }) {
      return (await request("chat.abort", { sessionKey, ...(runId ? { runId } : {}) }, ADMIN))?.aborted === true;
    },

    async settings({ sessionKey, modelId, effortId }) {
      const catalog = async () => {
        const [session, { models: found }, policy] = await Promise.all([
          describe(sessionKey),
          request("models.list", { agentId, view: "configured" }, READ),
          // The pickers are useful without the menu.
          commands().catch(() => undefined),
        ]);
        const usable = (Array.isArray(found) ? found : []).filter((model) => model.available !== false);
        const id = ({ provider, id: name }) => `${provider}/${name}`;
        const models = usable.map((model) => ({ id: id(model), label: model.name || model.id, group: model.provider }));
        const standard = usable.find((model) => model.tags?.includes("default"));
        const currentModelId = session?.model ? `${session.modelProvider}/${session.model}` : standard && id(standard);
        if (currentModelId && !models.some((model) => model.id === currentModelId)) {
          models.unshift({ id: currentModelId, label: session?.modelDisplayName || currentModelId });
        }
        const source = session?.thinkingLevels ? session : usable.find((model) => id(model) === currentModelId);
        const levels = Array.isArray(source?.thinkingLevels) ? source.thinkingLevels : [];
        const current = session?.thinkingLevel ?? source?.thinkingDefault;
        return {
          models,
          ...(currentModelId ? { currentModelId } : {}),
          ...(levels.length > 1
            ? {
                effort: {
                  ...(current ? { current } : {}),
                  options: levels.map(({ id: level, label = level }) => ({ id: level, label: label.charAt(0).toUpperCase() + label.slice(1) })),
                },
              }
            : {}),
          commands: policy?.menu ?? [],
        };
      };
      const before = await catalog();
      if (modelId === undefined && effortId === undefined) return before;
      const known = modelId === undefined ? before.effort?.options : before.models;
      if (!known?.some(({ id }) => id === (modelId ?? effortId))) {
        throw new Or3ChannelError("invalid_request", "OpenClaw does not offer this choice.");
      }
      await request("sessions.patch", { key: sessionKey, ...(modelId === undefined ? { thinkingLevel: effortId } : { model: modelId }) }, WRITE);
      return catalog();
    },

    async dispatch(params) {
      const { idempotencyKey: requestId } = params;
      // First, or OpenClaw refuses whatever needs permission before OR3 hears of it.
      await openPrompts(requestId, params.sessionKey);
      live?.open(requestId);
      let started = false;
      try {
        const result = await request("chat.send", params, params.suppressCommandInterpretation ? ADMIN : WRITE);
        if (typeof result?.runId === "string") live?.open(requestId, result.runId);
        started = result?.accepted !== false && (result?.accepted === true || typeof result?.runId === "string");
        return result;
      } finally {
        // Otherwise `awaitReply` closes them.
        if (!started) finish(requestId);
      }
    },

    async awaitReply({ sessionKey, runId, requestId, message, deadlineAt, extend }) {
      let deadline = deadlineAt ?? now() + OR3_ANSWER_DEADLINE_MS;
      try {
        live?.open(requestId, runId);
        await openPrompts(requestId, sessionKey);
        let result;
        while (true) {
          if (stopped()) throw new Error("OR3 channel is stopping");
          result = await request("agent.wait", { runId, timeoutMs: 60_000 }, ["operator.write"], { timeout: "70000" });
          if (result?.status !== "timeout") break;
          if (now() < deadline) continue;
          // `agent.wait` says the same for a run it never heard of, so the chat itself tells whether there is one.
          const { hasActiveRun } = await describe(sessionKey) ?? {};
          // Whatever it has written so far is not the answer.
          if (hasActiveRun !== true) return { turnOutcome: "outcome_unknown" };
          deadline = now() + OR3_ANSWER_DEADLINE_MS;
          extend?.(deadline);
        }
        let found = findAnswer(await history(sessionKey), requestId, message);
        // A message that follows a reply closely can be filed after its run reports back.
        const late = !found.asked && result?.status !== "error";
        for (let left = late ? lateChecks : 0; left > 0 && found.answer === undefined && !stopped(); left -= 1) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          found = findAnswer(await history(sessionKey), requestId, message);
        }
        if (live) {
          const session = await describe(sessionKey).catch(() => undefined);
          live.usage(requestId, session?.totalTokens, session?.contextTokens);
        }
        // A command answers in lines of plain text, which Markdown would run together.
        if (found.answer && /^\s*\//u.test(message ?? "")) found.answer = found.answer.replace(/([^\n])\n(?=[^\n])/gu, "$1  \n");
        if (found.answer !== undefined) return found.media.length ? { text: found.answer, media: found.media } : found.answer;
        if (result?.status === "error") return OR3_FAILED_ANSWER;
        // Without the question in the transcript, finding no answer proves nothing.
        return late || !found.asked ? { turnOutcome: "outcome_unknown" } : undefined;
      } finally {
        finish(requestId);
      }
    },
  };
}

/** Everything the agent said to this request, before the next one. */
function findAnswer(messages, requestId, message) {
  const mine = (test) => messages.findLastIndex((entry) => entry?.role === "user" && test(entry));
  let asked = mine((entry) => String(entry.idempotencyKey ?? "").startsWith(requestId));
  // The same words may have been sent before, so they only identify a message that carries no ID.
  if (asked < 0 && message) asked = mine((entry) => !entry.idempotencyKey && messageText(entry).includes(message));
  const texts = [];
  const media = [];
  if (asked >= 0) {
    for (const entry of messages.slice(asked + 1)) {
      if (entry?.role === "user") break;
      if (entry?.role !== "assistant") continue;
      if (messageText(entry).trim()) texts.push(messageText(entry).trim());
      media.push(...messageMedia(entry));
    }
  }
  return { asked: asked >= 0, answer: texts.length || media.length ? texts.join("\n\n") : undefined, media };
}

function persistentId(file, initial) {
  const read = () => {
    try {
      return readFileSync(file, "utf8").trim();
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  };
  // An empty file is left over from a start on a full disk. It never named anything.
  const existing = read();
  if (existing) return existing;
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, initial, { mode: 0o600, flag: "wx", flush: true });
    try {
      // Unlike a rename, a link never replaces the ID of another start that got here first.
      linkSync(temporary, file);
    } catch {
      // The name is taken, or this file system has no hard links.
      const winner = read();
      if (winner) return winner;
      renameSync(temporary, file);
    }
    return read();
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* A failed write is what matters. */ }
  }
}

function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid OR3 channel directory");
  chmodSync(directory, 0o700);
}

export function createOr3ChannelPlugin({
  agentId: primary = "main", pluginId, request, resolveIdentity, resizeAvatar,
  connectApprovals, connectQuestions, subscribe, gatewayOrigin, loadFile, resolveStateDir, log,
}) {
  let active;
  // OpenClaw takes event subscriptions only while the plugin loads.
  subscribe?.((event) => {
    const sessionAgent = /^agent:([^:]+):/u.exec(event.sessionKey)?.[1];
    if (event.agentId && sessionAgent && event.agentId !== sessionAgent) return;
    const id = event.agentId ?? sessionAgent;
    for (const [agentId, entry] of active?.channels ?? []) {
      if (entry.online && (!id || id === agentId)) entry.live.handle(event);
    }
  });

  async function startAccount(ctx) {
    const { sessionMode } = validateOr3ChannelConfig({ agentId: primary, sessionMode: ctx.account.sessionMode });
    const directory = join(resolveStateDir(), "or3-channel");
    privateDirectory(directory);
    // Changing the primary later must never give it another agent's existing queue.
    const original = persistentId(join(directory, "primary-agent"), primary);
    if (!validAgentId(original)) throw offline();
    const others = join(directory, "agents");
    const channels = new Map();
    let stopped = false;
    let listing;
    const roster = () => {
      // Share simultaneous reads, but don't keep serving a deleted agent from a cache.
      listing ??= Promise.resolve(request("agents.list", {}, READ)).then((result) => {
        const agents = agentRoster(result);
        for (const [id, entry] of channels) {
          if (entry.online && !agents.has(id)) entry.disconnect();
          entry.online = agents.has(id);
        }
        return agents;
      }).finally(() => { listing = undefined; });
      return listing;
    };

    function open(agentId) {
      if (channels.has(agentId)) return channels.get(agentId);
      const folder = agentId === original ? directory : join(others, agentId);
      if (folder !== directory) {
        privateDirectory(others);
        privateDirectory(folder);
      }
      const file = createFileChannelStore(join(folder, "queue.json"));
      const live = subscribe && createOr3Live();
      const approvals = connectApprovals && createOr3Approvals({ connect: connectApprovals, log });
      const questions = connectQuestions && createOr3Questions({ connect: connectQuestions, log });
      const entry = {
        agentId, live, online: true, index: routeIndex(file.read()), starting: new Set(),
        disconnect() {
          for (const id of entry.index.requests) {
            approvals?.close(id);
            questions?.close(id);
            live?.finish(id);
          }
        },
      };
      const store = {
        read: file.read,
        write(state) {
          if (stopped) throw offline();
          file.write(state);
          entry.index = routeIndex(state);
        },
      };
      const unavailable = () => stopped || !entry.online;
      const gateway = async (...args) => {
        if (unavailable()) throw offline();
        return request(...args);
      };
      entry.media = gatewayOrigin && createOr3Media({ request: gateway, origin: gatewayOrigin, directory: folder });
      entry.channel = createOr3Channel({
        config: { agentId, sessionMode },
        identity: { pluginId, instanceId: persistentId(join(folder, "instance-id"), randomUUID()) },
        store,
        openclaw: createGatewayOpenClaw({
          request: gateway,
          agentId,
          live,
          media: entry.media,
          approvals,
          questions,
          stopped: unavailable,
        }),
        transport: {
          deliver: async (envelope, token) => {
            if (unavailable()) throw offline();
            const origin = store.read().callbackOrigin;
            if (!origin) throw new Error("The OR3 connector has not called in yet");
            return createHttpChannelTransport({ baseUrl: origin }).deliver(envelope, token);
          },
        },
        onStatus: ({ lastError }) => ctx.setStatus?.({
          accountId: ctx.accountId,
          running: true,
          connected: [...channels.values()].some((other) => other.online && other.index.token),
          lastError: lastError ?? null,
        }),
      });
      channels.set(agentId, entry);
      return entry;
    }

    // Index existing bindings before accepting any calls, including for offline
    // agents. Only agents still present in OpenClaw may resume deliveries.
    open(original);
    if (existsSync(others)) {
      privateDirectory(others);
      for (const item of readdirSync(others, { withFileTypes: true })) {
        if (item.isDirectory() && validAgentId(item.name) && existsSync(join(others, item.name, "queue.json"))) open(item.name);
      }
    }

    const route = async (name, body, invoke) => {
      const { agentId = primary, bindingId, token, requestId } = body;
      // Asked many times a second while a reply is written. The pump notices a deleted agent meanwhile.
      const watching = (name === "events" || name === "approvals") && channels.get(agentId)?.online;
      if ((!watching && !(await roster()).has(agentId)) || stopped) throw offline();
      const entry = open(agentId);
      for (const other of channels.values()) {
        if (entry === other) continue;
        const { index, starting } = other;
        if (index.bindings.has(bindingId) || (token && index.token === token) ||
            index.requests.has(requestId) || starting.has(requestId)) {
          throw new Or3ChannelError("unauthorized", "This request belongs to another OR3 agent.");
        }
      }
      // A reply may await sessions.create before reaching the durable ledger.
      const starting = name === "reply" && requestId && !entry.starting.has(requestId);
      if (starting) entry.starting.add(requestId);
      try {
        return await invoke(entry.channel);
      } finally {
        if (starting) entry.starting.delete(requestId);
      }
    };
    const listAgents = async () => agentCards(await roster(), primary, resolveIdentity, resizeAvatar);
    const server = await startOr3PeerServer({ route, listAgents, directory, log });
    active = { channels, outbound: async (context) => open(outboundAgent(context, await roster(), channels)) };
    let restarting = true;
    const pump = async () => {
      const due = [];
      for (const entry of channels.values()) {
        if (!entry.index.token) continue;
        if (restarting || entry.index.busy) due.push(entry);
        // A just-delivered file still has a one-minute grace period before cleanup.
        else if (entry.online) entry.media?.sweep(new Set());
      }
      if (due.length) await roster();
      restarting = false;
      for (const { channel, online } of due) {
        if (!stopped && online) {
          void channel.flushDue().catch(() => log?.warn?.("OR3 delivery retry failed"));
          void channel.resumeAnswers().catch(() => log?.warn?.("OR3 answer collection failed"));
        }
      }
    };
    const retry = () => void pump().catch(() => log?.warn?.("OR3 could not check the OpenClaw agents"));
    const timer = setInterval(retry, PUMP_MS);
    timer.unref?.();
    retry();
    try {
      await new Promise((resolve) => {
        if (ctx.abortSignal.aborted) resolve();
        else ctx.abortSignal.addEventListener("abort", resolve, { once: true });
      });
    } finally {
      stopped = true;
      clearInterval(timer);
      if (active?.channels === channels) active = undefined;
      for (const entry of channels.values()) entry.disconnect();
      await server.close();
    }
  }

  async function send(context) {
    const { to, text, mediaUrl, deliveryQueueId, deliveryPartIndex, preparedMessageId } = context;
    if (!active) throw new Or3ChannelError("not_connected", "The OR3 channel is not running.");
    const { channel, agentId, media } = await active.outbound(context);
    if (mediaUrl && !(media && loadFile)) throw new Or3ChannelError("invalid_request", "This OpenClaw version cannot send files to OR3.");
    // Newer gateways give most deliveries no ID, and never repeat one that may have been sent.
    // This one is stored before it is reported as sent, so a new ID cannot make a second message.
    const delivery = deliveryQueueId ?? preparedMessageId ?? randomUUID();
    const conversationId = channel.conversationFor(to);
    const eventId = `or3-delivery-${createHash("sha256")
      .update(JSON.stringify([delivery, deliveryPartIndex ?? 0, to]))
      .digest("hex")}`;
    let files;
    if (mediaUrl) {
      // OpenClaw decides which files this agent may read.
      const { buffer, fileName, contentType } = await loadFile(mediaUrl, context);
      files = [media.save(buffer, fileName, contentType)];
    }
    const result = await channel.enqueueBriefing({
      eventId,
      announce: { channel: OR3_CHANNEL_ID, agentId, conversationId },
      text: text ?? "",
      media: files,
    });
    if (result.status === "rejected") {
      throw new Or3ChannelError(result.errorCode ?? "rejected", "OR3 refused this delivery.");
    }
    void channel.flushDue().catch(() => log?.warn?.("OR3 delivery failed; it stays queued"));
    // OpenClaw compares this with where it asked to send.
    return { channel: OR3_CHANNEL_ID, messageId: eventId, chatId: to };
  }

  return {
    id: OR3_CHANNEL_ID,
    meta: {
      id: OR3_CHANNEL_ID,
      label: "OR3",
      selectionLabel: "OR3 Chat",
      docsPath: "/channels/or3",
      blurb: "Private chats with your agent in OR3 Chat on this computer.",
    },
    capabilities: { chatTypes: ["direct"], media: true },
    config: {
      listAccountIds: () => ["default"],
      resolveAccount: (cfg) => ({
        accountId: "default",
        enabled: cfg?.channels?.or3?.enabled !== false,
        sessionMode: cfg?.channels?.or3?.sessionMode ?? OR3_SESSION_MODE,
      }),
      isEnabled: (account) => account.enabled,
      isConfigured: () => true,
    },
    messaging: {
      normalizeTarget: (raw) => raw.trim().replace(/^or3:/iu, ""),
      targetResolver: { looksLikeId: () => true, hint: "<OR3 conversation id>" },
    },
    // Only the gateway process owns the delivery queue.
    outbound: { deliveryMode: "gateway", sendText: send, sendMedia: send },
    gateway: { startAccount },
  };
}
