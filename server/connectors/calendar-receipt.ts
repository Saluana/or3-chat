import { createHash } from 'node:crypto';
import { invitationSchema, type CalendarTarget, type Invitation } from '~/utils/connectors/calendar-actions';
import type { CalendarBooking } from '~/utils/connectors/calendar-protocol';
import { changed, denied } from './access';
import type { openSettings } from './store';

type Receipt = { requestId: string; digest: string; state: 'dispatching' | 'sent' | 'not_sent'; invitation?: Invitation };
type AttemptMarker = boolean | 'claimed';

const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const receiptKey = (userId: string, serviceId: string, threadId: string, card: string) =>
    'chat.connectors.approval.' + hash([userId, serviceId, threadId, card]);
const attemptKey = (key: string, id: string) => key + '.not-sent.' + id;

export async function readCalendarReceipt(settings: ReturnType<typeof openSettings>, userId: string,
    target: CalendarTarget, card: string) {
    // Stored JSON can contain an unrecognized state; never assume it means sent.
    const { value } = await settings.read<(Omit<Receipt, 'state'> & { state: unknown }) | null>(
        receiptKey(userId, target.id, target.threadId, card), null,
    );
    if (!value) return null;
    const phase = value.state === 'dispatching' ? 'uncertain' : value.state === 'not_sent' ? 'failed'
        : value.state === 'sent' ? 'sent' : undefined;
    const invitation = invitationSchema.safeParse(value.invitation);
    if (!phase || !invitation.success || hash(invitation.data) !== value.digest || hash(invitation.data.target) !== hash(target))
        throw changed();
    return { requestId: value.requestId, phase, invitation: invitation.data } as const;
}

/** Consume the click before contending for the member lease, including clicks that lose it. */
export async function claimCalendarAttempt(settings: ReturnType<typeof openSettings>, userId: string,
    serviceId: string, threadId: string, card: string, requestId: string) {
    const key = attemptKey(receiptKey(userId, serviceId, threadId, card), requestId);
    const marker = await settings.read<AttemptMarker>(key, false);
    if (marker.value) return false;
    await settings.write(key, marker.raw, 'claimed');
    return true;
}

/** A stable card key fences competing approvals across browsers and workers. */
export async function calendarReceipt(settings: ReturnType<typeof openSettings>, userId: string, card: string,
    invitation: Invitation, requestId: string) {
    const { target } = invitation;
    const key = receiptKey(userId, target.id, target.threadId, card);
    const digest = hash(invitation);
    let current = await settings.read<Receipt | null>(key, null);
    const matches = () => current.value?.digest === digest;
    const retiredKey = (id: string) => attemptKey(key, id);
    const retirement = (id: string) => settings.read<AttemptMarker>(retiredKey(id), false);
    const retire = async (id: string) => {
        const { raw, value } = await retirement(id);
        if (value !== true) await settings.write(retiredKey(id), raw, true);
    };
    const write = async (requestId: string, state: Receipt['state']) => {
        await settings.write(key, current.raw, { requestId, digest, state, invitation });
        current = await settings.read<Receipt | null>(key, null);
        if (current.value?.requestId !== requestId || !matches()) throw changed();
    };
    let dispatched = false;
    return {
        hasDispatched: () => dispatched,
        async knownBooking(freshClick: boolean): Promise<CalendarBooking | undefined> {
            if (current.value?.state === 'sent') {
                if (!matches()) throw denied();
                return { status: 'sent' };
            }
            if (current.value?.state === 'dispatching' ||
                (current.value?.state === 'not_sent' && current.value.requestId === requestId) ||
                !freshClick || (await retirement(requestId)).value !== 'claimed') throw changed();
        },
        async beforeDispatch() {
            const marker = await retirement(requestId);
            if (marker.value !== 'claimed') throw changed();
            await settings.write(retiredKey(requestId), marker.raw, true);
            // Keep the previous terminal ID fenced after its card receipt is replaced.
            if (current.value?.state === 'not_sent') await retire(current.value.requestId);
            await write(requestId, 'dispatching');
            dispatched = true;
        },
        async conclude(result: CalendarBooking) {
            if (dispatched) await write(requestId, result.status === 'sent' ? 'sent' : 'not_sent');
            else if (result.status === 'taken') await retire(requestId);
        },
        async find(checkUpstream: (requestId: string) => Promise<'sent' | 'not_sent' | 'unknown'>) {
            const saved = current.value;
            if (!saved || saved.state === 'not_sent') {
                await retire(requestId);
                return 'not_sent';
            }
            if (!matches()) return 'unknown';
            if (saved.state === 'sent') return 'sent';
            const result = await checkUpstream(saved.requestId);
            if (result !== 'unknown') await write(saved.requestId, result);
            if (result === 'not_sent' && requestId !== saved.requestId) await retire(requestId);
            return result;
        },
    };
}
