/**
 * Plugin side of the OR3 Channel contract (bidirectional, experimental).
 *
 * OpenClaw specifics are injected so the contract can be tested without a
 * gateway:
 *   openclaw.resolveSessionKey({ agentId, bindingId, conversationId })
 *     Required. Must report the session OpenClaw would really use.
 *   openclaw.transcript.has(sessionKey, eventId, hint) / append(sessionKey, entry)
 *     `append` may return a reference that `has` receives back in `hint.ref`.
 *   openclaw.dispatch(chatSendParams)
 *   openclaw.awaitReply?({ sessionKey, runId, requestId, message, deadlineAt, extend })
 *     Resolves with the agent's answer, which is then sent to that request.
 *     Resolves with nothing when the run finished without text, or with
 *     `{ turnOutcome: "outcome_unknown" }` when it cannot confirm the result by
 *     `deadlineAt`. `extend` moves that while the run is known to be going on. Either way the request is told, so its chat is not left waiting.
 *   openclaw.approvals?.list(sessionKey) / decide(sessionKey, id, decision)
 *   openclaw.questions?.list(sessionKey) / answer(sessionKey, id, answers)
 *     What the agent asks in the chats that are waiting for an answer.
 *   openclaw.live?.read(requestId, after)
 *     What the agent is doing for a request, as it happens.
 *   openclaw.abort?({ sessionKey, runId })
 *     True only when this stopped the run.
 *   openclaw.settings?({ sessionKey, modelId, effortId })
 *     The chat's models, thinking levels and commands, after at most one change.
 *   openclaw.checkCommand?(text)
 *     "run", "refuse", or "text" when OpenClaw has no such command.
 *   openclaw.media?.load(sessionKey, file) / sweep(needed)
 *     The bytes of a file the agent sends.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { fitMedia, MAX_MEDIA_BYTES, MAX_MEDIA_FILES } from "./media.js";

export const OR3_CHANNEL_ID = "or3";
export const OR3_SESSION_MODE = "per-conversation";
export const OR3_ANSWER_DEADLINE_MS = 30 * 60_000;
/** What a request is told when there is no answer text to send it. */
export const OR3_OUTCOME_NOTICES = Object.freeze({
  completed_no_reply: "OpenClaw finished without a text reply.",
  outcome_unknown: "OR3 could not confirm the result of this request. Check OpenClaw before asking again.",
});

const MAX_TEXT_BYTES = 64 * 1024;
const MAX_HISTORY = 2_000;
const MAX_REPLIES = 1_000;
const MAX_REFUSALS = 100;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 5 * 60_000;
const MEDIA_ATTEMPTS = 3;

export class Or3ChannelError extends Error {
  constructor(code, message, remediation) {
    super(message);
    this.name = "Or3ChannelError";
    this.code = code;
    this.remediation = remediation;
  }
}

// Kept identical to agent-connector's channel-text-guard.ts (parity test there).
const DECISIONS = new Set(["allow", "once", "allow-once", "allowonce", "always", "allow-always", "allowalways", "deny", "reject", "block"]);
const APPROVAL_NAME = /^(?:approve.*|approvals|exec-approv.*|allow(?:-.*)?|deny)$/;
const ADMIN_NAME = /^(?:config|gateway|plugins?|restart|update|elevated?|elev|exec|reset-auth|mcp|debug|allowlist|bash|login|pair|phone|acp|send|openclaw|diagnostics|activation|session|queue|reset|new)$/;
const COMMAND_WORD = /(?<!\S)\/[ \t]*([^\s/:@]+)(?=$|[\s:@])/gu;
const STANDALONE_PERMISSION = /^(?:approve|(?:allow|approve)[\s_-]*(?:once|always|all)|always[\s_-]*(?:allow|approve))$/;

function blocked(category, command) {
  const approval = category === "approval";
  return {
    allowed: false,
    code: "privileged_command_blocked",
    category,
    command: command.slice(0, 32),
    message: approval
      ? "Approvals cannot be typed into chat. Nothing was sent."
      : "This command cannot be used from chat. Nothing was sent.",
    remediation: approval
      ? "Use the approval card shown with the request on a trusted screen."
      : "Use it on the computer running your agent.",
  };
}

/** Every command word in a message. OpenClaw also reads `/ name`, `/name:` and later ones. */
export function commandWords(text) {
  return [...text.matchAll(COMMAND_WORD)].map((match) => match[1].toLowerCase());
}

/**
 * Applies to every sender, administrators included. A message that starts with
 * a command comes back with its `command`; anything else is only ever words,
 * because it is sent with OpenClaw's command parsing switched off.
 */
export function guardOutboundChannelText(text) {
  const normalized = text.normalize("NFKC").replace(/(?![\t\n\r])[\p{Cc}\p{Cf}]/gu, "");
  const trimmed = normalized.trim();
  if (trimmed.startsWith("!")) return blocked("shell", "!");

  const leading = /^\/[ \t]*([^\s/:@]+)(?=$|[\s:@])/u.exec(trimmed);
  if (leading) {
    for (const name of commandWords(trimmed)) {
      if (APPROVAL_NAME.test(name)) return blocked("approval", `/${name}`);
      if (ADMIN_NAME.test(name)) return blocked("admin", `/${name}`);
    }
    return { allowed: true, command: leading[1].toLowerCase() };
  }

  const words = trimmed.toLowerCase().split(/\s+/);
  if (words[0] === "approve" && (DECISIONS.has(words[1] ?? "") || DECISIONS.has(words[2] ?? ""))) {
    return blocked("approval", "approve");
  }
  const bare = trimmed.toLowerCase().replace(/[^\p{L}\p{N}]+$/u, "");
  if (STANDALONE_PERMISSION.test(bare) || /^exec[\s_-]*approve\b/.test(bare)) return blocked("approval", "approve");
  return { allowed: true };
}

export function validateOr3ChannelConfig(config) {
  const sessionMode = config?.sessionMode;
  if (sessionMode !== OR3_SESSION_MODE) {
    const shown = typeof sessionMode === "string" && /^[a-z-]{1,40}$/.test(sessionMode) ? `"${sessionMode}"` : "not set";
    throw new Or3ChannelError(
      "incompatible_session_isolation",
      `The OR3 channel will not start: sessionMode is ${shown}, so two chats could share one memory.`,
      'Set sessionMode to "per-conversation". OpenClaw\'s main, per-peer and per-channel-peer scopes separate senders, not chats.',
    );
  }
  const agentId = config.agentId;
  if (typeof agentId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agentId)) {
    throw new Or3ChannelError("invalid_config", "The OR3 channel needs an explicit lowercase agentId.");
  }
  return { agentId, sessionMode };
}

export function or3ChannelSessionKey(agentId, bindingId, conversationId) {
  const digest = createHash("sha256").update(JSON.stringify([bindingId, conversationId]), "utf8").digest("hex");
  return `agent:${agentId}:or3:direct:${digest}`;
}

const emptyState = () => ({
  credential: null,
  callbackOrigin: null,
  // What the connector said it can do. Older ones say nothing.
  connectorFeatures: [],
  outbound: [],
  // Acknowledged deliveries, without their text, for de-duplication and reply targets.
  history: [],
  replies: {},
  refusals: [],
});

export function createMemoryChannelStore() {
  let state = emptyState();
  return {
    read: () => structuredClone(state),
    write: (next) => {
      state = structuredClone(next);
    },
  };
}

/** Atomic, owner-only JSON file for the delivery queue and reply ledger. */
export function createFileChannelStore(path) {
  return {
    read() {
      try {
        return { ...emptyState(), ...JSON.parse(readFileSync(path, "utf8")) };
      } catch (error) {
        // A corrupt file must stop the channel, never silently reset the ledger.
        if (error?.code === "ENOENT") return emptyState();
        throw error;
      }
    },
    write(state) {
      const payload = Buffer.from(JSON.stringify(state), "utf8");
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
      const file = openSync(temporary, "wx", 0o600);
      try {
        try {
          // On a nearly full disk a write can store only part of the data without failing.
          for (let offset = 0; offset < payload.length; ) {
            const written = writeSync(file, payload, offset, payload.length - offset);
            if (written <= 0) throw new Error("The OR3 delivery queue could not be saved.");
            offset += written;
          }
          fsyncSync(file);
        } finally {
          closeSync(file);
        }
        renameSync(temporary, path);
      } catch (error) {
        try {
          rmSync(temporary, { force: true });
        } catch {
          // The failed write is what matters to the caller.
        }
        throw error;
      }
    },
  };
}

/** Delivers to the connector's loopback endpoint. The token never leaves this computer. */
export function createHttpChannelTransport({ baseUrl, fetch: request = globalThis.fetch }) {
  const url = new URL("/channel/v1/events", baseUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Or3ChannelError("invalid_config", "The OR3 connector must be addressed over local loopback.");
  }
  return {
    async deliver(envelope, token) {
      const response = await request(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(envelope),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok) return body;
      throw Object.assign(new Error("The OR3 connector refused the message"), {
        status: response.status,
        code: body?.error?.code,
      });
    },
  };
}

function required(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Or3ChannelError("invalid_request", `${name} is required`);
  }
  return value;
}

const hash = (value) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

const contentHash = (conversationId, text, replyToRequestId, media) =>
  hash([conversationId, text, replyToRequestId ?? null, ...(media.length ? [media.map((file) => file.artifactId ?? file.saved)] : [])]);

/** Files the owner attached, as OpenClaw takes them. */
function readAttachments(value) {
  if (value === undefined) return [];
  const invalid = new Or3ChannelError("invalid_request", "These attachments are not valid.");
  if (!Array.isArray(value) || value.length > MAX_MEDIA_FILES) throw invalid;
  let room = Math.ceil(MAX_MEDIA_BYTES / 3) * 4 + 4 * value.length;
  return value.map((file) => {
    const { name, mimeType, dataBase64 } = file ?? {};
    if (![name, mimeType, dataBase64].every((part) => typeof part === "string" && part)) throw invalid;
    room -= dataBase64.length;
    if (room < 0) throw invalid;
    return { type: mimeType.startsWith("image/") ? "image" : "file", mimeType, fileName: name, content: dataBase64 };
  });
}

function clip(text) {
  if (Buffer.byteLength(text, "utf8") <= MAX_TEXT_BYTES) return text;
  const note = "\n\n[Shortened: the full answer is in OpenClaw.]";
  const head = Buffer.from(text, "utf8").subarray(0, MAX_TEXT_BYTES - Buffer.byteLength(note));
  return head.toString("utf8").replace(/\uFFFD$/u, "") + note;
}

/** Drops the oldest history, but never the newest delivery of a conversation. */
function pruneState(state) {
  const done = (item) => item.status === "delivered" && item.recorded;
  for (const item of state.outbound.filter(done)) {
    state.history.push({
      bindingId: item.bindingId,
      eventId: item.eventId,
      conversationId: item.conversationId,
      sessionKey: item.sessionKey,
      kind: item.kind,
      fingerprint: item.fingerprint,
      transcriptRef: item.transcriptRef,
    });
  }
  state.outbound = state.outbound.filter((item) => !done(item));

  let excess = state.history.length - MAX_HISTORY;
  if (excess > 0) {
    const newest = new Map(state.history.map((item) => [item.conversationId, item]));
    state.history = state.history.filter((item) => {
      if (excess <= 0 || newest.get(item.conversationId) === item) return true;
      excess -= 1;
      return false;
    });
  }
  const rejected = state.outbound.filter((item) => item.status === "rejected");
  const dropped = new Set(rejected.slice(0, Math.max(0, rejected.length - MAX_REFUSALS)));
  if (dropped.size) state.outbound = state.outbound.filter((item) => !dropped.has(item));

  const keys = Object.keys(state.replies);
  let extra = keys.length - MAX_REPLIES;
  for (const key of keys) {
    if (extra <= 0) break;
    const reply = state.replies[key];
    if (reply.status === "executing" || reply.answer === "awaiting") continue;
    delete state.replies[key];
    extra -= 1;
  }
}

export function createOr3Channel({ config, identity, store, openclaw, transport, now = Date.now, onStatus }) {
  const { agentId, sessionMode } = validateOr3ChannelConfig(config);
  if (!store || !openclaw?.transcript || typeof openclaw.dispatch !== "function") {
    throw new Or3ChannelError("invalid_config", "The OR3 channel needs durable storage and OpenClaw transcript and dispatch access.");
  }
  if (typeof openclaw.resolveSessionKey !== "function") {
    throw new Or3ChannelError(
      "incompatible_session_isolation",
      "The OR3 channel will not start: it cannot ask OpenClaw which session a chat would use.",
      "Run the channel inside an OpenClaw gateway that provides a session resolver.",
    );
  }
  const pluginIdentity = {
    pluginId: required(identity?.pluginId, "pluginId"),
    instanceId: required(identity?.instanceId, "instanceId"),
    agentId,
  };
  const routeSession = async (bindingId, conversationId) =>
    openclaw.resolveSessionKey({ agentId, bindingId, conversationId });

  // Every state change is a synchronous read-modify-write, so it cannot interleave.
  const update = (change) => {
    const state = { ...emptyState(), ...store.read() };
    const result = change(state);
    store.write(state);
    return result;
  };
  const read = () => ({ ...emptyState(), ...store.read() });
  const executing = new Set();
  const collecting = new Set();
  /** Requests from before this start. OpenClaw picks such work up in a new run and sends what it says like any other message. */
  const inherited = new Set(Object.entries(read().replies).filter(([, item]) => item.answer === "awaiting").map(([key]) => key));
  let flushing = Promise.resolve();
  let recording = Promise.resolve();
  let lastError;

  const diagnostics = () => {
    const { outbound, refusals } = read();
    return {
      pending: outbound.filter((item) => item.status === "pending").length,
      rejected: refusals.map(({ eventId, conversationId, code }) => ({ eventId, conversationId, code })),
      ...(lastError ? { lastError } : {}),
    };
  };
  const report = () => {
    try {
      onStatus?.(diagnostics());
    } catch {
      // Status is advisory; it must not interrupt delivery.
    }
  };
  const refuse = (state, eventId, conversationId, code) => {
    state.refusals = [...state.refusals, { eventId, conversationId, code, at: now() }].slice(-MAX_REFUSALS);
    lastError = code;
  };

  const patchEntry = (bindingId, eventId, patch) =>
    update((state) => {
      const entry = state.outbound.find((item) => item.bindingId === bindingId && item.eventId === eventId);
      if (entry) Object.assign(entry, patch);
    });

  const sessionFor = async (bindingId, conversationId) => {
    const expected = or3ChannelSessionKey(agentId, bindingId, conversationId);
    if ((await routeSession(bindingId, conversationId)) !== expected) {
      throw new Or3ChannelError("session_isolation_violation", "OpenClaw would route this chat into a different session.");
    }
    return expected;
  };

  /** Appends a delivered briefing once, then reads it back before trusting it. */
  const recordBriefing = (entry) => {
    const run = recording.then(async () => {
      const { transcript } = openclaw;
      const text = [entry.text, entry.media?.length && `Sent ${entry.media.map((file) => file.name).join(", ")}.`]
        .filter(Boolean).join("\n\n");
      const hint = { ref: entry.transcriptRef, text };
      if (!(await transcript.has(entry.sessionKey, entry.eventId, hint))) {
        const ref = await transcript.append(entry.sessionKey, {
          eventId: entry.eventId,
          role: "assistant",
          text,
          timestamp: entry.timestamp,
        });
        if (typeof ref === "string") {
          hint.ref = ref;
          patchEntry(entry.bindingId, entry.eventId, { transcriptRef: ref });
        }
        if (!(await transcript.has(entry.sessionKey, entry.eventId, hint))) {
          throw new Or3ChannelError("context_missing", "The briefing is not in the agent's conversation yet.");
        }
      }
      patchEntry(entry.bindingId, entry.eventId, { recorded: true });
    });
    recording = run.catch(() => undefined);
    return run;
  };

  async function enqueue(kind, input) {
    const credential = read().credential;
    if (!credential) throw new Or3ChannelError("not_connected", "Connect this agent to OR3 first.");
    const { announce } = input;
    // Never guess a destination from the "last" chat.
    if (announce?.channel !== OR3_CHANNEL_ID || announce.agentId !== agentId || !announce.conversationId) {
      throw new Or3ChannelError("invalid_destination", "A delivery needs an explicit OR3 conversation for this same agent.");
    }
    const conversationId = required(announce.conversationId, "conversationId");
    const { text, media } = fitMedia(input.text ?? "", input.media, Boolean(openclaw.media));
    if (!media.length) required(text, "text");
    const replyToRequestId =
      input.replyToRequestId === undefined ? undefined : required(input.replyToRequestId, "replyToRequestId");
    const { turnOutcome } = input;
    if (turnOutcome !== undefined && (!Object.hasOwn(OR3_OUTCOME_NOTICES, turnOutcome) || replyToRequestId === undefined)) {
      throw new Or3ChannelError("invalid_request", "A turn outcome must be a known value and name its request.");
    }
    // A retried job must produce the same ID, so it can never be derived from the clock.
    const eventId =
      input.eventId !== undefined
        ? required(input.eventId, "eventId")
        : `or3-${hash([credential.bindingId, conversationId, input.jobId ?? null, required(input.runId, "A stable runId or eventId")])}`;
    const sessionKey = await sessionFor(credential.bindingId, conversationId);
    const fingerprint = contentHash(conversationId, text, replyToRequestId, media);
    return update((state) => {
      const same = (item) => item.bindingId === credential.bindingId && item.eventId === eventId;
      const existing = state.outbound.find(same) ?? state.history.find(same);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new Or3ChannelError("event_id_conflict", "This event ID already belongs to another message.");
        }
        return existing.status === "rejected"
          ? { eventId, status: "rejected", errorCode: existing.errorCode }
          : { eventId, status: existing.status ?? "delivered" };
      }
      state.outbound.push({
        kind,
        bindingId: credential.bindingId,
        eventId,
        conversationId,
        sessionKey,
        text,
        ...(media.length ? { media } : {}),
        ...(replyToRequestId === undefined ? {} : { replyToRequestId }),
        ...(turnOutcome === undefined ? {} : { turnOutcome }),
        fingerprint,
        timestamp: input.timestamp ?? now(),
        status: "pending",
        // An agent's own answer is already part of its session.
        recorded: kind === "answer",
        attempts: 0,
        nextAttemptAt: 0,
      });
      return { eventId, status: "pending" };
    });
  }

  const envelopeFor = (entry, files) => ({
    eventId: entry.eventId,
    conversationId: entry.conversationId,
    senderBindingId: entry.bindingId,
    sessionKey: entry.sessionKey,
    timestamp: entry.timestamp,
    content: { type: "text", text: entry.text },
    ...(files.length ? { media: files } : {}),
    ...(entry.replyToRequestId === undefined ? {} : { replyToRequestId: entry.replyToRequestId }),
    ...(entry.turnOutcome === undefined ? {} : { turnOutcome: entry.turnOutcome }),
  });

  /** A message is never held back for a file that cannot be read. */
  async function withFiles(entry) {
    if (!entry.media?.length) return { entry, files: [] };
    if (read().connectorFeatures.includes("media")) {
      let files;
      try {
        files = await Promise.all(entry.media.map((file) => openclaw.media.load(entry.sessionKey, file)));
      } catch (error) {
        // Counted apart from `attempts`, which also grows while the connector is away.
        const mediaAttempts = (entry.mediaAttempts ?? 0) + 1;
        if (mediaAttempts < MEDIA_ATTEMPTS) {
          patchEntry(entry.bindingId, entry.eventId, { mediaAttempts });
          throw error;
        }
      }
      if (files) {
        // Only failures in a row count.
        if (entry.mediaAttempts) patchEntry(entry.bindingId, entry.eventId, { mediaAttempts: undefined });
        return { entry: { ...entry, mediaAttempts: undefined }, files };
      }
    }
    const { text } = fitMedia(entry.text, entry.media, false);
    // Stored, so that a retry sends exactly the same message.
    patchEntry(entry.bindingId, entry.eventId, { text, media: undefined, mediaAttempts: undefined });
    return { entry: { ...entry, text, media: undefined }, files: [] };
  }

  /** "delivered", "rejected", "retry" or "blocked" (the credential is refused). */
  async function send(queued, token) {
    let entry = queued;
    try {
      const ready = await withFiles(queued);
      entry = ready.entry;
      const ack = await transport.deliver(envelopeFor(entry, ready.files), token);
      if (ack?.eventId !== entry.eventId || !["persisted", "duplicate"].includes(ack.status)) return "retry";
      patchEntry(entry.bindingId, entry.eventId, { status: "delivered" });
      lastError = undefined;
      return "delivered";
    } catch (error) {
      // An outcome notice means nothing without its request, so it is never resent on its own.
      if (error?.code === "reply_correlation_rejected" && entry.replyToRequestId !== undefined && !entry.turnOutcome) {
        // The request is no longer open. Keep the text: send it as a new message.
        const { replyToRequestId: _stale, ...plain } = entry;
        update((state) => {
          const stored = state.outbound.find((item) => item.bindingId === entry.bindingId && item.eventId === entry.eventId);
          if (stored) delete stored.replyToRequestId;
          refuse(state, entry.eventId, entry.conversationId, error.code);
        });
        return send(plain, token);
      }
      // Bad content is final. A bad credential blocks everything. Else retry.
      if ([400, 409, 422].includes(error?.status)) {
        update((state) => {
          const stored = state.outbound.find((item) => item.bindingId === entry.bindingId && item.eventId === entry.eventId);
          if (stored) Object.assign(stored, { status: "rejected", errorCode: error.code });
          refuse(state, entry.eventId, entry.conversationId, error.code ?? "rejected");
        });
        return "rejected";
      }
      const blocked = [401, 403].includes(error?.status);
      lastError = blocked ? "unauthorized" : "connector_unreachable";
      return blocked ? "blocked" : "retry";
    }
  }

  async function flushOnce(force) {
    const { credential, outbound } = read();
    if (!credential) return { delivered: 0, pending: outbound.length };
    let delivered = 0;
    // Entries stay with the binding that created them; a later owner never gets them.
    for (const entry of outbound.filter((item) => item.bindingId === credential.bindingId)) {
      if (entry.status === "rejected") continue;
      if (entry.status === "pending") {
        if (!force && entry.nextAttemptAt > now()) continue;
        const attempts = entry.attempts + 1;
        patchEntry(entry.bindingId, entry.eventId, {
          attempts,
          nextAttemptAt: now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 20)),
        });
        const result = await send(entry, credential.token);
        if (result === "blocked") break;
        if (result !== "delivered") continue;
        delivered += 1;
      }
      if (!entry.recorded) {
        // A failed transcript write is retried on the next flush or reply.
        const current = read().outbound.find((item) => item.bindingId === entry.bindingId && item.eventId === entry.eventId);
        if (current) await recordBriefing(current).catch(() => undefined);
      }
    }
    update(pruneState);
    openclaw.media?.sweep(new Set(
      read().outbound.filter((item) => item.status === "pending").flatMap((item) => (item.media ?? []).map((file) => file.saved)),
    ));
    const pending = read().outbound.filter((item) => item.status === "pending").length;
    report();
    return { delivered, pending };
  }

  const run = (force) => {
    const next = flushing.then(() => flushOnce(force));
    flushing = next.catch(() => undefined);
    return next;
  };

  /** Sends the agent's answer back to the request that asked for it. */
  async function collectAnswer(ledgerKey) {
    if (!openclaw.awaitReply || collecting.has(ledgerKey)) return;
    collecting.add(ledgerKey);
    try {
      const item = read().replies[ledgerKey];
      if (item?.answer !== "awaiting") return;
      const [bindingId, requestId] = JSON.parse(ledgerKey);
      // Kept in the ledger, so a restarting gateway cannot postpone the deadline forever.
      let deadlineAt = item.deadlineAt ?? now() + OR3_ANSWER_DEADLINE_MS;
      let result;
      try {
        result = await openclaw.awaitReply({
          sessionKey: item.sessionKey,
          runId: item.runId,
          requestId,
          message: item.message,
          deadlineAt,
          extend: (later) => {
            deadlineAt = later;
            update((state) => {
              const stored = state.replies[ledgerKey];
              if (stored?.answer === "awaiting") stored.deadlineAt = later;
            });
          },
        });
      } catch (error) {
        if (now() < deadlineAt) throw error;
        result = { turnOutcome: "outcome_unknown" };
      }
      // Disconnected or re-paired while the agent worked: the answer has no home.
      if (read().credential?.bindingId !== bindingId) return;
      // Stopped by the owner, who no longer expects an answer.
      if (read().replies[ledgerKey]?.answer !== "awaiting") return;
      const media = Array.isArray(result?.media) ? result.media : [];
      const said = typeof result === "string" ? result : result?.text;
      const text = typeof said === "string" && (said.trim() || media.length) ? said : undefined;
      const turnOutcome = text !== undefined
        ? undefined
        : result?.turnOutcome === "outcome_unknown" ? "outcome_unknown" : "completed_no_reply";
      await enqueue("answer", {
        eventId: `or3-${turnOutcome ?? "answer"}-${requestId}`,
        replyToRequestId: requestId,
        turnOutcome,
        announce: { channel: OR3_CHANNEL_ID, agentId, conversationId: item.conversationId },
        text: text === undefined ? OR3_OUTCOME_NOTICES[turnOutcome] : clip(text),
        media,
      });
      update((state) => {
        const stored = state.replies[ledgerKey];
        if (stored) {
          stored.answer = text !== undefined ? "queued" : turnOutcome === "completed_no_reply" ? "none" : "unknown";
          delete stored.message;
          delete stored.deadlineAt;
        }
      });
      await run(false);
    } catch {
      // Left as awaiting; `resumeAnswers` asks again.
      lastError = "answer_not_collected";
      report();
    } finally {
      collecting.delete(ledgerKey);
    }
  }

  /** A request of the current connection that the agent is still working on. */
  const waiting = (bindingId, requestId) => {
    const { credential, replies } = read();
    const key = JSON.stringify([bindingId, requestId]);
    if (credential?.bindingId !== bindingId || !Object.hasOwn(replies, key)) return undefined;
    return replies[key].answer === "awaiting" ? replies[key] : undefined;
  };

  return {
    async describe() {
      const { credential } = read();
      return {
        identity: { ...pluginIdentity },
        capabilities: { proactiveMessages: true, scheduling: true, sessionIsolationMode: sessionMode },
        // Beside the capabilities, whose fields older connectors check exactly.
        approvals: Boolean(openclaw.approvals),
        features: [
          openclaw.live && "live",
          openclaw.abort && "stop",
          openclaw.settings && "settings",
          openclaw.questions && "questions",
          "attachments",
        ].filter(Boolean),
        ...(credential
          ? { credential: { bindingId: credential.bindingId, authorizationGeneration: credential.authorizationGeneration } }
          : {}),
      };
    },

    resolveSessionKey: ({ bindingId, conversationId }) => routeSession(bindingId, conversationId),

    async applyCredential({ bindingId, token, authorizationGeneration }, callbackOrigin) {
      if (callbackOrigin !== undefined) createHttpChannelTransport({ baseUrl: callbackOrigin });
      update((state) => {
        if (callbackOrigin !== undefined) state.callbackOrigin = callbackOrigin;
        if (state.credential && state.credential.bindingId !== bindingId) {
          for (const item of state.outbound) {
            if (item.bindingId === bindingId || item.status !== "pending") continue;
            Object.assign(item, { status: "rejected", errorCode: "binding_replaced" });
            refuse(state, item.eventId, item.conversationId, "binding_replaced");
          }
        }
        state.credential = { bindingId, token, authorizationGeneration };
      });
      lastError = undefined;
      report();
    },

    /** Where the connector accepts deliveries. It changes when the connector restarts. */
    async setCallbackOrigin(origin, features) {
      createHttpChannelTransport({ baseUrl: origin });
      update((state) => {
        state.callbackOrigin = origin;
        if (features) state.connectorFeatures = Array.isArray(features) ? features.filter((name) => typeof name === "string").slice(0, 20) : [];
      });
    },

    /** OpenClaw names a chat by its session when it writes there on its own, such as for a reminder. */
    conversationFor(target) {
      if (!target.startsWith("agent:")) return target;
      const { credential, replies, outbound, history } = read();
      const mine = Object.entries(replies)
        .filter(([key]) => JSON.parse(key)[0] === credential?.bindingId)
        .map(([, item]) => item);
      const known = mine.find((item) => item.sessionKey === target) ?? [...outbound, ...history].find(
        (item) => item.bindingId === credential?.bindingId && item.sessionKey === target,
      );
      if (!known) throw new Or3ChannelError("invalid_destination", "This is not one of the chats OR3 knows.");
      return known.conversationId;
    },

    diagnostics: async () => diagnostics(),

    /**
     * Persists first; `flush` sends and retries with the same event ID. A
     * scheduled job must pass the `runId` of that run, or its own `eventId`.
     */
    async enqueueBriefing(input) {
      const { credential, replies, outbound, history } = read();
      const prior = [...outbound, ...history].find(({ eventId }) => eventId === input.eventId);
      const key = !prior && credential && [...inherited].find((item) => replies[item]?.answer === "awaiting" &&
        JSON.parse(item)[0] === credential.bindingId && replies[item].conversationId === input.announce?.conversationId);
      if (!key) return enqueue("briefing", prior ? { ...input, replyToRequestId: prior.replyToRequestId } : input);
      // The chat is still waiting for this. Without it, the request would stay open beside its own answer.
      const result = await enqueue("answer", { ...input, replyToRequestId: JSON.parse(key)[1] });
      update((state) => {
        if (state.replies[key]) state.replies[key].answer = "queued";
      });
      return result;
    },
    enqueueAnswer: (input) => enqueue("answer", input),

    /** Sends everything pending now. */
    flush: () => run(true),
    /**
     * The connector is ready for deliveries again: failures from while it was
     * away no longer count towards the backoff, and everything pending goes now.
     */
    flushAfterReconnect() {
      // Queued behind a running flush, which would otherwise restore its own delay.
      flushing = flushing.then(() =>
        update((state) => {
          for (const item of state.outbound) {
            if (item.bindingId === state.credential?.bindingId && item.status === "pending") {
              Object.assign(item, { attempts: 0, mediaAttempts: undefined, nextAttemptAt: 0 });
            }
          }
        }),
      ).catch(() => undefined);
      return run(true);
    },
    /** For the scheduler: honours exponential backoff after failures. */
    flushDue: () => run(false),

    /** Collects answers still owed after a restart. */
    async resumeAnswers() {
      const keys = Object.entries(read().replies)
        .filter(([, item]) => item.answer === "awaiting")
        .map(([key]) => key);
      await Promise.all(keys.map(collectAnswer));
    },

    pending: () => read().outbound.filter((item) => item.status !== "delivered" || !item.recorded),

    async deliverReply(reply) {
      const reject = (code) => ({ status: "rejected", code });
      const { credential, replies, outbound, history } = read();
      if (!credential || reply.bindingId !== credential.bindingId) return reject("unauthorized");
      if (reply.authorizationGeneration !== credential.authorizationGeneration) return reject("stale_authorization");
      const attachments = readAttachments(reply.attachments);
      const message = attachments.length ? String(reply.text ?? "") : required(reply.text, "text");
      const guard = guardOutboundChannelText(message);
      if (!guard.allowed) return reject(guard.code);

      const requestId = required(reply.requestId, "requestId");
      const conversationId = required(reply.conversationId, "conversationId");
      const fingerprint = hash([reply.bindingId, conversationId, reply.replyTargetEventId ?? null, reply.remoteSessionKey, message, ...(attachments.length ? [hash(attachments)] : [])]);
      const ledgerKey = JSON.stringify([reply.bindingId, requestId]);
      const known = Object.hasOwn(replies, ledgerKey) ? replies[ledgerKey] : undefined;
      if (known) {
        if (known.fingerprint !== fingerprint) return reject("request_id_conflict");
        if (known.status === "accepted") return { status: "accepted" };
        if (known.status === "rejected") return reject(known.code);
        return { status: "uncertain" };
      }
      if (executing.has(ledgerKey)) return { status: "uncertain" };
      executing.add(ledgerKey);
      const refused = (code) => {
        update((state) => refuse(state, reply.replyTargetEventId ?? requestId, conversationId, code));
        report();
        return reject(code);
      };
      try {
        let command = "text";
        if (guard.command) {
          try {
            command = (await openclaw.checkCommand?.(message)) ?? "refuse";
          } catch {
            return refused("agent_rejected");
          }
          if (command === "refuse") return reject("privileged_command_blocked");
        }
        // Without a target the owner is writing first; the chat gets its own session.
        const owned = (item) => item.bindingId === reply.bindingId && item.eventId === reply.replyTargetEventId;
        const target = outbound.find(owned) ?? history.find(owned);
        let sessionKey;
        try {
          sessionKey = await sessionFor(reply.bindingId, conversationId);
          if (
            reply.remoteSessionKey !== sessionKey ||
            (reply.replyTargetEventId !== undefined &&
              (!target || target.conversationId !== conversationId || target.sessionKey !== sessionKey))
          ) {
            return refused("destination_mismatch");
          }
          // The host may hold a briefing whose ack was lost before OpenClaw
          // recorded it. Put it in context before the follow-up runs.
          const missing = read().outbound.filter(
            (item) =>
              item.bindingId === reply.bindingId &&
              item.sessionKey === sessionKey &&
              !item.recorded &&
              (item.status === "delivered" || item.eventId === target?.eventId),
          );
          for (const entry of missing) await recordBriefing(entry);
          if (target?.kind === "briefing") {
            const current = read().outbound.find(owned);
            const hint = { ref: current?.transcriptRef ?? target.transcriptRef, text: current?.text };
            if (!(await openclaw.transcript.has(sessionKey, target.eventId, hint))) return refused("context_missing");
          }
        } catch (error) {
          // Nothing was dispatched, so this is a definite refusal.
          return refused(error instanceof Or3ChannelError ? error.code : "context_missing");
        }

        const settle = (status, extra = {}) =>
          update((state) => {
            state.replies[ledgerKey] = { status, fingerprint, ...extra };
          });
        settle("executing");
        try {
          const result = await openclaw.dispatch({
            sessionKey,
            message,
            deliver: false,
            idempotencyKey: requestId,
            ...(attachments.length ? { attachments } : {}),
            // OpenClaw's own switch: no slash, directive or approval parsing.
            ...(command === "run" ? {} : { suppressCommandInterpretation: true }),
          });
          if (result?.accepted === false) {
            settle("rejected", { code: "agent_rejected" });
            return refused("agent_rejected");
          }
          if (result?.accepted !== true && typeof result?.runId !== "string") {
            settle("uncertain");
            return { status: "uncertain" };
          }
          settle(
            "accepted",
            openclaw.awaitReply
              ? {
                  answer: "awaiting",
                  runId: result.runId ?? requestId,
                  conversationId,
                  sessionKey,
                  message,
                  deadlineAt: now() + OR3_ANSWER_DEADLINE_MS,
                }
              : {},
          );
          // Let the acknowledgement reach the host before the answer can.
          if (openclaw.awaitReply) setImmediate(() => void collectAnswer(ledgerKey));
          return { status: "accepted" };
        } catch {
          settle("uncertain");
          return { status: "uncertain" };
        }
      } finally {
        executing.delete(ledgerKey);
      }
    },

    /** What OpenClaw is asking permission for in the chat this request belongs to. */
    pendingApprovals({ bindingId, requestId }) {
      const item = waiting(bindingId, requestId);
      return { approvals: (item && openclaw.approvals?.list(item.sessionKey)) ?? [] };
    },

    /** The owner's decision from OR3's permission card. Only ever for this one action. */
    async decideApproval({ bindingId, requestId, approvalId, decision, authorizationGeneration }) {
      if (decision !== "allow-once" && decision !== "deny") {
        throw new Or3ChannelError("invalid_request", "A decision must be allow-once or deny.");
      }
      const item = waiting(bindingId, requestId);
      const current = read().credential?.authorizationGeneration === authorizationGeneration;
      if (!item || !openclaw.approvals || (decision !== "deny" && !current)) return { status: "rejected" };
      const decided = await openclaw.approvals.decide(item.sessionKey, required(approvalId, "approvalId"), decision);
      return { status: decided ? "accepted" : "rejected" };
    },

    /** Questions from the agent in the chat this request belongs to. */
    pendingQuestions({ bindingId, requestId }) {
      const item = waiting(bindingId, requestId);
      return (item && openclaw.questions?.list(item.sessionKey)) ?? [];
    },

    /** The owner's answer from OR3's question card. It cannot approve anything. */
    async answerQuestion({ bindingId, requestId, questionId, answers, authorizationGeneration }) {
      if (answers === undefined || typeof answers !== "object" || Array.isArray(answers)) {
        throw new Or3ChannelError("invalid_request", "Answers must be an object, or null to skip.");
      }
      const item = waiting(bindingId, requestId);
      const current = read().credential?.authorizationGeneration === authorizationGeneration;
      if (!item || !openclaw.questions || (answers !== null && !current)) return { status: "rejected" };
      const answered = await openclaw.questions.answer(item.sessionKey, required(questionId, "questionId"), answers);
      return { status: answered ? "accepted" : "rejected" };
    },

    /** Live progress of a request. It waits for something new, so call it in a loop. */
    async readEvents({ bindingId, requestId, after }) {
      const { credential, replies } = read();
      const seq = Number.isSafeInteger(after) && after > 0 ? after : 0;
      if (!openclaw.live || credential?.bindingId !== bindingId || !Object.hasOwn(replies, JSON.stringify([bindingId, requestId]))) {
        return { events: [], seq, done: true, known: false };
      }
      return openclaw.live.read(requestId, seq);
    },

    async stopReply({ bindingId, requestId }) {
      const item = waiting(bindingId, requestId);
      if (!item || !openclaw.abort) return { status: "not_running" };
      const key = JSON.stringify([bindingId, requestId]);
      const mark = (answer) => update((state) => {
        if (state.replies[key]) state.replies[key].answer = answer;
      });
      // First, or the unfinished text would be sent as the answer.
      mark("stopped");
      let stopped = false;
      try {
        // The original run ended with the old gateway. Whatever continues it has another ID, or none does.
        if (inherited.has(key)) stopped = (await openclaw.abort({ sessionKey: item.sessionKey }), true);
        else stopped = await openclaw.abort({ sessionKey: item.sessionKey, runId: item.runId });
      } finally {
        if (!stopped) {
          // It had just finished, or may still be running: its answer is still wanted.
          mark("awaiting");
          void collectAnswer(key);
        }
      }
      return { status: stopped ? "stopped" : "not_running" };
    },

    /** What a chat can use: models, thinking levels and commands. Reading it leaves no trace in OpenClaw. */
    async chatSettings({ bindingId, conversationId, authorizationGeneration, modelId, effortId }) {
      const { credential } = read();
      if (!credential || bindingId !== credential.bindingId) throw new Or3ChannelError("unauthorized", "Not connected.");
      if (authorizationGeneration !== credential.authorizationGeneration) {
        throw new Or3ChannelError("stale_authorization", "The connection changed.");
      }
      if (!openclaw.settings || (modelId !== undefined && effortId !== undefined)) {
        throw new Or3ChannelError("invalid_request", "Change one setting at a time.");
      }
      required(conversationId, "conversationId");
      const sessionKey = modelId === undefined && effortId === undefined
        ? or3ChannelSessionKey(agentId, bindingId, conversationId)
        : await sessionFor(bindingId, conversationId);
      return openclaw.settings({ sessionKey, modelId, effortId });
    },

    async lookupReply(bindingId, requestId) {
      const { credential, replies } = read();
      const ledgerKey = JSON.stringify([bindingId, requestId]);
      if (credential?.bindingId !== bindingId || !Object.hasOwn(replies, ledgerKey)) return { status: "unknown" };
      const known = replies[ledgerKey];
      if (known.status === "accepted") return { status: "accepted" };
      if (known.status === "rejected") return { status: "rejected", code: known.code };
      return { status: "uncertain" };
    },
  };
}
