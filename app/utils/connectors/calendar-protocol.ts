import { checkCalendarTime, type CalendarChoices, type Invitation } from './calendar-actions';

export type CalendarBooking = { status: 'sent' } | { status: 'taken'; choices: CalendarChoices };

type CalendarCall = (
    name: 'check_time' | 'send_invitation' | 'find_invitation',
    args: Record<string, unknown>, beforeDispatch?: () => void,
) => Promise<Record<string, unknown>>;

export async function bookCalendarInvitation(
    invitation: Invitation, requestId: string, call: CalendarCall, beforeDispatch: () => void,
): Promise<CalendarBooking> {
    const { slot, organizer, guest, destination, text } = invitation;
    const args = { slot, organizer, guest };
    const check = checkCalendarTime(await call('check_time', args), invitation);
    if (!check.available) return { status: 'taken', choices: check.choices };
    const reply = await call('send_invitation', { ...args, destination, text, requestId }, beforeDispatch);
    if (reply.requestId === requestId && reply.status === 'sent') return { status: 'sent' };
    if (reply.requestId === requestId && reply.status === 'taken')
        return { status: 'taken', choices: checkCalendarTime(reply, invitation).choices };
    throw new Error('The calendar did not confirm the invitation.');
}

export async function findCalendarInvitation(requestId: string, call: CalendarCall, details?: Record<string, unknown>) {
    const reply = await call('find_invitation', { ...details, requestId });
    if (reply.requestId === requestId && (reply.status === 'sent' || reply.status === 'not_sent' || reply.status === 'unknown'))
        return reply.status;
}
