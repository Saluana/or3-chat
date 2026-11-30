import { createHash } from 'node:crypto';
import { asConnectorRecord } from '~/utils/connectors/mcp-client';
import { calendarModelResult, calendarOperation, calendarSelectionSchema, checkedCalendarReply,
    invitationSchema, readCalendarResult, reviewCalendarSelection, type CalendarSlot, type Invitation } from '~/utils/connectors/calendar-actions';
import { bookCalendarInvitation, findCalendarInvitation } from '~/utils/connectors/calendar-protocol';
import { containsConnectorKey } from '~/utils/connectors/credential-echo';
import type { CloudConnectorAction } from '~~/shared/chat/cloud-connectors';
import { readToolCardStates } from '~~/shared/chat/tool-card-data';
import { TOOL_ROUTING_TOOL, parseToolRoutingCall } from '~~/shared/chat/tool-routing';
import { matchesToolResultStorage, parseToolResultArtifact } from '~~/shared/chat/tool-result-artifact';
import { denied, requireConnectorThread, type ConnectorAccess } from './access';
import type { openSettings, Service } from './store';

export type CalendarApproval = {
    operation: 'book' | 'find' | 'validate';
    invitation: Invitation;
    card: { messageId: string; callId: string };
    requestId: string;
    preview?: string;
};

export function calendarAction(listed: unknown[], name: 'find_times' | 'check_time' | 'find_invitation', secrets: readonly string[]) {
    const matches = listed.map(asConnectorRecord).filter(item => item?.name === name);
    const [action] = matches;
    return matches.length === 1 && action && !secrets.some(secret => containsConnectorKey(action, secret))
        && calendarOperation(action) === (name === 'find_times' ? 'calendar-times' : name);
}

export async function authorizeCalendarCard(access: ConnectorAccess,
    input: Pick<CalendarApproval, 'card'> & { invitation: Pick<Invitation, 'target'> },
    service: Service, signal: AbortSignal) {
    const { target } = input.invitation;
    if (target.projectId !== null) throw denied();
    const { history } = await requireConnectorThread(access, target.threadId, signal);
    const result = await history.read({ kind: 'messages', message_ids: [input.card.messageId] });
    if (result.status !== 'ok') throw denied();
    const message = result.messages?.find(item => item.id === input.card.messageId && item.thread_id === target.threadId
        && item.role === 'assistant' && !item.deleted);
    const data = asConnectorRecord(message?.data);
    const calls = data?.tool_calls;
    const call = Array.isArray(calls) ? calls.map(asConnectorRecord).find(item => item?.id === input.card.callId) : undefined;
    const routed = call?.name === TOOL_ROUTING_TOOL && typeof call.args === 'string' ? parseToolRoutingCall(call.args) : undefined;
    const name = routed?.action === 'call' ? routed.name : call?.name;
    if (call?.status !== 'complete' || !service.actions.some(action => action.toolName === name && action.calendar
        && service.selectedActions.includes(action.name))) throw denied();
    await access.authorize();
    signal.throwIfAborted();
    return { result: call.result, states: data?.tool_cards };
}

function replacementChoicesKey(userId: string, input: CalendarApproval, offerId: string) {
    const { id, grant, revision, threadId } = input.invitation.target;
    const scope = [userId, id, grant, revision, threadId, input.card.messageId, input.card.callId, offerId];
    return 'chat.connectors.calendar-choices.' + createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

export async function saveCalendarReplacementChoices(settings: ReturnType<typeof openSettings>, userId: string,
    input: CalendarApproval, slots: CalendarSlot[]) {
    await settings.write(replacementChoicesKey(userId, input, input.requestId), null, slots);
}

export async function assertCalendarReview(card: Awaited<ReturnType<typeof authorizeCalendarCard>>, input: CalendarApproval,
    settings: ReturnType<typeof openSettings>, userId: string) {
    const { callId, messageId } = input.card;
    if (typeof card.result !== 'string') throw denied();
    let preview = card.result;
    // Foreground results are saved as references to immutable chunks. Verify the
    // supplied bytes against the canonical reference and its original card identity.
    if (parseToolResultArtifact(card.result)) {
        if (!input.preview || !matchesToolResultStorage(card.result, input.preview, {
            threadId: input.invitation.target.threadId, parentAssistantId: messageId, callId,
        })) throw denied();
        preview = input.preview;
    }
    let raw: unknown;
    try { raw = JSON.parse(preview); } catch { throw denied(); }
    const result = readCalendarResult(raw);
    if (!result) throw denied();

    const entry = asConnectorRecord(card.states)?.[callId];
    const parsed = calendarSelectionSchema.optional().safeParse(
        entry === undefined ? undefined : readToolCardStates(card.states)?.[callId]?.state ?? null,
    );
    if (!parsed.success || parsed.data?.canceled) throw denied();
    const selection = parsed.data;
    let offeredSlot: CalendarSlot | undefined;
    if (selection?.replacementOfferId) {
        const choices = await settings.read<CalendarSlot[]>(replacementChoicesKey(userId, input, selection.replacementOfferId), []);
        offeredSlot = choices.value.find(slot => slot.id === selection.slotId);
    }
    const reviewed = reviewCalendarSelection(result, selection, offeredSlot);
    if (!reviewed || JSON.stringify(invitationSchema.parse(reviewed)) !== JSON.stringify(input.invitation)) throw denied();
}

type Call = (name: string, args: Record<string, unknown>, beforeDispatch?: () => Promise<void>) => Promise<Record<string, unknown>>;
const checked = (reply: Record<string, unknown>, secrets: readonly string[]) => {
    if (secrets.some(secret => containsConnectorKey(reply, secret))) throw denied();
    return checkedCalendarReply(reply);
};

export function calendarPreview(kind: NonNullable<CloudConnectorAction['calendar']>, service: Service, grant: string, threadId: string,
    args: Record<string, unknown>, call: Call, secrets: readonly string[]) {
    const write = service.actions.find(item => item.calendar === 'calendar-invitation' && service.selectedActions.includes(item.name));
    const target = write && { id: service.id, tool: write.toolName, grant, revision: service.revision, threadId,
        projectId: null, service: service.name };
    return calendarModelResult(kind, args, target, async people => {
        const reply = await call('find_times', people);
        if (secrets.some(secret => containsConnectorKey(reply, secret))) throw denied();
        return reply;
    }, secrets);
}

export async function bookCloudInvitation(input: CalendarApproval, call: Call, listed: unknown[], secrets: readonly string[],
    beforeDispatch: () => Promise<void>) {
    if (!calendarAction(listed, 'check_time', secrets) || !calendarAction(listed, 'find_invitation', secrets)) throw denied();
    const { invitation, requestId } = input;
    return bookCalendarInvitation(invitation, requestId, async (name, args) =>
        checked(await call(name, args, name === 'send_invitation' ? beforeDispatch : undefined), secrets), () => {});
}

export async function findCloudInvitation(requestId: string, call: Call, listed: unknown[], secrets: readonly string[]) {
    if (!calendarAction(listed, 'find_invitation', secrets)) throw denied();
    return await findCalendarInvitation(requestId, async (name, args) => checked(await call(name, args), secrets)) ?? 'unknown';
}
