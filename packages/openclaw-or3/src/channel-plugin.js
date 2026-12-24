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
import { createOr3Approvals } from "./approvals.js";
import { startOr3PeerServer } from "./peer-server.js";

const ADMIN = ["operator.admin"];
const READ = ["operator.read"];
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
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/** The channel contract's OpenClaw access, over the gateway's own RPC methods. */
export function createGatewayOpenClaw({ request, approvals, now = Date.now, stopped = () => false, lateChecks = LATE_CHECKS }) {
  const sessions = new Map();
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

    async dispatch(params) {
      // First, or OpenClaw refuses whatever needs permission before OR3 hears of it.
      await approvals?.open(params.idempotencyKey, params.sessionKey);
      let started = false;
      try {
        const result = await request("chat.send", params, ADMIN);
        started = result?.accepted !== false && (result?.accepted === true || typeof result?.runId === "string");
        return result;
      } finally {
        // Otherwise `awaitReply` closes it.
        if (!started) approvals?.close(params.idempotencyKey);
      }
    },

    async awaitReply({ sessionKey, runId, requestId, message, deadlineAt }) {
      const deadline = deadlineAt ?? now() + OR3_ANSWER_DEADLINE_MS;
      try {
        await approvals?.open(requestId, sessionKey);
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
        if (found.answer !== undefined) return found.answer;
        if (result?.status === "error") return OR3_FAILED_ANSWER;
        // Without the question in the transcript, finding no answer proves nothing.
        return late || !found.asked ? { turnOutcome: "outcome_unknown" } : undefined;
      } finally {
        approvals?.close(requestId);
      }
    },
  };
}

/** The last thing the agent said to this request, before the next one. */
function findAnswer(messages, requestId, message) {
  const mine = (test) => messages.findLastIndex((entry) => entry?.role === "user" && test(entry));
  let asked = mine((entry) => String(entry.idempotencyKey ?? "").startsWith(requestId));
  // The same words may have been sent before, so they only identify a message that carries no ID.
  if (asked < 0) asked = mine((entry) => !entry.idempotencyKey && messageText(entry).includes(message));
  let answer;
  if (asked >= 0) {
    for (const entry of messages.slice(asked + 1)) {
      if (entry?.role === "user") break;
      if (entry?.role === "assistant" && messageText(entry).trim()) answer = messageText(entry);
    }
  }
  return { asked: asked >= 0, answer };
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

export function createOr3ChannelPlugin({ agentId, pluginId, request, connectApprovals, resolveStateDir, log }) {
  let active;

  async function startAccount(ctx) {
    const directory = join(resolveStateDir(), "or3-channel");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const store = createFileChannelStore(join(directory, "queue.json"));
    let stopped = false;
    const channel = createOr3Channel({
      config: { agentId, sessionMode: ctx.account.sessionMode },
      identity: { pluginId, instanceId: instanceId(directory) },
      store,
      openclaw: createGatewayOpenClaw({
        request,
        approvals: connectApprovals && createOr3Approvals({ connect: connectApprovals, log }),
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
    active = channel;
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
      if (active === channel) active = undefined;
      await server.close();
    }
  }

  async function sendText({ to, text, mediaUrl, deliveryQueueId, deliveryPartIndex, preparedMessageId }) {
    if (!active) throw new Or3ChannelError("not_connected", "The OR3 channel is not running.");
    if (mediaUrl) throw new Or3ChannelError("invalid_request", "OR3 chats are text only.");
    const delivery = deliveryQueueId ?? preparedMessageId;
    if (!delivery) {
      // A made-up ID would turn every retry into another message.
      throw new Or3ChannelError("invalid_request", "OpenClaw gave this delivery no stable ID, so it was not sent.");
    }
    const eventId = `or3-delivery-${createHash("sha256")
      .update(JSON.stringify([delivery, deliveryPartIndex ?? 0, to]))
      .digest("hex")}`;
    const result = await active.enqueueBriefing({
      eventId,
      announce: { channel: OR3_CHANNEL_ID, agentId, conversationId: to },
      text,
    });
    if (result.status === "rejected") {
      throw new Or3ChannelError(result.errorCode ?? "rejected", "OR3 refused this delivery.");
    }
    void active.flushDue().catch(() => log?.warn?.("OR3 delivery failed; it stays queued"));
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
    capabilities: { chatTypes: ["direct"] },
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
    outbound: { deliveryMode: "gateway", sendText },
    gateway: { startAccount },
  };
}
