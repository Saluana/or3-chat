import type { Or3DB } from '~/db/client';
import type { Table } from 'dexie';
import type { Message, Thread } from '~/db/schema';
import { yieldToMain } from '~/core/search/orama';
import { normalizeMessageContent } from '../normalize';
import { projectWorkspaceConversation } from '~/utils/chat/workspace-conversation';
import {
    CORE_PALETTE_CATEGORIES,
    type PaletteLoadContext,
    type PaletteResource,
    type PaletteSearchSource,
} from '../types';
import { chatActions } from './actions';

function category() {
    return CORE_PALETTE_CATEGORIES.find((c) => c.id === 'chat')!;
}

/** Primary-key pages include legacy messages without a compound order key. */
async function* readPages<T extends { id: string }>(
    table: Table<T, string>,
    signal?: AbortSignal
) {
    let after: string | undefined;
    for (;;) {
        signal?.throwIfAborted();
        const query =
            after === undefined
                ? table.orderBy('id')
                : table.where('id').above(after);
        const page = await query.limit(500).toArray();
        signal?.throwIfAborted();
        if (!page.length) return;
        yield page;
        if (page.length < 500) return;
        after = page.at(-1)!.id;
        // The next IndexedDB request yields to the browser without a timer per page.
    }
}

// Plain ranges use getAll instead of a cursor per message. Bound each
// read because soft-deleted rows can still contain large inline payloads.
function readThreadMessages(db: Or3DB, id: string, signal?: AbortSignal) {
    return db.transaction('r', db.messages, async () => {
        const thread = db.messages.where('thread_id').equals(id);
        const count = await thread.count();
        signal?.throwIfAborted();
        const pageSize = 250;
        if (count <= pageSize) {
            return (await thread.toArray()).filter(message => !message.deleted);
        }
        const live: Message[] = [];
        let after = -Infinity;
        let read = 0;
        while (read < count) {
            signal?.throwIfAborted();
            const page = await db.messages.where('[thread_id+index]')
                .between([id, after], [id, Infinity], false, true)
                .limit(pageSize).toArray();
            if (!page.length) {
                // A legacy row lacks an index or a tie straddled a page.
                // Re-read by thread in the same snapshot to include every row.
                live.length = 0;
                return thread.filter(message => !message.deleted).toArray();
            }
            for (const message of page) if (!message.deleted) live.push(message);
            read += page.length;
            after = page.at(-1)!.index;
        }
        return live;
    });
}

/** Retain searchable text and anchor coordinates, not tool/reasoning payloads. */
function searchMessageSnapshot(message: Message): Message {
    const {
        id,
        thread_id,
        role,
        index,
        order_key,
        created_at,
        updated_at,
        clock,
    } = message;
    const data = message.data as Record<string, unknown> | undefined;
    return {
        id,
        thread_id,
        role,
        index,
        order_key,
        created_at,
        updated_at,
        clock,
        deleted: false,
        data: {
            content: role === 'user' || role === 'assistant' ? normalizeMessageContent(message) : '',
            superseded_by: data?.superseded_by,
            answer_revision_group: data?.answer_revision_group,
            answer_revision_id: data?.answer_revision_id,
            answer_revision_selection: data?.answer_revision_selection,
            parent_turn_id: data?.parent_turn_id,
            parent_assistant_id: data?.parent_assistant_id,
        },
    };
}

export function createChatPaletteSource(): PaletteSearchSource {
    return {
        id: 'chat',
        label: 'Chats',
        category: category(),
        order: 20,
        async load(context) {
            context.signal?.throwIfAborted();
            const db = (await context.getDb()) as Or3DB;
            const threads = new Map<string, Thread>();
            const referenceParents = new Set<string>();
            for await (const page of readPages(db.threads, context.signal)) {
                for (const thread of page) {
                    if (thread.deleted) continue;
                    threads.set(thread.id, thread);
                    if (thread.branch_mode === 'reference' && thread.parent_thread_id)
                        referenceParents.add(thread.parent_thread_id);
                }
            }
            const messages = new Map<string, Message[]>();
            for await (const page of readPages(db.messages, context.signal)) {
                for (const message of page) {
                    if (message.deleted || !threads.has(message.thread_id))
                        continue;
                    const rows = messages.get(message.thread_id) ?? [];
                    rows.push(searchMessageSnapshot(message));
                    messages.set(message.thread_id, rows);
                }
            }
            const resources: PaletteResource[] = [];
            let yieldedAt = performance.now();
            for (const thread of threads.values()) {
                context.signal?.throwIfAborted();
                resources.push(
                    buildChatResource(thread, threads, messages, context)
                );
                // Only ancestors can still be needed for a later branch.
                // Release the rows once their joined search text is available.
                if (!referenceParents.has(thread.id)) messages.delete(thread.id);
                if (performance.now() - yieldedAt >= 8) {
                    await yieldToMain();
                    yieldedAt = performance.now();
                }
            }
            context.signal?.throwIfAborted();
            return resources;
        },
        async loadRecords(context, recordIds) {
            const db = await context.getDb() as Or3DB;
            const affected = new Set(recordIds);
            let frontier = [...affected];
            // Reference descendants inherit edited ancestor text. Compacted and
            // legacy branches do not inherit that text and need no refresh.
            while (frontier.length) {
                context.signal?.throwIfAborted();
                const children = await db.threads.where('parent_thread_id').anyOf(frontier).toArray();
                frontier = [];
                for (const child of children) {
                    if (child.branch_mode !== 'reference' || child.deleted || affected.has(child.id)) continue;
                    affected.add(child.id);
                    frontier.push(child.id);
                }
            }
            const threads = new Map<string, Thread>();
            const visited = new Set<string>();
            frontier = [...affected];
            while (frontier.length) {
                context.signal?.throwIfAborted();
                const rows = await db.threads.bulkGet(frontier);
                frontier.forEach(id => visited.add(id));
                const parents = new Set<string>();
                for (const thread of rows) {
                    if (!thread) continue;
                    threads.set(thread.id, thread);
                    if (!thread.deleted && thread.branch_mode === 'reference' && thread.parent_thread_id
                        && !visited.has(thread.parent_thread_id)) parents.add(thread.parent_thread_id);
                }
                frontier = [...parents];
            }
            context.signal?.throwIfAborted();
            const ids = [...threads.keys()];
            let messages: Message[] = [];
            if (ids.length === 1) {
                messages = await readThreadMessages(db, ids[0]!, context.signal);
            } else if (ids.length) {
                messages = await db.messages.where('thread_id').anyOf(ids).filter(message => !message.deleted).toArray();
            }
            context.signal?.throwIfAborted();
            return {
                resources: buildChatResources([...threads.values()], messages, context, affected),
                removedKeys: [...affected].filter(id => !threads.has(id) || threads.get(id)!.deleted).map(id => `chat:${id}`),
            };
        },
    };
}

export function buildChatResources(
    threads: readonly Thread[],
    messages: readonly Message[],
    context: PaletteLoadContext,
    resourceIds?: ReadonlySet<string>
): PaletteResource[] {
    const byThread = new Map<string, Message[]>();
    for (const message of messages) {
        context.signal?.throwIfAborted();
        if (!message.thread_id) continue;
        const list = byThread.get(message.thread_id) ?? [];
        list.push(message);
        byThread.set(message.thread_id, list);
    }

    const resources: PaletteResource[] = [];
    const threadMap = new Map(threads.map((thread) => [thread.id, thread]));
    for (const thread of threads) {
        context.signal?.throwIfAborted();
        if (thread.deleted || (resourceIds && !resourceIds.has(thread.id)))
            continue;
        resources.push(buildChatResource(thread, threadMap, byThread, context));
    }
    return resources;
}

function buildChatResource(
    thread: Thread,
    threads: ReadonlyMap<string, Thread>,
    messages: ReadonlyMap<string, readonly Message[]>,
    context: PaletteLoadContext
): PaletteResource {
    let threadMessages: Message[];
    let incomplete = false;
    try {
        threadMessages = projectWorkspaceConversation(
            thread.id,
            threads,
            messages
        );
    } catch {
        threadMessages = [];
        incomplete = true;
    }
    const body = threadMessages
        .map((message) => normalizeMessageContent(message))
        .filter(Boolean)
        .join('\n');
    const actions = chatActions(thread.id, context);
    return {
        key: `chat:${thread.id}`,
        sourceId: 'chat',
        categoryId: 'chat',
        recordId: thread.id,
        title: thread.title?.trim() || 'Untitled chat',
        content: body,
        updatedAt: thread.updated_at,
        revision: `${thread.updated_at}:${threadMessages.length}:${body.length}`,
        icon: 'i-lucide-message-square',
        primaryAction: actions.primary,
        secondaryActions: actions.secondary,
        metadata: {
            messageCount: threadMessages.length,
            incomplete,
        },
    };
}
