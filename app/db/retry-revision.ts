import type { Message } from './schema';

export type MessageRevision = Pick<Message, 'id' | 'clock' | 'hlc'>;

// Keep the original projection local to this retry. Only the small revision
// tuple can enter a request, a plugin hook, or a saved recovery record.
const projections = new WeakMap<MessageRevision, Message>();

export function captureRetryRevision(row: Message): MessageRevision {
    const revision = { id: row.id, clock: row.clock, hlc: row.hlc };
    const data = row.data as Record<string, unknown> | null;
    if (row.role === 'assistant' && !row.deleted && row.pending === false &&
        data?.generation_mode === 'background' && data.background_history_version === 1 &&
        data.generation_state === 'complete' && data.background_job_status === 'complete' &&
        typeof data.generation_id === 'string' && data.generation_id &&
        typeof data.background_job_id === 'string' && data.background_job_id &&
        !data.superseded_by) projections.set(revision, row);
    return revision;
}

function unchanged(a: object, b: object, except: readonly string[]) {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(key =>
        except.includes(key) || JSON.stringify(left[key]) === JSON.stringify(right[key]));
}

// A local terminal projection keeps the admission clock. Sync replaces it
// with the server's final row and removes the two browser-only job fields.
export function isRetryFinalization(expected: MessageRevision, current: Message): boolean {
    const before = projections.get(expected);
    const data = current.data as Record<string, unknown> | null;
    return !!before && current.clock === expected.clock + 1 &&
        !!current.hlc && current.hlc !== expected.hlc && !!current.op_id && current.op_id !== before.op_id &&
        !!data && data.background_job_id === undefined && data.background_job_attempt === undefined &&
        unchanged(before, current, ['clock', 'hlc', 'op_id', 'order_key', 'updated_at', 'data']) &&
        unchanged(before.data as object, data, ['background_job_id', 'background_job_attempt']);
}
