import { z } from 'zod';
import { getActiveWorkspaceId, type Or3DB } from '~/db/client';
import type { Message } from '~/db/schema';
import { getWriteTxTableNames, nextClock, nowSec } from '~/db/util';
import { generateHLC } from '~/core/sync/hlc';
import type { ToolCallInfo } from '~/utils/chat/uiMessages';
import { prepareToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import type { ConnectorRequestCard } from '~~/shared/chat/cloud-connectors';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import { readCalendarResult, sameCalendarSlot, type CalendarChoices, type Invitation } from './calendar-actions';
import { readCalendarCredentialTag } from './calendar-credential-binding';

/** A transport revalidates live grants, account and capabilities before each request. */
export interface CalendarWriteConnection {
    credentialFingerprint?: string | null;
    book(
        invitation: Invitation, requestId: string, beforeDispatch: () => void,
    ): Promise<{ status: 'sent' } | { status: 'taken'; choices: CalendarChoices }>;
    find(invitation: Invitation, requestId: string): Promise<'sent' | 'not_sent' | 'unknown'>;
}

const recordSchema = z.object({
    requestId: z.string().uuid(),
    replacementOfferId: z.string().uuid().optional(),
    credentialFingerprint: z.string().transform(readCalendarCredentialTag).nullable().optional(),
    phase: z.enum(['approved', 'sending', 'sent', 'failed', 'uncertain', 'taken']),
    // Checked as calendar card data on read below.
    invitation: z.custom<Invitation>(),
    choices: z.custom<CalendarChoices>().optional(),
});
export type WriteRecord = z.infer<typeof recordSchema>;

export const calendarWritePrefix = 'or3.connector-writes.';

export function calendarWriteKey(messageId: string, callId: string, owner?: string) {
    return calendarWritePrefix + JSON.stringify(owner ? [messageId, callId, owner] : [messageId, callId]);
}

export function readCalendarWrite(key: string): WriteRecord | null {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const record = recordSchema.parse(JSON.parse(raw));
    const invitation = readCalendarResult({ kind: 'calendar-invitation', invitation: record.invitation });
    const times = record.choices && readCalendarResult({ kind: 'calendar-times', choices: record.choices });
    if (invitation?.kind !== 'calendar-invitation' || (record.phase === 'taken' && times?.kind !== 'calendar-times'))
        throw new Error('The saved invitation could not be read.');
    return { ...record, invitation: invitation.invitation, choices: times?.kind === 'calendar-times' ? times.choices : undefined };
}

export const calendarWriteChanged = 'or3:calendar-write-changed';

function save(key: string, record: WriteRecord) {
    localStorage.setItem(key, JSON.stringify(record));
    window.dispatchEvent(new CustomEvent(calendarWriteChanged, { detail: key }));
}

export async function restoreCalendarWrite(key: string, signal: AbortSignal, readReceipt: () => Promise<WriteRecord | null>) {
    await navigator.locks.request(key, { signal }, async () => {
        const receipt = await readReceipt();
        signal.throwIfAborted();
        if (!receipt) return;
        const local = readCalendarWrite(key);
        // A failed earlier attempt must leave choices from a later availability check intact.
        if (receipt.phase !== 'failed' || !local || local.requestId === receipt.requestId) save(key, receipt);
    });
}

export function mayHaveSent(record: WriteRecord | null) {
    return record?.phase === 'sending' || record?.phase === 'uncertain';
}

async function checkOutcome(key: string, record: WriteRecord, connection: CalendarWriteConnection) {
    if (record.credentialFingerprint !== connection.credentialFingerprint)
        throw new Error('Reconnect with the original calendar key to check this invitation.');
    const outcome = await connection.find(record.invitation, record.requestId).catch(() => 'unknown');
    save(key, { ...record, phase: outcome === 'sent' ? 'sent' : outcome === 'not_sent' ? 'failed' : 'uncertain' });
}

export function checkInvitationStatus(key: string, connection: CalendarWriteConnection) {
    return navigator.locks.request(key, async () => {
        const record = readCalendarWrite(key);
        if (record && mayHaveSent(record)) await checkOutcome(key, record, connection);
    });
}

export function approveCalendarWrite(
    key: string, invitation: Invitation, connection: CalendarWriteConnection, signal: AbortSignal,
    viewed: Pick<WriteRecord, 'requestId' | 'phase'> | null, replacementOfferId?: string,
) {
    return navigator.locks.request(key, { signal }, async () => {
        const previous = readCalendarWrite(key);
        if (previous?.requestId !== viewed?.requestId || previous?.phase !== viewed?.phase) return;
        if (previous?.phase === 'sent' || mayHaveSent(previous)) return;
        if (previous?.phase === 'taken' && !replacementOfferId &&
            !previous.choices?.slots.some(slot => sameCalendarSlot(slot, invitation.slot))) return;
        const approved: WriteRecord = {
            phase: 'approved', invitation, requestId: createRuntimeUuid(), replacementOfferId,
            credentialFingerprint: connection.credentialFingerprint,
        };
        save(key, approved);
        const dispatch = { dispatched: false };
        let result: Awaited<ReturnType<CalendarWriteConnection['book']>>;
        try {
            result = await connection.book(invitation, approved.requestId, () => {
                signal.throwIfAborted();
                save(key, { ...approved, phase: 'sending' });
                dispatch.dispatched = true;
            });
        } catch {
            if (!dispatch.dispatched) {
                save(key, { ...approved, phase: 'failed' });
                return;
            }
            const uncertain = { ...approved, phase: 'uncertain' } as const;
            save(key, uncertain);
            // Session loss after dispatch is never retried. Lookup uses a fresh session.
            if (!signal.aborted) await checkOutcome(key, uncertain, connection);
            return;
        }
        save(key, { ...approved, phase: result.status, ...(result.status === 'taken' ? { choices: result.choices } : {}) });
    });
}

export { bookCalendarInvitation, findCalendarInvitation } from './calendar-protocol';

type SavedCall = { assistant: Message; data: Record<string, unknown>; calls: ToolCallInfo[]; call: ToolCallInfo };
type SavedCallLocation = ConnectorRequestCard & { threadId: string; toolName: string };

export async function replaceSavedConnectorResult(db: Or3DB, location: SavedCallLocation, result: string,
    load: () => Promise<SavedCall>, assertCurrent: () => void) {
    const { threadId, messageId, callId } = location;
    const storage = await prepareToolResultStorage(result, { threadId, parentAssistantId: messageId, callId });
    const updates = (row: Message, data: Record<string, unknown>) =>
        ({ data, updated_at: nowSec(), clock: nextClock(row.clock), hlc: generateHLC() });
    await db.transaction('rw', getWriteTxTableNames(db, 'messages', { include: ['threads', 'kv'] }), async () => {
        const { assistant, data, calls, call } = await load();
        const linked = await db.messages.where('thread_id').equals(threadId).filter(row => {
            const data = row.data as Record<string, unknown> | undefined;
            return !row.deleted && row.role === 'tool' && data?.parent_assistant_id === messageId &&
                data.tool_call_id === callId && data.tool_name === call.name && data.tool_status === call.status;
        }).limit(2).toArray();
        assertCurrent();
        if (linked.length !== 1) throw new Error('The saved result is unavailable.');
        const toolResult = linked[0]!;
        if (storage.rows.length) await db.kv.bulkPut(storage.rows);
        const completed: ToolCallInfo = { ...call, status: 'complete', outcome: 'completed',
            error: undefined, result: storage.result, completedAt: Date.now() };
        await db.messages.update(messageId, updates(assistant, { ...data,
            tool_calls: calls.map(item => item.id === callId ? completed : item) }));
        await db.messages.update(toolResult.id, updates(toolResult, { ...(toolResult.data as Record<string, unknown>),
            content: storage.result, tool_status: 'complete', tool_error: null }));
    });
}
