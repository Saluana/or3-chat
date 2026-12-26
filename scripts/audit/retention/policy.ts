import { z } from 'zod';
import { evaluateAccess } from '../../../packages/hosted-billing/runtime/server/entitlement';

const DAY = 86_400_000;
const WINDOW = 30 * DAY;
// Keep accidentally unconverted Unix seconds out of the millisecond fields.
const ms = z.int().min(Date.UTC(2000, 0)).max(Date.UTC(9999, 0));
const end = z.union([ms, z.literal(0)]);
const revision = z.int().nonnegative();
const billing = z.strictObject({
    status: z.enum(['', 'active', 'past_due', 'incomplete', 'incomplete_expired', 'canceled', 'unpaid', 'paused', 'trialing']),
    paidUntilMs: end,
    graceUntilMs: end,
    trialEndsMs: end,
    grantUntilMs: end,
    extensionUntilMs: end,
    cancelAtPeriodEnd: z.boolean(),
    // Reflect reconciliation, disputes, pauses, checkout and support work.
    review: z.enum(['clear', 'paused', 'dispute', 'payment_retry', 'pending_checkout', 'pending_support', 'unknown']),
    previousAccess: z.enum(['confirmed', 'denied', 'unknown']),
    revision,
    confirmedFinalEndMs: ms.nullable(),
    // Successful deliveries only, scoped to this entitlement revision.
    notices: z.strictObject({
        revision,
        initialMs: ms.nullable(),
        sevenDaysMs: ms.nullable(),
        oneDayMs: ms.nullable(),
    }).nullable(),
});
const trash = z.discriminatedUnion('state', [
    z.strictObject({ state: z.enum(['none', 'restored', 'offline_pending']) }),
    z.strictObject({ state: z.literal('accepted'), acceptedMs: ms }),
    z.strictObject({ state: z.literal('accepted_seconds'), acceptedSeconds: z.int().min(946684800).max(253370764800) }),
]);

// One row per unique physical target. Producers must deduplicate all references
// before assigning an opaque, snapshot-local integer. No names, hashes or URLs.
const target = z.strictObject({
    ordinal: z.int().positive(),
    bytes: z.int().nonnegative().nullable(),
    ownership: z.enum(['personal', 'shared', 'member_only', 'transferred', 'unknown']),
    provider: z.enum(['qualified', 'legacy', 'unsupported', 'unknown']),
    references: z.enum(['clear', 'live', 'unknown']),
    writes: z.enum(['clear', 'in_flight', 'unknown']),
    hold: z.enum(['clear', 'held', 'unknown']),
    trash,
    billing: billing.nullable(),
});
const snapshot = z.strictObject({
    schemaVersion: z.literal(1),
    rolloutMs: ms,
    targets: z.array(target).max(20_000),
});

type Target = z.infer<typeof target>;
type Billing = z.infer<typeof billing>;
type Window = { reason: string; untilMs?: number; blocked?: boolean };

export function expiryWindow(account: Billing | null, now: number, rollout: number): Window {
    if (!account) return { reason: 'billing_unknown', blocked: true };
    const { access } = evaluateAccess({
        subscription_status: account.status,
        subscription_id: account.status ? 'redacted' : null,
        paid_until: account.paidUntilMs,
        trial_ends_at: account.trialEndsMs,
        renewal_grace_until: account.graceUntilMs,
        review_required: 0,
    }, { paidStorageGb: 0, trialStorageGb: 0, revision: 0 }, now, {
        revision: account.revision,
        grantUntil: account.grantUntilMs,
        trialExtensionUntil: account.extensionUntilMs,
        bonusBytes: 0, bonusUntil: null, grantStorageBytes: 0,
        hostedPause: null, uploadPause: null, jobPause: null,
    });
    if (account.review !== 'clear') return { reason: account.review, blocked: true };
    if (access.allowed) return { reason: account.cancelAtPeriodEnd && access.source === 'paid'
        ? 'scheduled_cancellation' : access.source };
    if (account.previousAccess !== 'confirmed') return { reason: 'no_confirmed_previous_access', blocked: true };
    if (!['', 'canceled'].includes(account.status)) return { reason: 'subscription_unresolved', blocked: true };
    const end = account.confirmedFinalEndMs;
    if (!end || end > now || end < Math.max(account.paidUntilMs, account.graceUntilMs,
        account.trialEndsMs, account.grantUntilMs, account.extensionUntilMs)) {
        return { reason: 'final_end_unconfirmed', blocked: true };
    }
    const start = Math.max(end, rollout);
    const n = account.notices;
    if (!n || n.revision !== account.revision || !n.initialMs || n.initialMs < start || n.initialMs > now) {
        return { reason: 'initial_notice_unverified', blocked: true, untilMs: start + WINDOW };
    }
    // An early, stale or out-of-order reminder cannot satisfy a later milestone.
    let untilMs = n.initialMs + WINDOW;
    for (const [days, sent] of [[7, n.sevenDaysMs], [1, n.oneDayMs]] as const) {
        const due = untilMs - days * DAY;
        if (!sent || sent < due || sent > now) {
            return now < due && !sent ? { reason: 'recovery', untilMs }
                : { reason: 'reminder_unverified', blocked: true, untilMs };
        }
        untilMs = sent + days * DAY;
    }
    return { reason: now < untilMs ? 'recovery' : 'expired', untilMs };
}

export function classify(row: Target, now: number, rollout: number) {
    const expiry = expiryWindow(row.billing, now, rollout);
    const reasons: string[] = [];
    if (row.ownership !== 'personal') reasons.push('ownership_' + row.ownership);
    if (row.provider !== 'qualified') reasons.push('provider_' + row.provider);
    if (row.references !== 'clear') reasons.push('references_' + row.references);
    if (row.writes !== 'clear') reasons.push('writes_' + row.writes);
    if (row.hold !== 'clear') reasons.push('hold_' + row.hold);
    if (row.bytes === null) reasons.push('size_unknown');
    // The projection cannot prove that an unverified billing window would
    // end before Trash. Exclude the target even when the Trash clock is due.
    if (expiry.blocked) reasons.push(expiry.reason);

    const t = row.trash;
    if (t.state === 'offline_pending') reasons.push('trash_offline_pending');
    const accepted = t.state === 'accepted' ? t.acceptedMs
        : t.state === 'accepted_seconds' ? t.acceptedSeconds * 1000 : null;
    if (accepted !== null && accepted > now) reasons.push('future_acceptance');
    const trashEnd = accepted !== null ? Math.max(accepted, rollout) + WINDOW : 0;
    const deadline = Math.max(trashEnd, expiry.untilMs ?? 0) || null;
    const disposition = reasons.length ? 'excluded'
        : !deadline ? 'retain' : deadline > now ? 'recoverable' : 'projectedDue';
    return { disposition, deadline, reasons, entitlement: expiry.reason } as const;
}

function tally() {
    return { count: 0, knownBytes: 0, unknownSizes: 0 };
}

export function audit(input: unknown, asOf: number) {
    const { targets, rolloutMs } = snapshot.parse(input);
    if (ms.parse(asOf) < rolloutMs) throw new Error('Rollout after audit');
    const seen = new Set<number>();
    const totals = tally();
    const byDisposition = { excluded: tally(), retain: tally(), recoverable: tally(), projectedDue: tally() };
    const exclusions: Record<string, number> = {};
    const entitlements: Record<string, number> = {};
    let earliestDue: number | null = null;
    let nextDeadline: number | null = null;
    for (const row of targets) {
        if (seen.has(row.ordinal)) throw new Error('Duplicate target');
        seen.add(row.ordinal);
        const { disposition, deadline, reasons, entitlement } = classify(row, asOf, rolloutMs);
        for (const group of [totals, byDisposition[disposition]]) {
            group.count++;
            if (row.bytes === null) group.unknownSizes++;
            else group.knownBytes += row.bytes;
            if (!Number.isSafeInteger(group.knownBytes)) throw new Error('Invalid byte total');
        }
        for (const reason of reasons) exclusions[reason] = (exclusions[reason] ?? 0) + 1;
        entitlements[entitlement] = (entitlements[entitlement] ?? 0) + 1;
        if (disposition === 'projectedDue' && deadline) earliestDue = Math.min(earliestDue ?? deadline, deadline);
        if (disposition === 'recoverable' && deadline) nextDeadline = Math.min(nextDeadline ?? deadline, deadline);
    }
    return {
        schemaVersion: 1, mode: 'sanitized-projection', deletionAuthorized: false,
        asOf: new Date(asOf).toISOString(), rollout: new Date(rolloutMs).toISOString(),
        totals, byDisposition, exclusions, entitlementsByTarget: entitlements,
        earliestProjectedDue: earliestDue && new Date(earliestDue).toISOString(),
        nextRecoveryDeadline: nextDeadline && new Date(nextDeadline).toISOString(),
    };
}
