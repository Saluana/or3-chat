import Dexie from 'dexie';
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration, type Or3DB } from '~/db/client';
import type { ToolExecutionContext } from './types';
import type { CanonicalHistoryRecord } from '~~/shared/chat/background-history';
import { validateCanonicalChatQuery, encodeCanonicalChatSeek, parseCanonicalChatSeek, type CanonicalChatQuery, type CanonicalChatReadResult } from '~~/shared/chat/history-reader';
import type { HistoryRetrievalContext } from '~~/shared/chat/history-retrieval';
import { compareMessageOrder } from '~/db/messages';
import type { Message } from '~/db/schema';

type Position = [number, string, string];
function remainingInBucket(rows: Message[], key: Position, backward: boolean) {
    const position = { index: key[0], order_key: key[1], id: key[2] };
    return rows.filter(row => {
        const order = compareMessageOrder(row, position);
        return backward ? order < 0 : order > 0;
    });
}

function decodePosition(cursor: string, threadId: string): Position {
    const value: unknown = JSON.parse(cursor);
    if (!Array.isArray(value) || value.length !== 4 || value[0] !== threadId
        || typeof value[1] !== 'number' || !Number.isSafeInteger(value[1])
        || typeof value[2] !== 'string' || typeof value[3] !== 'string') throw new Error('Invalid canonical page cursor.');
    return [value[1], value[2], value[3]];
}

/** Every read remains on this exact DB; a workspace change never retargets it. */
export function capturedHistoryContext(execution: ToolExecutionContext, revision: (threadIds?: readonly string[]) => string): HistoryRetrievalContext {
    const db = getDb(); const generation = getWorkspaceGeneration();
    const workspaceId = getActiveWorkspaceId() ?? 'local';
    const authorize = () => {
        if (execution.abortSignal.aborted) throw new DOMException('History retrieval canceled.', 'AbortError');
        if (!execution.threadId || execution.workspaceId !== workspaceId
            || (getActiveWorkspaceId() ?? 'local') !== workspaceId || getDb() !== db
            || getWorkspaceGeneration() !== generation) throw new Error('The captured chat workspace is unavailable.');
    };
    authorize();
    return { subject: execution.subject ?? 'local-browser', workspaceId, threadId: execution.threadId!,
        signal: execution.abortSignal, authorize, revision,
        read: async (query) => {
            authorize();
            const { resolveChatProject, readProjectWorkspace } = await import('~/db/project-workspace');
            const owner = await resolveChatProject(db, execution.threadId!);
            const checkProject = async () => { if (await resolveChatProject(db, execution.threadId!) !== owner) throw new Error('Chat project changed during history retrieval.'); if (owner) {
                const { settings } = await readProjectWorkspace(db, owner);
                const targets = query.kind === 'messages' ? (await db.messages.bulkGet(query.message_ids)).filter(Boolean).map(row => row!.thread_id) : [query.thread_id];
                for (const target of targets) if (await resolveChatProject(db, target) !== owner || target !== execution.threadId && settings.excluded_chat_ids.includes(target)) throw new Error('Original history is outside permitted project memory.');
            } };
            await checkProject();
            const result = await readCapturedHistory(db, query); await checkProject(); authorize(); return result;
        } };
}

export async function readCapturedHistory(db: Or3DB, query: CanonicalChatQuery): Promise<CanonicalChatReadResult> {
    validateCanonicalChatQuery(query);
    if (query.kind === 'thread') return { status: 'ok', thread: await db.threads.get(query.thread_id) as CanonicalHistoryRecord | undefined };
    if (query.kind === 'messages') return { status: 'ok', messages: (await db.messages.bulkGet(query.message_ids))
        .filter((row): row is NonNullable<typeof row> => Boolean(row)) as CanonicalHistoryRecord[] };
    const seek = parseCanonicalChatSeek(query.cursor, query.thread_id);
    const backward = seek?.backward ?? false;
    const key = seek?.key ?? (query.cursor && !seek ? decodePosition(query.cursor, query.thread_id) : undefined);
    let examined = 0;
    let candidates: Message[];
    let boundary: number | undefined;
    let bounded: boolean;
    let boundaryCount: number;
    try {
        // Legacy rows may have no order_key. The index-only range includes them;
        // canonical comparison resolves ties without silently losing old evidence.
        const indexed = db.messages.where('[thread_id+index]').between([query.thread_id, Dexie.minKey], [query.thread_id, Number.POSITIVE_INFINITY], true, true);
        const [total, indexedTotal] = await Promise.all([db.messages.where('thread_id').equals(query.thread_id).count(), indexed.count()]);
        if (total !== indexedTotal) return { status: 'scope_incomplete' };
        const keyBucketCount = key ? await db.messages.where('[thread_id+index]').equals([query.thread_id, key[0]]).count() : 0;
        let includeKeyBucket = keyBucketCount > 1;
        if (key && includeKeyBucket && keyBucketCount <= query.limit) {
            try {
                // A page cursor commonly ends at the last row sharing this index.
                // Check bounded index metadata before spending the content-row budget
                // on that already consumed bucket. Legacy rows have no order_key and
                // therefore appear only in the primary-key list, with an empty key.
                const [ids, keys] = await Promise.all([
                    db.messages.where('[thread_id+index]').equals([query.thread_id, key[0]]).primaryKeys(),
                    db.messages.where('[thread_id+index+order_key+id]').between(
                        [query.thread_id, key[0]],
                        [query.thread_id, key[0], Dexie.maxKey], true, true).keys(),
                ]);
                const orderKeys = new Map<string, string>();
                for (const value of keys) {
                    const entry: unknown = value;
                    if (Array.isArray(entry) && entry.length === 4
                        && entry[0] === query.thread_id && entry[1] === key[0]
                        && typeof entry[2] === 'string' && typeof entry[3] === 'string') {
                        orderKeys.set(entry[3], entry[2]);
                    }
                }
                includeKeyBucket = ids.some(id => {
                    const order = compareMessageOrder({ index: key[0], order_key: orderKeys.get(String(id)) ?? '', id: String(id) },
                        { index: key[0], order_key: key[1], id: key[2] });
                    return backward ? order < 0 : order > 0;
                });
            } catch {
                // Keep partially consumed ties. Replaying a fully consumed
                // bucket can fill the entire limit and hide the next page.
                const bucket = await db.messages.where('[thread_id+index]')
                    .equals([query.thread_id, key[0]]).limit(query.limit).toArray();
                // Charge actual content, and never re-read an already loaded tie.
                examined = bucket.length;
                const remaining = remainingInBucket(bucket, key, backward);
                if (remaining.length) {
                    remaining.sort(compareMessageOrder);
                    if (backward) remaining.reverse();
                    const last = remaining.at(-1)!;
                    return { status: 'ok', messages: remaining as CanonicalHistoryRecord[], examined_rows: examined,
                        next_cursor: encodeCanonicalChatSeek({ thread_id: query.thread_id, backward,
                            key: [last.index, last.order_key ?? '', last.id] }) };
                }
                includeKeyBucket = false;
            }
        }
        const budget = query.limit - examined;
        if (!budget) return { status: 'scope_incomplete' };
        const range = db.messages.where('[thread_id+index]').between(
            [query.thread_id, !backward && key ? key[0] : Dexie.minKey],
            [query.thread_id, backward && key ? key[0] : Number.POSITIVE_INFINITY],
            !(key && !backward && !includeKeyBucket), !(key && backward && !includeKeyBucket));
        candidates = await (backward ? range.reverse() : range).limit(budget).toArray();
        examined += candidates.length;
        boundary = candidates.at(-1)?.index;
        // A pathologically large tie group is an explicit incomplete page, not
        // a false absence or an unbounded content read.
        bounded = candidates.length === budget;
        boundaryCount = bounded && boundary !== undefined
            ? await db.messages.where('[thread_id+index]').equals([query.thread_id, boundary]).count() : 0;
    } catch {
        // Without an ordered index, a prefix cannot establish the right page.
        // Only materialize the thread if it fits the remaining physical budget.
        const thread = db.messages.where('thread_id').equals(query.thread_id);
        const count = await thread.count();
        if (count > query.limit - examined) return { status: 'scope_incomplete' };
        const rows = count ? await thread.limit(count).toArray() : [];
        examined += rows.length;
        if (rows.length !== count) return { status: 'scope_incomplete' };
        if (rows.some(row => !Number.isFinite(row.index))) return { status: 'scope_incomplete' };

        const ordered = rows.sort(compareMessageOrder);
        if (backward) ordered.reverse();
        const messages = key ? remainingInBucket(ordered, key, backward) : ordered;
        return { status: 'ok', messages: messages as CanonicalHistoryRecord[], examined_rows: examined };
    }
    const incompleteBoundary = bounded && candidates.filter((row) => row.index === boundary).length < boundaryCount;
    const complete = incompleteBoundary ? candidates.filter((row) => row.index !== boundary) : candidates;
    const ordered = complete.sort(compareMessageOrder); if (backward) ordered.reverse();
    const eligible = key ? ordered.filter((row) => {
        const order = compareMessageOrder(row, { index: key[0], order_key: key[1], id: key[2] });
        return backward ? order < 0 : order > 0;
    }) : ordered;
    const messages = eligible.slice(0, query.limit); const last = messages.at(-1);
    if (!messages.length && bounded) return { status: 'scope_incomplete' };
    return { status: 'ok', messages: messages as CanonicalHistoryRecord[], examined_rows: examined, next_cursor: last
        && (eligible.length > messages.length || bounded)
        ? encodeCanonicalChatSeek({ thread_id: query.thread_id, backward, key: [last.index, last.order_key ?? '', last.id] }) : undefined };
}
