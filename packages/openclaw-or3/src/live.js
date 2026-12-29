/**
 * What the agent is doing for each running OR3 request, kept in memory so the
 * connector can follow along. It is only a preview: the finished answer is
 * stored and sent separately, so nothing is lost if this is.
 */
const MAX_TEXT = 512 * 1024;
const MAX_EVENTS = 5_000;
const WAIT_MS = 20_000;

const clean = (value) =>
  typeof value === "string" ? value.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 500) : "";

export function createOr3Live({ now = Date.now, settleMs = 60, waitMs = WAIT_MS, keepMs = 60_000 } = {}) {
  const requests = new Map();
  const runs = new Map();

  const wake = (record) => {
    for (const resolve of record.waiters) resolve();
    record.waiters.clear();
  };

  function add(record, event) {
    if (record.done) return;
    const { delta = "" } = event;
    record.size += delta.length;
    // The finished answer still arrives in full.
    if (record.size > MAX_TEXT || record.seq >= MAX_EVENTS) return;
    const last = record.events.at(-1);
    record.seq += 1;
    // Grow the last piece until it has been read once; after that it must stay as it was.
    if (delta && last?.type === event.type && last.seq > record.read) {
      last.delta += delta;
      last.seq = record.seq;
    } else {
      record.events.push({ seq: record.seq, at: now(), ...event });
    }
    wake(record);
  }

  /** OpenClaw repeats an item's whole text each time; only the new part is passed on. */
  function write(record, type, data) {
    const id = `${type}:${data.itemId ?? ""}`;
    const before = record.items.get(id) ?? "";
    let delta = typeof data.delta === "string" ? data.delta : "";
    if (typeof data.text === "string") {
      if (!data.text.startsWith(before)) return;
      delta = data.text.slice(before.length);
    }
    if (!delta) return;
    record.items.set(id, before + delta);
    const previous = record.current[type];
    record.current[type] = id;
    add(record, { type, delta: previous && previous !== id ? `\n\n${delta}` : delta });
  }

  return {
    /** Starts, or continues, following a request. OpenClaw normally uses its ID for the run. */
    open(requestId, runId = requestId) {
      let record = requests.get(requestId);
      if (!record) {
        record = { runIds: new Set(), events: [], seq: 0, read: 0, size: 0, done: false, items: new Map(), current: {}, tools: new Map(), waiters: new Set() };
        requests.set(requestId, record);
      }
      record.runIds.add(runId);
      runs.set(runId, record);
    },

    /** One of the gateway's agent events. Runs that OR3 did not start are ignored. */
    handle({ runId, stream, data } = {}) {
      const record = runs.get(runId);
      if (!record || !data) return;
      if (stream === "assistant") {
        // Match saved history. Intermediate narration is neither reasoning nor the reply.
        if (data.phase !== "commentary") write(record, "text", data);
      } else if (stream === "thinking") {
        write(record, "thinking", data);
      } else if (stream === "item" && typeof data.toolCallId === "string" && data.name !== "ask_user") {
        const status = data.phase === "end" ? (data.status === "completed" ? "completed" : "failed") : "running";
        const name = clean(data.name) || "tool";
        const title = [clean(data.title) || name, clean(data.meta)].filter(Boolean).join(": ");
        if (record.tools.get(data.toolCallId) === status + title) return;
        record.tools.set(data.toolCallId, status + title);
        add(record, { type: "tool", id: data.toolCallId, name, title, status });
      }
    },

    usage(requestId, used, size) {
      const record = requests.get(requestId);
      if (record && used > 0 && size > 0) add(record, { type: "usage", used, size });
    },

    finish(requestId) {
      const record = requests.get(requestId);
      if (!record || record.done) return;
      record.done = true;
      wake(record);
      setTimeout(() => {
        requests.delete(requestId);
        for (const runId of record.runIds) runs.delete(runId);
      }, keepMs).unref?.();
    },

    /** Waits for something new after `after`, which also confirms everything up to it. */
    async read(requestId, after) {
      const record = requests.get(requestId);
      if (!record) return { events: [], seq: after, done: true, known: false };
      record.events = record.events.filter((event) => event.seq > after);
      if (!record.events.length && !record.done) {
        let timer;
        await new Promise((resolve) => {
          record.waiters.add(resolve);
          timer = setTimeout(() => {
            record.waiters.delete(resolve);
            resolve();
          }, waitMs);
        });
        clearTimeout(timer);
        // Words arrive one at a time; a short pause sends several together.
        if (!record.done) await new Promise((resolve) => setTimeout(resolve, settleMs));
      }
      const events = record.events.map((event) => ({ ...event }));
      record.read = record.seq;
      return { events, seq: events.at(-1)?.seq ?? after, done: record.done, known: true };
    },
  };
}
