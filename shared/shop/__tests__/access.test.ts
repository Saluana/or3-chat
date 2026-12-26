import { describe, expect, it } from 'vitest';
import { evaluateShopAccess, type ShopAccessInput } from '../access';
import type { ShopGrant } from '../contracts';

const now = 1_000_000;
const grant = (over: Partial<ShopGrant> = {}): ShopGrant => ({
    id: 'g', kind: 'free', reference: null, startsAt: now - 10, endsAt: null, revokedAt: null, ...over,
});
const base: ShopAccessInput = {
    terms: { kind: 'plan' }, grants: [], grantsComplete: true, personalPlan: 'absent', now,
};

// Cases A1–A9 in planning/or3-shop/failure-cases.md.
describe('evaluateShopAccess', () => {
    it.each<[string, Partial<ShopAccessInput>, string]>([
        ['A1 no offer follows existing rules', { terms: null, grantsComplete: false, personalPlan: 'unknown' }, 'allowed'],
        ['A2 a damaged offer refuses its plugin even for an owner', { terms: 'invalid', grants: [grant()], personalPlan: 'current' }, 'unavailable'],
        ['free terms need nothing else', { terms: { kind: 'free' }, grantsComplete: false, personalPlan: 'unknown' }, 'allowed'],
        ['A4 a current plan or trial', { personalPlan: 'current' }, 'allowed'],
        ['no plan and no grant', {}, 'plan-required'],
        ['a lasting grant', { grants: [grant()] }, 'allowed'],
        ['a grant within its end date', { grants: [grant({ endsAt: now + 1 })] }, 'allowed'],
        ['A6 a grant at its end date', { grants: [grant({ endsAt: now })] }, 'plan-required'],
        ['A6 a future grant', { grants: [grant({ startsAt: now + 1 })] }, 'plan-required'],
        ['A6 a revoked grant', { grants: [grant({ revokedAt: now - 1 })] }, 'plan-required'],
        ['a live grant beside a revoked one', { grants: [grant({ revokedAt: now - 1 }), grant()] }, 'allowed'],
        ['A7 an unreadable library is not proof of absence', { grantsComplete: false }, 'unavailable'],
        ['A8 a plan does not depend on the library', { grantsComplete: false, personalPlan: 'current' }, 'allowed'],
        ['A8 a known right does not depend on the rest', { grantsComplete: false, grants: [grant()] }, 'allowed'],
        ['A9 an unreadable plan is not proof of absence', { personalPlan: 'unknown' }, 'unavailable'],
        ['a lasting grant works while the plan is unreadable', { personalPlan: 'unknown', grants: [grant()] }, 'allowed'],
    ])('%s', (_name, over, expected) => {
        expect(evaluateShopAccess({ ...base, ...over })).toBe(expected);
    });
});
