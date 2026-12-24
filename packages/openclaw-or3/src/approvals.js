/**
 * OpenClaw's pending permission requests, for the chats OR3 is waiting on.
 *
 * OpenClaw refuses a request at once when nobody who could answer is connected,
 * so a connection is held for exactly as long as an OR3 chat has a reply running.
 */
const KINDS = ["exec", "plugin"];
const READY_MS = 5_000;

const text = (value) => (typeof value === "string" ? value.trim() : "");

/** What the owner is shown. `allowOnce` is false when that isn't the whole story. */
export function describeApproval(kind, { id, request, createdAtMs, expiresAtMs }) {
  const permits = Array.isArray(request.allowedDecisions) ? request.allowedDecisions : undefined;
  const base = { id, kind, createdAt: createdAtMs, expiresAt: expiresAtMs };
  if (kind === "exec") {
    const command = text(request.command);
    const where = [
      text(request.cwd) && `in ${text(request.cwd)}`,
      text(request.nodeId) && `on ${text(request.nodeId)}`,
    ].filter(Boolean);
    return {
      ...base,
      title: "Run a command",
      detail: [[command, ...where].join("\n"), text(request.warningText)].filter(Boolean).join("\n\n"),
      allowOnce: Boolean(command) && (!permits || permits.includes("allow-once")),
    };
  }
  const detail = [...new Set([text(request.description), text(request.detail)])].filter(Boolean);
  const elsewhere = Boolean(request.externalResolution) || request.hasReviewEvidence === true;
  if (elsewhere) detail.push("Open OpenClaw to review and allow this.");
  return {
    ...base,
    title: text(request.title) || "Use a tool",
    detail: detail.join("\n\n") || text(request.toolName) || text(request.title),
    allowOnce: detail.length > 0 && !elsewhere && (!permits || permits.includes("allow-once")),
  };
}

/**
 * `connect(handlers)` starts a gateway client with the approvals scope and
 * resolves to `{ request, stop }`. It calls `onReady` after every (re)connect.
 */
export function createOr3Approvals({ connect, log, now = Date.now, readyMs = READY_MS }) {
  /** Running request → its session. */
  const running = new Map();
  const pending = new Map();
  let link;

  const watched = (sessionKey) => [...running.values()].includes(sessionKey);
  const keep = (kind, entry) => {
    if (typeof entry?.id !== "string" || !entry.request || !watched(entry.request.sessionKey)) return;
    pending.set(entry.id, { kind, entry });
  };

  function start() {
    const own = { client: undefined, stopped: false };
    own.ready = new Promise((resolve) => {
      const refresh = async () => {
        if (own.stopped) return;
        // Requests made before this connection, and ones answered while it was down.
        const before = [...pending.keys()];
        const resolved = (own.resolved = new Set());
        const lists = await Promise.all(KINDS.map((kind) => own.client.request(`${kind}.approval.list`, {})));
        if (own.stopped) return;
        const listed = new Set(lists.flatMap((list) => (Array.isArray(list) ? list.map((entry) => entry?.id) : [])));
        for (const id of before) if (!listed.has(id)) pending.delete(id);
        lists.forEach((list, index) => {
          if (!Array.isArray(list)) return;
          for (const entry of list) if (!resolved.has(entry?.id)) keep(KINDS[index], entry);
        });
      };
      const failed = () => log?.warn?.("OR3 could not listen for OpenClaw permission requests");
      own.opening = Promise.resolve()
        .then(() => connect({
          onReady: () => {
            resolve();
            // `connect` may still be handing over the client.
            void own.opening.then(refresh).catch(failed);
          },
          onEvent: ({ event, payload }) => {
            if (own.stopped) return;
            const [, kind, change] = /^(exec|plugin)\.approval\.(requested|resolved)$/u.exec(event ?? "") ?? [];
            if (change === "requested") keep(kind, payload);
            else if (change === "resolved") {
              own.resolved?.add(payload?.id);
              pending.delete(payload?.id);
            }
          },
        }))
        .then((client) => {
          own.client = client;
          if (own.stopped) return client.stop();
        });
      own.opening.catch(() => {
        failed();
        if (link === own) link = undefined;
        resolve();
      });
    });
    return own;
  }

  return {
    /** Resolves once requests can arrive, or after a short wait: a message is never held up for long. */
    async open(requestId, sessionKey) {
      running.set(requestId, sessionKey);
      link ??= start();
      let timer;
      await Promise.race([link.ready, new Promise((resolve) => { timer = setTimeout(resolve, readyMs); })]);
      clearTimeout(timer);
    },

    close(requestId) {
      const sessionKey = running.get(requestId);
      if (!running.delete(requestId)) return;
      if (!watched(sessionKey)) {
        for (const [id, { entry }] of pending) if (entry.request.sessionKey === sessionKey) pending.delete(id);
      }
      if (running.size || !link) return;
      const own = link;
      link = undefined;
      own.stopped = true;
      pending.clear();
      void Promise.resolve(own.client?.stop()).catch(() => undefined);
    },

    list: (sessionKey) =>
      [...pending.values()]
        .filter(({ entry }) => entry.request.sessionKey === sessionKey && entry.expiresAtMs > now())
        .map(({ kind, entry }) => describeApproval(kind, entry)),

    /** False when the request is no longer waiting. Throws when the outcome is unknown. */
    async decide(sessionKey, id, decision) {
      const found = pending.get(id);
      if (!found || !link?.client || found.entry.request.sessionKey !== sessionKey) return false;
      if (decision !== "deny" && !(decision === "allow-once" && describeApproval(found.kind, found.entry).allowOnce)) return false;
      try {
        await link.client.request(`${found.kind}.approval.resolve`, { id, decision });
      } catch (error) {
        if (!/not found|already resolved|expired/iu.test(String(error?.message))) throw error;
        pending.delete(id);
        return false;
      }
      pending.delete(id);
      return true;
    },
  };
}
