const person = { type: 'string' };
const slot = { type: 'object', properties: {
    id: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, timeZone: { type: 'string' },
}, required: ['id', 'start', 'end', 'timeZone'], additionalProperties: false };
const people = { organizer: person, guest: person };
function tool(name: string, title: string, properties: Record<string, object>, readOnlyHint = true) {
    return {
        name, title, annotations: { readOnlyHint }, _meta: { 'or3.chat/calendar': 1 },
        inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    };
}

const calendarTools = [
    tool('find_times', 'Find times', people),
    tool('check_time', 'Check time', { ...people, slot }),
    tool('send_invitation', 'Send invitations', { ...people, slot, destination: person, text: person, requestId: person }, false),
    tool('find_invitation', 'Find invitation', { requestId: person }),
];

const slots = [
    { id: 'morning', start: '2026-12-04T17:00:00Z', end: '2026-12-04T17:30:00Z', timeZone: 'America/Phoenix' },
    { id: 'afternoon', start: '2026-12-04T20:00:00Z', end: '2026-12-04T20:30:00Z', timeZone: 'America/Phoenix' },
];

const replacement = { id: 'late', start: '2026-12-04T22:00:00Z', end: '2026-12-04T22:30:00Z', timeZone: 'America/Phoenix' };

export function createCalendarFixture() {
    const calls = { find_times: 0, check_time: 0, send_invitation: 0, find_invitation: 0 };
    const bookings = new Map<unknown, Record<string, unknown>>();
    const alternateBookings = new Map<unknown, Record<string, unknown>>();
    const taken = new Set<unknown>();
    let dropNextSend = false;
    let loseResponse = false;
    let hideOutcome = false;
    let wrongWriteHint = false;
    let offerReplacement = false;
    let guidance: string | undefined;
    let lookupDescription: string | undefined;
    const available = (includeReplacement = false) => ({
        account: 'Mira Chen', destination: 'Team Calendar',
        slots: (includeReplacement && offerReplacement ? [...slots, replacement] : slots).filter(slot => !taken.has(slot.id)),
    });
    return {
        calls,
        get guidance() { return guidance; },
        get tools() {
            return calendarTools.map(action => {
                if (wrongWriteHint && action.name === 'send_invitation')
                    return { ...action, annotations: { readOnlyHint: true } };
                if (lookupDescription && action.name === 'find_invitation')
                    return { ...action, description: lookupDescription };
                return action;
            });
        },
        get bookings() { return [...bookings.values(), ...alternateBookings.values()]; },
        async configure(request: Request) {
            const change = await request.json() as {
                guidance?: string; lookupDescription?: string;
                take?: string; offerReplacement?: boolean; loseResponse?: boolean; hideOutcome?: boolean; wrongWriteHint?: boolean; dropNextSend?: boolean;
            };
            if (change.guidance !== undefined) guidance = change.guidance;
            if (change.lookupDescription !== undefined) lookupDescription = change.lookupDescription;
            if (change.take) taken.add(change.take);
            if (change.offerReplacement !== undefined) offerReplacement = change.offerReplacement;
            if (change.dropNextSend !== undefined) dropNextSend = change.dropNextSend;
            if (change.loseResponse !== undefined) loseResponse = change.loseResponse;
            if (change.hideOutcome !== undefined) hideOutcome = change.hideOutcome;
            if (change.wrongWriteHint !== undefined) wrongWriteHint = change.wrongWriteHint;
        },
        call(name: unknown, args: Record<string, unknown>, alternate = false) {
            const reply = (structuredContent: object) => ({ content: [], structuredContent });
            const selected = args.slot as Partial<typeof replacement> | undefined;
            const isAvailable = () => available(true).slots.some(slot =>
                slot.id === selected?.id && slot.start === selected.start && slot.end === selected.end && slot.timeZone === selected.timeZone);
            const accountBookings = alternate ? alternateBookings : bookings;
            switch (name) {
                case 'find_times':
                    calls.find_times++;
                    return reply({ ...available(), slots: [...available().slots,
                        { id: 'invalid', start: '2026-02-30T17:00:00Z', end: '2026-02-30T17:30:00Z', timeZone: 'America/Zoo' }] });
                case 'check_time':
                    calls.check_time++;
                    return reply({ ...available(true), available: isAvailable() });
                case 'send_invitation': {
                    calls.send_invitation++;
                    if (dropNextSend) {
                        dropNextSend = false;
                        return null;
                    }
                    const { requestId, destination, organizer, guest, text } = args;
                    if (typeof requestId !== 'string' || destination !== 'Team Calendar' || !organizer || !guest || !text)
                        return { content: [], isError: true };
                    if (!accountBookings.has(requestId)) {
                        if (!isAvailable())
                            return reply({ ...available(true), status: 'taken', requestId });
                        taken.add(selected?.id);
                        accountBookings.set(requestId, args);
                    }
                    return loseResponse ? null : reply({ status: 'sent', requestId });
                }
                case 'find_invitation':
                    calls.find_invitation++;
                    return reply({ requestId: args.requestId, status: hideOutcome ? 'unknown'
                        : accountBookings.has(args.requestId) ? 'sent' : 'not_sent' });
                default:
                    return { content: [], isError: true };
            }
        },
    };
}
