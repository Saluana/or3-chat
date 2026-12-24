/**
 * Registers the OR3 channel with OpenClaw. All gateway access goes through the
 * injected `request(method, params, scopes, options)`, so this file has no
 * OpenClaw import and can be tested without a gateway.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
} from "./channel-contract.js";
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
      if (typeof created?.key !== "string") {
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

    async awaitReply({ sessionKey, runId, requestId, message, deadlineAt }) {
      const deadline = deadlineAt ?? now() + OR3_ANSWER_DEADLINE_MS;
      try {
        live?.open(requestId, runId);
        await openPrompts(requestId, sessionKey);
        let result;
        do {
          if (stopped()) throw new Error("OR3 channel is stopping");
          result = await request("agent.wait", { runId, timeoutMs: 60_000 }, ["operator.write"], { timeout: "70000" });
        } while (result?.status === "timeout" && now() < deadline);
        // Still running: whatever it has written so far is not the answer.
        if (result?.status === "timeout") return { turnOutcome: "outcome_unknown" };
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

function instanceId(directory) {
  const file = join(directory, "instance-id");
  try {
    writeFileSync(file, randomUUID(), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  return readFileSync(file, "utf8").trim();
}

export function createOr3ChannelPlugin({
  agentId, pluginId, request, connectApprovals, connectQuestions, subscribe, gatewayOrigin, loadFile, resolveStateDir, log,
}) {
  let active;
  // Registered once: OpenClaw takes event subscriptions only while the plugin loads.
  const live = subscribe && createOr3Live();
  if (live) subscribe((event) => live.handle(event));

  async function startAccount(ctx) {
    const directory = join(resolveStateDir(), "or3-channel");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const store = createFileChannelStore(join(directory, "queue.json"));
    const media = gatewayOrigin && createOr3Media({ request, origin: gatewayOrigin, directory });
    let stopped = false;
    const channel = createOr3Channel({
      config: { agentId, sessionMode: ctx.account.sessionMode },
      identity: { pluginId, instanceId: instanceId(directory) },
      store,
      openclaw: createGatewayOpenClaw({
        request,
        agentId,
        live,
        media,
        approvals: connectApprovals && createOr3Approvals({ connect: connectApprovals, log }),
        questions: connectQuestions && createOr3Questions({ connect: connectQuestions, log }),
        stopped: () => stopped,
      }),
      // The connector picks a new port each time it starts.
      transport: {
        deliver: async (envelope, token) => {
          const origin = store.read().callbackOrigin;
          if (!origin) throw new Error("The OR3 connector has not called in yet");
          return createHttpChannelTransport({ baseUrl: origin }).deliver(envelope, token);
        },
      },
      onStatus: ({ lastError }) =>
        ctx.setStatus?.({
          accountId: ctx.accountId,
          running: true,
          connected: Boolean(store.read().credential),
          lastError: lastError ?? null,
        }),
    });
    const server = await startOr3PeerServer({ channel, directory, log });
    active = { channel, media };
    const pump = () => {
      void channel.flushDue().catch(() => log?.warn?.("OR3 delivery retry failed"));
      void channel.resumeAnswers().catch(() => log?.warn?.("OR3 answer collection failed"));
    };
    const timer = setInterval(pump, PUMP_MS);
    timer.unref?.();
    pump();
    try {
      await new Promise((resolve) => {
        if (ctx.abortSignal.aborted) resolve();
        else ctx.abortSignal.addEventListener("abort", resolve, { once: true });
      });
    } finally {
      stopped = true;
      clearInterval(timer);
      if (active?.channel === channel) active = undefined;
      await server.close();
    }
  }

  async function send(context) {
    const { to, text, mediaUrl, deliveryQueueId, deliveryPartIndex, preparedMessageId } = context;
    if (!active) throw new Or3ChannelError("not_connected", "The OR3 channel is not running.");
    const { channel, media } = active;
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
