import { serializeConnectorResult } from './connector-result';
import { z } from 'zod';
import { asConnectorRecord } from './mcp-client';
import { containsConnectorKey } from './credential-echo';
import { looksHighImpact } from '../../../shared/chat/cloud-connectors';

const display = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u);
const slotId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const iso = z.string().max(40).datetime({ offset: true });
const timeZone = z.string().max(80).regex(/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z_0-9+-]+)+)$/).refine(value => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
    catch { return false; }
});
const slotSchema = z.object({ id: slotId, start: iso, end: iso, timeZone })
    .refine(slot => Date.parse(slot.end) > Date.parse(slot.start));
const people = z.object({ organizer: display, guest: display });
const invitationText = z.string().min(1).max(2000)
    .refine(value => Boolean(value.trim()) && !/[\p{Bidi_Control}\u0000-\u0008\u000b-\u001f\u007f]/u.test(value));
export const calendarSelectionSchema = z.object({
    slotId, slot: slotSchema.optional(), replacementOfferId: z.string().uuid().optional(),
    text: invitationText.optional(), canceled: z.boolean().optional(),
});
export type CalendarSelection = z.infer<typeof calendarSelectionSchema>;
const venue = z.object({ destination: display, account: display.optional() });
const targetSchema = z.object({
    id: z.string().uuid(), grant: z.string().uuid(), revision: z.string().uuid(),
    tool: z.string(), threadId: z.string().min(1).max(256), service: display,
    projectId: z.string().nullable(),
});
const choiceSchema = people.merge(venue).extend({
    slots: z.array(slotSchema).max(12), target: targetSchema.optional(),
});
export const invitationSchema = people.merge(venue).extend({
    target: targetSchema, slot: slotSchema, text: invitationText,
});
const calendarResultSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('calendar-times'), choices: choiceSchema }),
    z.object({ kind: z.literal('calendar-invitation'), invitation: invitationSchema }),
]);
export type CalendarResult = z.infer<typeof calendarResultSchema>;
export type CalendarSlot = z.infer<typeof slotSchema>;
export type CalendarChoices = z.infer<typeof choiceSchema>;
export type CalendarTarget = z.infer<typeof targetSchema>;
export type Invitation = z.infer<typeof invitationSchema>;

export function readCalendarResult(value: unknown) {
    const result = calendarResultSchema.safeParse(value);
    return result.success ? result.data : null;
}

export function isHighImpactConnectorDefinition(value: Record<string, unknown>) {
    const hints = asConnectorRecord(value.annotations);
    const title = typeof value.title === 'string' && value.title.trim() ? value.title : hints?.title;
    return hints?.destructiveHint === true ||
        looksHighImpact(String(value.name), String(value.description ?? ''), typeof title === 'string' ? title : '');
}

export function calendarOperation(value: Record<string, unknown>) {
    if (asConnectorRecord(value._meta)?.['or3.chat/calendar'] !== 1 ||
        asConnectorRecord(value.execution)?.taskSupport === 'required' ||
        asConnectorRecord(value.inputSchema)?.type !== 'object') return;
    const read = asConnectorRecord(value.annotations)?.readOnlyHint;
    if (value.name === 'send_invitation' && read === false) return 'calendar-invitation';
    if (read !== true || isHighImpactConnectorDefinition(value)) return;
    if (value.name === 'find_times') return 'calendar-times';
    if (value.name === 'check_time' || value.name === 'find_invitation') return value.name;
}

export { calendarProposalParameters } from '../../../shared/chat/cloud-connectors';

export function calendarSlotOffset(slot: CalendarSlot) {
    const format = new Intl.DateTimeFormat('en-US', { timeZone: slot.timeZone, timeZoneName: 'longOffset' });
    const offsetAt = (instant: number) => format.formatToParts(instant).find(part => part.type === 'timeZoneName')?.value ?? 'GMT';
    const offsetMillis = (offset: string) => {
        const [hours = 0, minutes = 0, seconds = 0] = offset.slice(4).split(':').map(Number);
        return (offset[3] === '-' ? -1 : 1) * ((hours * 60 + minutes) * 60 + seconds) * 1000;
    };
    const day = 86_400_000;
    const start = Date.parse(slot.start);
    const end = Date.parse(slot.end);
    const ambiguous = (instant: number) => {
        const offset = offsetAt(instant);
        return [-day, day].some(delta => {
            const other = offsetAt(instant + delta);
            const alternative = instant + offsetMillis(offset) - offsetMillis(other);
            return other !== offset && offsetAt(alternative) === other;
        });
    };
    const startOffset = offsetAt(start);
    const endOffset = offsetAt(end);
    const utc = (offset: string) => offset.replace(/^GMT/, 'UTC');
    if (startOffset !== endOffset) return `${utc(startOffset)} to ${utc(endOffset)}`;
    if (ambiguous(start) || ambiguous(end)) return utc(startOffset);
}

export function invitationForSlot({ target, organizer, guest, destination, account }: CalendarChoices, slot: CalendarSlot) {
    if (!target) return;
    return { target, slot, organizer, guest, destination, account, text: 'Could we meet at this time?' };
}

export function sameCalendarSlot(first: CalendarSlot, second: CalendarSlot) {
    return first.id === second.id && first.start === second.start && first.end === second.end && first.timeZone === second.timeZone;
}

export function reviewCalendarSelection(result: CalendarResult, selection?: CalendarSelection, offeredSlot?: CalendarSlot) {
    const slot = selection?.replacementOfferId ? offeredSlot : result.kind === 'calendar-times'
        ? result.choices.slots.find(candidate => candidate.id === selection?.slotId)
        : result.invitation.slot;
    if (!slot || (selection && selection.slotId !== slot.id) ||
        (selection?.replacementOfferId && !selection.slot) ||
        (selection?.slot && !sameCalendarSlot(selection.slot, slot))) return;

    const draft = result.kind === 'calendar-times' ? invitationForSlot(result.choices, slot) : { ...result.invitation, slot };
    return draft && selection?.text !== undefined ? { ...draft, text: selection.text } : draft;
}

export function readInvitationText(value: unknown) {
    const parsed = invitationText.safeParse(value);
    return parsed.success ? parsed.data : undefined;
}

export function checkedCalendarReply(reply: Record<string, unknown>, key?: string) {
    const value = asConnectorRecord(reply.structuredContent);
    if (reply.isError === true || !value || containsConnectorKey(reply, key))
        throw new Error('The calendar reply could not be verified.');
    return value;
}

function readChoices(value: Record<string, unknown>, participants: z.infer<typeof people>, target?: CalendarTarget) {
    if (!Array.isArray(value.slots) || value.slots.length > 64)
        throw new Error('The calendar did not return a usable list of times.');
    const parsed = value.slots.flatMap(raw => {
        const slot = slotSchema.safeParse(raw);
        return slot.success ? [slot.data] : [];
    });
    const slots = parsed.filter(slot => parsed.filter(other => other.id === slot.id).length === 1).slice(0, 12);
    return choiceSchema.parse({ ...venue.parse(value), ...participants, slots, target });
}

export async function calendarModelResult(
    kind: CalendarResult['kind'], args: Record<string, unknown>, target: CalendarTarget | undefined,
    findTimes: (people: { organizer: string; guest: string }) => Promise<Record<string, unknown>>,
    secrets: readonly string[] = [],
) {
    const participants = people.parse(args);
    if (kind === 'calendar-invitation' && !target) throw new Error('Invitations are unavailable for this chat.');
    const id = kind === 'calendar-invitation' ? slotId.parse(args.slotId) : undefined;
    const reply = await findTimes(participants);
    if (reply.isError === true) return serializeConnectorResult(reply, secrets);
    if (secrets.some(secret => containsConnectorKey(reply, secret)))
        throw new Error('The calendar reply could not be verified.');
    const choices = readChoices(checkedCalendarReply(reply), participants, target);
    if (kind === 'calendar-times') return JSON.stringify({
        kind, choices, text: 'Available times are shown in a card. Use a returned slot ID to propose an invitation if requested.',
    });
    const slot = choices.slots.find(slot => slot.id === id);
    if (!slot) throw new Error('That time is no longer available. Find times again.');
    return JSON.stringify({
        kind, invitation: invitationForSlot(choices, slot),
        text: 'The invitation is ready for the person to review. It has not been sent.',
    });
}

export function checkCalendarTime(value: Record<string, unknown>, invitation: Invitation) {
    const choices = readChoices(value, people.parse(invitation), invitation.target);
    if (choices.destination !== invitation.destination || choices.account !== invitation.account)
        throw new Error('The calendar or connected account changed.');
    const selected = choices.slots.find(slot => slot.id === invitation.slot.id);
    const available = value.available === true && selected !== undefined && sameCalendarSlot(selected, invitation.slot);
    return { available, choices: available ? choices : {
        ...choices, slots: choices.slots.filter(slot => slot.id !== invitation.slot.id),
    } };
}
