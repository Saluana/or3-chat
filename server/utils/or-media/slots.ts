import { toolCallFingerprint } from '~~/shared/chat/tool-ledger';
import type { Receipt } from '../background-jobs/durable-tools';
import type { MediaKind } from '~~/shared/or-media/types';

// Compute the slot under the same serialized checkpoint as the reservation.
// A failed preflight is free. Once dispatched, a slot is never reusable.
export function mediaSlot(kind: MediaKind, args: Record<string, unknown>, records: readonly Receipt[], limit: number) {
    const paid = records.filter(row => row.name === 'generate_' + kind && row.state.submitted);
    if (kind === 'video') return paid.length ? undefined : { submitted: true };
    const prompt = toolCallFingerprint('generate_image', JSON.stringify(String(args.prompt).trim().replace(/\s+/g, ' ')));
    if (paid.length >= limit || paid.some(row => row.outcome?.error ||
        (args.imageIndex === undefined && row.state.prompt === prompt))) return;
    let index = args.imageIndex === undefined ? 1 : Number(args.imageIndex);
    const used = (n: number) => paid.some(row => row.state.imageIndex === n);
    if (args.imageIndex === undefined) while (used(index)) index++;
    if (!Number.isInteger(index) || index < 1 || index > limit || used(index)) return;
    return { submitted: true, imageIndex: index, prompt };
}
