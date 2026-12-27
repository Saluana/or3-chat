/**
 * What OpenClaw is asking the owner, for the chats OR3 is waiting on: permission
 * requests, and questions from the agent.
 *
 * OpenClaw refuses a request at once when nobody who could answer is connected,
 * so a connection is held for exactly as long as an OR3 chat has a reply running.
 */
const APPROVALS = {
  what: "permission requests",
  lists: { exec: "exec.approval.list", plugin: "plugin.approval.list" },
  event: /^(exec|plugin)\.approval\.(requested|resolved)$/u,
  rows: (list) => list,
  sessionKey: (entry) => entry.request?.sessionKey,
};
const QUESTIONS = {
  what: "questions",
  lists: { question: "question.list" },
  event: /^(question)\.(requested|resolved)$/u,
  rows: (list) => list?.questions,
  sessionKey: (entry) => entry.sessionKey,
};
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

/** What the agent wants to know. Only complete questions are shown. */
export function describeQuestion({ id, questions, createdAtMs, expiresAtMs }) {
  if (!Array.isArray(questions) || !questions.length) return undefined;
  const fields = questions.map(({ questionId, header, question, multiSelect, options }) => ({
    id: text(questionId),
    header: text(header),
    question: text(question),
    multiSelect: multiSelect === true,
    options: (Array.isArray(options) ? options : []).map(({ label, description }) => ({
      label: text(label),
      ...(text(description) ? { description: text(description) } : {}),
    })),
  }));
  return fields.every((field) => field.id && field.question) ? { id, createdAt: createdAtMs, expiresAt: expiresAtMs, fields } : undefined;
}

/**
 * `connect(handlers)` starts a gateway client with the scope for these prompts
 * and resolves to `{ request, stop }`. It calls `onReady` after every (re)connect.
 */
function createPrompts({ what, lists, event: names, rows, sessionKey: sessionOf }, { connect, log, now = Date.now, readyMs = READY_MS }) {
  const kinds = Object.keys(lists);
  /** Running request → its session. */
  const running = new Map();
  const pending = new Map();
  let link;

  const watched = (sessionKey) => [...running.values()].includes(sessionKey);
  const keep = (kind, entry) => {
    if (typeof entry?.id === "string" && watched(sessionOf(entry))) pending.set(entry.id, { kind, entry });
  };

  function start() {
    const own = { client: undefined, stopped: false };
    own.ready = new Promise((resolve) => {
      const refresh = async () => {
        if (own.stopped) return;
        // Requests made before this connection, and ones answered while it was down.
        const before = [...pending.keys()];
        const resolved = (own.resolved = new Set());
        const found = (await Promise.all(kinds.map((kind) => own.client.request(lists[kind], {})))).map((list) => {
          const listed = rows(list);
          return Array.isArray(listed) ? listed : [];
        });
        if (own.stopped) return;
        const listed = new Set(found.flat().map((entry) => entry?.id));
        for (const id of before) if (!listed.has(id)) pending.delete(id);
        found.forEach((entries, index) => {
          for (const entry of entries) if (!resolved.has(entry?.id)) keep(kinds[index], entry);
        });
      };
      const failed = () => log?.warn?.(`OR3 could not listen for OpenClaw ${what}`);
      own.opening = Promise.resolve()
        .then(() => connect({
          onReady: () => {
            resolve();
            // `connect` may still be handing over the client.
            void own.opening.then(refresh).catch(failed);
          },
          onEvent: ({ event, payload }) => {
            if (own.stopped) return;
            const [, kind, change] = names.exec(event ?? "") ?? [];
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
        for (const [id, { entry }] of pending) if (sessionOf(entry) === sessionKey) pending.delete(id);
      }
      if (running.size || !link) return;
      const own = link;
      link = undefined;
      own.stopped = true;
      pending.clear();
      void Promise.resolve(own.client?.stop()).catch(() => undefined);
    },

    waiting: (sessionKey) =>
      [...pending.values()].filter(({ entry }) => sessionOf(entry) === sessionKey && entry.expiresAtMs > now()),

    find(sessionKey, id) {
      const found = pending.get(id);
      return found && link?.client && sessionOf(found.entry) === sessionKey ? found : undefined;
    },

    /** False when it is no longer waiting. Throws when the outcome is unknown. */
    async settle(method, params) {
      try {
        await link.client.request(method, params);
      } catch (error) {
        if (!/not found|already|expired/iu.test(String(error?.message))) throw error;
        pending.delete(params.id);
        return false;
      }
      pending.delete(params.id);
      return true;
    },
  };
}

export function createOr3Approvals(options) {
  const { open, close, waiting, find, settle } = createPrompts(APPROVALS, options);
  return {
    open,
    close,
    list: (sessionKey) => waiting(sessionKey).map(({ kind, entry }) => describeApproval(kind, entry)),
    async decide(sessionKey, id, decision) {
      const found = find(sessionKey, id);
      if (!found) return false;
      if (decision !== "deny" && !(decision === "allow-once" && describeApproval(found.kind, found.entry).allowOnce)) return false;
      return settle(`${found.kind}.approval.resolve`, { id, decision });
    },
  };
}

export function createOr3Questions(options) {
  const { open, close, waiting, find, settle } = createPrompts(QUESTIONS, options);
  return {
    open,
    close,
    list: (sessionKey) => waiting(sessionKey).flatMap(({ entry }) => describeQuestion(entry) ?? []),
    /** `answers` holds chosen labels or the owner's own words by field; null skips the question. */
    async answer(sessionKey, id, answers) {
      const found = find(sessionKey, id);
      if (!found) return false;
      if (answers === null) return settle("question.resolve", { id, cancel: true });
      const fields = new Set(describeQuestion(found.entry)?.fields.map((field) => field.id));
      const valid = Object.entries(answers).every(([field, values]) =>
        fields.has(field) && Array.isArray(values) && values.length <= 20 &&
        values.every((value) => typeof value === "string" && value.length <= 10_000));
      if (!valid) return false;
      return settle("question.resolve", { id, answers: { answers } });
    },
  };
}
