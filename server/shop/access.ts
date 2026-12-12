import type { H3Event } from 'h3';
import { evaluateShopAccess, isLiveGrant, type ShopAccess } from '~~/shared/shop/access';
import { ShopPluginIdSchema, type ShopGrant, type ShopLibrary, type ShopOffer } from '~~/shared/shop/contracts';
import type { ShopStorefront, ShopTaxonomy } from '~~/shared/shop/storefront';
import { personalPlanReader, type PersonalPlan } from '../cloud/access';
import { ShopStoreError } from './files';
import { readLibrary } from './library';
import { keptGrants, readOffer } from './offers';
import { defaultTaxonomy, readStorefront, readTaxonomy } from './storefront';

/** Each record is read once per request, like entitlements and the plugin inventory. */
function once<T>(event: H3Event, key: string, read: () => Promise<T>): Promise<T> {
    const context = event.context as Record<string, unknown>;
    return (context[`__or3_shop_${key}`] ??= read()) as Promise<T>;
}

/** A damaged file is a reportable state. Any other failure is a real error. */
async function orDamaged<T>(read: Promise<T>): Promise<T | 'invalid'> {
    try {
        return await read;
    } catch (error) {
        if (!(error instanceof ShopStoreError)) throw error;
        console.error('[shop]', error.code, error.message);
        return 'invalid';
    }
}

export const offerFor = (event: H3Event, pluginId: string): Promise<ShopOffer | null | 'invalid'> =>
    // Built-in and older plugins can use IDs that never have an offer.
    once(event, `offer_${pluginId}`, async () =>
        ShopPluginIdSchema.safeParse(pluginId).success ? orDamaged(readOffer(pluginId)) : null);

export const libraryFor = (event: H3Event, userId: string): Promise<ShopLibrary | null | 'invalid'> =>
    once(event, `library_${userId}`, () => orDamaged(readLibrary(userId)));

/** A damaged file never closes the Shop. Visitors get the standard layout and categories. */
export const taxonomyFor = (event: H3Event): Promise<ShopTaxonomy> =>
    once(event, 'taxonomy', async () => {
        const saved = await orDamaged(readTaxonomy());
        return saved === 'invalid' ? defaultTaxonomy() : saved.taxonomy;
    });
export async function publicStorefront(): Promise<ShopStorefront | null> {
    const saved = await orDamaged(readStorefront());
    return saved === 'invalid' ? null : saved?.storefront ?? null;
}

/** Call after a write in the same request. */
export function forgetShopRecords(event: H3Event): void {
    const context = event.context as Record<string, unknown>;
    for (const key of Object.keys(context)) if (key.startsWith('__or3_shop_')) delete context[key];
}

export const planFor = (event: H3Event, userId: string): Promise<PersonalPlan | 'unknown'> =>
    once(event, `plan_${userId}`, async () => {
        const read = personalPlanReader();
        if (!read) return 'unknown';
        try {
            return await read(userId);
        } catch (error) {
            console.error('[shop] plan status could not be read', error instanceof Error ? error.message : error);
            return 'unknown';
        }
    });

/** A person's own rights to one plugin: claims, purchases, and what they kept at a pricing change. */
export async function grantsFor(
    event: H3Event,
    offer: ShopOffer,
    userId: string
): Promise<{ grants: ShopGrant[]; complete: boolean }> {
    const [library, kept] = await Promise.all([libraryFor(event, userId), keptGrants(offer, userId)]);
    if (library === 'invalid') return { grants: kept.grants, complete: false };
    const own = library?.items.find((item) => item.pluginId === offer.pluginId)?.grants ?? [];
    return { grants: [...own, ...kept.grants], complete: kept.complete };
}

export interface ResolvedShopAccess {
    access: ShopAccess;
    /** Set only when the plan is the reason for access. */
    planEndsAt: number | null;
}

export async function resolveShopAccess(
    event: H3Event,
    pluginId: string,
    userId: string | null
): Promise<ResolvedShopAccess> {
    const offer = await offerFor(event, pluginId);
    const now = Date.now();
    if (!offer || offer === 'invalid' || offer.terms.kind === 'free' || !userId) {
        const terms = offer && offer !== 'invalid' ? offer.terms : offer;
        return {
            access: evaluateShopAccess({ terms, grants: [], grantsComplete: true, personalPlan: 'absent', now }),
            planEndsAt: null,
        };
    }
    const [{ grants, complete }, plan] = await Promise.all([grantsFor(event, offer, userId), planFor(event, userId)]);
    const access = evaluateShopAccess({
        terms: offer.terms,
        grants,
        grantsComplete: complete,
        personalPlan: plan === 'unknown' ? 'unknown' : plan.current ? 'current' : 'absent',
        now,
    });
    const owned = grants.some((grant) => isLiveGrant(grant, now));
    return { access, planEndsAt: access === 'allowed' && !owned && plan !== 'unknown' ? plan.endsAt : null };
}
