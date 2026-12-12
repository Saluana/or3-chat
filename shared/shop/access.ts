import type { ShopGrant, ShopTerms } from './contracts';

export type ShopAccess = 'allowed' | 'plan-required' | 'unavailable';

export interface ShopAccessInput {
    /** Null when the plugin has no offer. */
    terms: ShopTerms | null | 'invalid';
    /** Every grant that could be read. */
    grants: readonly ShopGrant[];
    /** False when some ownership records could not be read. */
    grantsComplete: boolean;
    /** The person's own plan or trial, never the workspace owner's. */
    personalPlan: 'current' | 'absent' | 'unknown';
    now: number;
}

export function isLiveGrant(grant: ShopGrant, now: number): boolean {
    return (
        grant.startsAt <= now &&
        grant.revokedAt === null &&
        (grant.endsAt === null || grant.endsAt > now)
    );
}

/** The Shop switches are deliberately not an input: they control shopping, not access. */
export function evaluateShopAccess(input: ShopAccessInput): ShopAccess {
    if (input.terms === 'invalid') return 'unavailable';
    if (input.terms === null || input.terms.kind === 'free') return 'allowed';
    if (input.grants.some((grant) => isLiveGrant(grant, input.now))) return 'allowed';
    if (input.personalPlan === 'current') return 'allowed';
    // Missing evidence is not proof that someone has no right to the plugin.
    if (!input.grantsComplete || input.personalPlan === 'unknown') return 'unavailable';
    return 'plan-required';
}
