import { Or3ChannelError } from "./channel-contract.js";

export const validAgentId = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(id);
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_AVATAR = 64 * 1024;

export function offline() {
  return new Or3ChannelError("agent_offline", "OpenClaw does not have this agent available.");
}

/** Keep only unique, routable IDs. Never normalize an invalid ID into another agent. */
export function agentRoster(result) {
  if (!Array.isArray(result?.agents)) throw offline();
  const agents = new Map();
  for (const agent of result.agents) {
    if (validAgentId(agent?.id) && !agents.has(agent.id)) agents.set(agent.id, agent);
  }
  return agents;
}

function imageType(bytes) {
  if (bytes.length < 12) return;
  if (bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a) return "png";
  if (bytes.readUIntBE(0, 3) === 0xffd8ff) return "jpeg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
}

// The gateway resolves local files inside each agent's workspace and returns their
// bytes inline. Never open a path, dereference an avatar URL or trust its MIME type.
async function picture(value, resize) {
  if (typeof value !== "string" || value.length > Math.ceil(MAX_SOURCE_BYTES / 3) * 4 + 32) return;
  const encoded = /^data:image\/(?:png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/u.exec(value)?.[1];
  if (!encoded) return;
  let bytes = Buffer.from(encoded, "base64");
  if (bytes.length > MAX_SOURCE_BYTES || bytes.toString("base64") !== encoded || !imageType(bytes)) return;
  if (resize) bytes = await resize(bytes);
  const type = imageType(bytes);
  if (!type) return;
  const url = `data:image/${type};base64,${bytes.toString("base64")}`;
  return url.length <= MAX_AVATAR ? url : undefined;
}

function displayName(value) {
  if (typeof value !== "string") return;
  // A joiner on its own holds emoji such as 👩‍💻 together.
  return value.replace(/(?:(?!\u200d)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}])+/gu, " ").trim().slice(0, 80).toWellFormed().trim() || undefined;
}

export async function agentCards(roster, primary, resolveIdentity, resize) {
  async function card({ id, name, identity }) {
    let resolved;
    if (resolveIdentity && (!identity?.name || !identity?.avatarUrl)) {
      // This can also see the workspace's IDENTITY.md. Older gateways may not support it.
      const found = await resolveIdentity(id).catch(() => undefined);
      if (found?.agentId === id) resolved = found;
    }
    const resolvedName = resolved?.nameSource === "default" ? undefined : resolved?.name;
    const label = displayName(resolvedName) || displayName(identity?.name) || displayName(name);
    const avatar = await picture(identity?.avatarUrl ?? resolved?.avatar ?? identity?.avatar, resize).catch(() => undefined);
    return { id, primary: id === primary, ...(label && { name: label }), ...(avatar && { avatar }) };
  }
  const agents = [];
  const rows = [...roster.values()].filter(({ id }) => id !== primary);
  if (roster.has(primary)) rows.unshift(roster.get(primary));
  // Bound concurrent gateway calls and image decodes, even for a very large roster.
  for (let i = 0; i < Math.min(64, rows.length); i += 4) {
    agents.push(...await Promise.all(rows.slice(i, i + 4).map(card)));
  }
  return { agents };
}

/** The gateway de-duplicates chat.send by request ID across all agents. */
export function routeIndex({ credential, replies, outbound, history }) {
  let busy = outbound.some((item) => item.status !== "rejected");
  const bindings = new Set();
  const requests = new Set();
  const targets = new Set();
  if (credential) bindings.add(credential.bindingId);
  for (const [key, item] of Object.entries(replies)) {
    const [bindingId, requestId] = JSON.parse(key);
    bindings.add(bindingId);
    requests.add(requestId);
    if (item.answer === "awaiting") busy = true;
    if (bindingId === credential?.bindingId && item.conversationId) targets.add(item.conversationId);
  }
  for (const item of [...outbound, ...history]) {
    bindings.add(item.bindingId);
    if (item.bindingId === credential?.bindingId) targets.add(item.conversationId);
  }
  return { bindings, requests, targets, busy, token: credential?.token };
}

export function outboundAgent({ agentId, sessionKey, to }, agents, channels) {
  const invalid = () => new Or3ChannelError("invalid_destination", "Specify one OpenClaw agent for this OR3 chat.");
  if (typeof to !== "string" || !to) throw invalid();
  const ids = new Set();
  if (agentId !== undefined) ids.add(agentId);
  for (const key of [sessionKey, to]) {
    if (typeof key === "string" && key.startsWith("agent:")) ids.add(key.split(":")[1]);
  }
  if (!ids.size) {
    for (const [id, entry] of channels) if (entry.index.targets.has(to)) ids.add(id);
    // Keep the original single-agent path for a first scheduled message.
    if (!ids.size && agents.size === 1) ids.add(agents.keys().next().value);
  }
  if (ids.size !== 1) throw invalid();
  const [id] = ids;
  if (!agents.has(id)) throw offline();
  return id;
}
