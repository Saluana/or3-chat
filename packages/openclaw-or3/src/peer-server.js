/**
 * The loopback endpoint the OR3 connector on this computer calls: who the agent
 * is, which session a chat would use, its credential, the owner's replies, their
 * decisions, answers and settings, and what the agent is doing meanwhile.
 * Its address and a per-start secret are published in an owner-only file, so no
 * gateway token is ever shared.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Or3ChannelError } from "./channel-contract.js";

export const OR3_PEER_PATH = "/or3-channel/v1/";
export const OR3_PEER_FILE = "peer.json";
const MAX_BODY_BYTES = 512 * 1024;
/** Only a reply carries files: 5 MB of them, as base64. */
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function send(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value ?? {}));
}

async function readJson(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Or3ChannelError("invalid_request", "Request is too large");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Reported below.
  }
  throw new Or3ChannelError("invalid_request", "Request must be a JSON object");
}

function authorized(header, secret) {
  const given = Buffer.from(typeof header === "string" ? header : "");
  const wanted = Buffer.from(`Bearer ${secret}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export async function startOr3PeerServer({ channel: single, route, listAgents, directory, log }) {
  const secret = randomBytes(32).toString("base64url");
  const operations = {
    async describe(channel, { callbackOrigin, features = [] }) {
      await channel.setCallbackOrigin(callbackOrigin, features);
      return channel.describe();
    },
    async "resolve-session"(channel, { bindingId, conversationId }) {
      return { sessionKey: await channel.resolveSessionKey({ bindingId, conversationId }) };
    },
    async credential(channel, { callbackOrigin, bindingId, token, authorizationGeneration }) {
      if (typeof callbackOrigin !== "string" || typeof token !== "string" || !token || typeof bindingId !== "string" || !bindingId ||
          (token.startsWith("or3ch.") && token.split(".")[1] !== bindingId)) {
        throw new Or3ChannelError("unauthorized", "Invalid OR3 credential.");
      }
      // Claim this binding synchronously with the ownership check and callback change.
      await channel.applyCredential({ bindingId, token, authorizationGeneration }, callbackOrigin);
      return {};
    },
    // Called once the connector has committed the binding as connected. It
    // refuses deliveries before that, so describe and credential send nothing.
    async flush(channel, { callbackOrigin }) {
      await channel.setCallbackOrigin(callbackOrigin);
      const flushed = await channel.flushAfterReconnect();
      // Not awaited: an agent may still be working on an answer.
      void channel.resumeAnswers().catch(() => log?.warn?.("OR3 answer collection failed"));
      return flushed;
    },
    reply: (channel, body) => channel.deliverReply(body),
    "reply-status": (channel, { bindingId, requestId }) => channel.lookupReply(bindingId, requestId),
    approvals: (channel, { bindingId, requestId }) => ({
      ...channel.pendingApprovals({ bindingId, requestId }),
      questions: channel.pendingQuestions({ bindingId, requestId }),
    }),
    decide: (channel, body) => channel.decideApproval(body),
    answer: (channel, body) => channel.answerQuestion(body),
    events: (channel, body) => channel.readEvents(body),
    stop: (channel, body) => channel.stopReply(body),
    settings: (channel, body) => channel.chatSettings(body),
    diagnostics: (channel) => channel.diagnostics(),
  };

  const server = createServer({ requestTimeout: 60_000, headersTimeout: 10_000 }, async (req, res) => {
    try {
      // Refuse remote peers, browsers and rebound DNS names before reading input.
      if (
        !LOOPBACK.has(req.socket.remoteAddress ?? "") ||
        req.headers.origin !== undefined ||
        !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/u.test(req.headers.host ?? "")
      ) {
        return send(res, 403, { error: { code: "forbidden" } });
      }
      if (!authorized(req.headers.authorization, secret)) return send(res, 401, { error: { code: "unauthorized" } });
      const name = req.url?.startsWith(OR3_PEER_PATH) ? req.url.slice(OR3_PEER_PATH.length) : "";
      if (req.method !== "POST" || (!Object.hasOwn(operations, name) && !(name === "agents" && listAgents))) {
        return send(res, 404, { error: { code: "not_found" } });
      }
      if (!/^application\/json\b/iu.test(req.headers["content-type"] ?? "")) {
        return send(res, 400, { error: { code: "invalid_request" } });
      }
      const body = await readJson(req, name === "reply" ? MAX_REPLY_BYTES : MAX_BODY_BYTES);
      if (name === "agents") return send(res, 200, await listAgents());
      const invoke = (channel) => operations[name](channel, body);
      return send(res, 200, await (route ? route(name, body, invoke) : invoke(single)));
    } catch (error) {
      if (error instanceof Or3ChannelError) return send(res, 422, { error: { code: error.code } });
      // Message content and storage paths stay out of responses and logs.
      log?.warn?.("OR3 channel request failed");
      return send(res, 500, { error: { code: "unavailable" } });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const url = `http://127.0.0.1:${server.address().port}`;

  const file = join(directory, OR3_PEER_FILE);
  const close = async () => {
    try {
      // A newer gateway may already own the file.
      if (JSON.parse(readFileSync(file, "utf8")).secret === secret) rmSync(file, { force: true });
    } catch {
      // Already gone.
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const temporary = `${file}.${process.pid}.tmp`;
    rmSync(temporary, { force: true });
    writeFileSync(temporary, JSON.stringify({ version: 1, url, secret }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } catch (error) {
    await close();
    throw error;
  }
  return { url, close };
}
