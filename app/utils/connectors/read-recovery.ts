import { shallowReactive } from 'vue';
import { z } from 'zod';
import { getWriteTxTableNames, nextClock, nowSec } from '~/db/util';
import type { Or3DB } from '~/db/client';
import type { Message } from '~/db/schema';
import { generateHLC } from '~/core/sync/hlc';
import type { ToolExecutionContext } from '~/utils/chat/types';
import type { ToolCallInfo } from '~/utils/chat/uiMessages';
import { isSupersededMessage } from '~/utils/chat/transcript';
import { toolCallFingerprint } from '~~/shared/chat/tool-ledger';
import { prepareToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { cloudReadBindingSchema } from '~~/shared/chat/cloud-connectors';

const readSchema = cloudReadBindingSchema.extend({
    owner: z.string(), connectorId: z.string().uuid(), connectorName: z.string(), account: z.string(),
    threadId: z.string(), messageId: z.string(), callId: z.string(), generationId: z.string(),
    toolName: z.string(), projectId: z.string().nullable(), argumentFingerprint: z.string(),
});

const pendingSchema = readSchema.extend({
    phase: z.enum(['offered', 'signing-in', 'resuming', 'paused']),
    nonce: z.string().uuid().optional(),
});
type InterruptedRead = z.infer<typeof readSchema>;
export type PendingConnectorRead = z.infer<typeof pendingSchema>;

/** Internal handoff from a Cloud handler to the foreground execution journal. */
export const onConnectorReadInterrupted = Symbol('onConnectorReadInterrupted');
export const resumeConnectorReadBinding = Symbol('resumeConnectorReadBinding');
export type ConnectorReadContext = ToolExecutionContext & {
    [onConnectorReadInterrupted]?: (read: Omit<InterruptedRead, 'argumentFingerprint'>) => void;
    [resumeConnectorReadBinding]?: z.infer<typeof cloudReadBindingSchema>;
};

const storagePrefix = 'or3.connector-interrupted-read:';
export const interruptedConnectorReads = shallowReactive(new Map<string, PendingConnectorRead>());

export function interruptedReadKey(read: InterruptedRead) {
    return storagePrefix + JSON.stringify([read.owner, read.threadId, read.messageId, read.callId]);
}

export function setInterruptedConnectorRead(next: PendingConnectorRead, { requireStorage = false } = {}) {
    const key = interruptedReadKey(next);
    try {
        sessionStorage.setItem(key, JSON.stringify(next));
    } catch (error) {
        if (requireStorage) throw error;
        // The live page can still offer recovery or cancel when storage is full.
        // Erase an older sign-in handoff if we could not persist its cancellation.
        if (next.phase === 'paused') {
            try { sessionStorage.removeItem(key); } catch { /* Storage is unavailable. */ }
        }
    }
    interruptedConnectorReads.set(key, next);
}

export function saveConnectorReadSignIn(read: PendingConnectorRead, nonce: string) {
    // This navigation must also carry offers that could only be kept in memory.
    for (const pending of interruptedConnectorReads.values()) {
        if (pending !== read && pending.owner === read.owner && pending.phase !== 'paused')
            setInterruptedConnectorRead(pending, { requireStorage: true });
    }
    setInterruptedConnectorRead({ ...read, phase: 'signing-in', nonce }, { requireStorage: true });
}

export function removeInterruptedConnectorRead(read: InterruptedRead) {
    const key = interruptedReadKey(read);
    interruptedConnectorReads.delete(key);
    try { sessionStorage.removeItem(key); } catch { /* The durable claim prevents a replay. */ }
}

let restored = false;
export function restoreInterruptedConnectorReads() {
    if (restored) return;
    restored = true;
    try {
        for (const key of Object.keys(sessionStorage)) {
            if (!key.startsWith(storagePrefix)) continue;
            try {
                const saved = pendingSchema.parse(JSON.parse(sessionStorage.getItem(key) ?? 'null'));
                if (interruptedReadKey(saved) === key) {
                    interruptedConnectorReads.set(key, saved.phase === 'resuming' ? { ...saved, phase: 'paused' } : saved);
                }
            } catch { /* Ignore an invalid handoff without losing the other reads. */ }
        }
    } catch { /* Storage is unavailable. */ }
}

export function offerInterruptedConnectorRead(read: InterruptedRead) {
    restoreInterruptedConnectorReads();
    if (!interruptedConnectorReads.has(interruptedReadKey(read))) setInterruptedConnectorRead({ ...read, phase: 'offered' });
}

function updates(data: Record<string, unknown>, row: Message) {
    return { data, updated_at: nowSec(), clock: nextClock(row.clock), hlc: generateHLC() };
}

function claimedCalls(data: Record<string, unknown>): string[] {
    const claims = data.connector_read_recovery;
    if (typeof claims === 'string') return [claims];
    return Array.isArray(claims) ? claims.filter((claim): claim is string => typeof claim === 'string') : [];
}

export async function claimInterruptedConnectorRead(db: Or3DB, read: PendingConnectorRead, assertCurrent: () => void) {
    const load = async () => {
        const [thread, assistant] = await Promise.all([db.threads.get(read.threadId), db.messages.get(read.messageId)]);
        const data = assistant?.data as Record<string, unknown> | undefined;
        const calls = Array.isArray(data?.tool_calls) ? data.tool_calls as ToolCallInfo[] : [];
        const call = calls.find(item => item.id === read.callId && item.name === read.toolName && item.status === 'error');
        assertCurrent();
        if (!thread || thread.deleted || !assistant || assistant.deleted || assistant.pending || assistant.role !== 'assistant' ||
            assistant.thread_id !== read.threadId || !data || data.generation_id !== read.generationId ||
            data.generation_mode !== 'foreground' || isSupersededMessage(assistant) || !call || typeof call.args !== 'string' ||
            call.executionReceipt?.state !== 'settled' || call.executionReceipt.argumentFingerprint !== read.argumentFingerprint ||
            toolCallFingerprint(read.toolName, call.args) !== read.argumentFingerprint)
            throw new Error('The original read is unavailable.');
        return { assistant, data, calls, call, args: call.args };
    };
    const args = await db.transaction('rw', getWriteTxTableNames(db, 'messages', { include: ['threads'] }), async () => {
        const original = await load();
        const claims = claimedCalls(original.data);
        if (claims.includes(read.callId)) throw new Error('The read has already been attempted.');
        await db.messages.update(read.messageId,
            updates({ ...original.data, connector_read_recovery: [...claims, read.callId] }, original.assistant));
        return original.args;
    });
    return {
        args,
        async save(result: string) {
            const storage = await prepareToolResultStorage(result, { threadId: read.threadId,
                parentAssistantId: read.messageId, callId: read.callId });
            await db.transaction('rw', getWriteTxTableNames(db, 'messages', { include: ['threads', 'kv'] }), async () => {
                const { assistant, data, calls, call } = await load();
                if (!claimedCalls(data).includes(read.callId)) throw new Error('The original read changed.');
                const linked = await db.messages.where('thread_id').equals(read.threadId).filter(row => {
                    const data = row.data as Record<string, unknown> | undefined;
                    return !row.deleted && row.role === 'tool' && data?.parent_assistant_id === read.messageId &&
                        data.tool_call_id === read.callId && data.tool_name === read.toolName && data.tool_status === 'error';
                }).limit(2).toArray();
                assertCurrent();
                if (linked.length !== 1) throw new Error('The saved read result is unavailable.');
                const toolResult = linked[0]!;
                if (storage.rows.length) await db.kv.bulkPut(storage.rows);
                const completed: ToolCallInfo = { ...call, status: 'complete', outcome: 'completed',
                    error: undefined, result: storage.result, completedAt: Date.now() };
                await db.messages.update(read.messageId, updates({ ...data,
                    tool_calls: calls.map(item => item.id === call.id ? completed : item) }, assistant));
                await db.messages.update(toolResult.id, updates({ ...(toolResult.data as Record<string, unknown>),
                    content: storage.result, tool_status: 'complete', tool_error: null }, toolResult));
            });
        },
    };
}
