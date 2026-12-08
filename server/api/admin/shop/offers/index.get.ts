import { defineEventHandler, setResponseHeader, type H3Event } from 'h3';
import { chargeRule, licenseAlternatives } from '~~/shared/shop/license';
import { normalizePluginLibraryCategory, PLUGIN_LIBRARY_CATEGORY_LABELS } from '~~/shared/plugins/library-categories';
import { pluginGroups } from '~~/shared/shop/storefront';
import { requireAdminApiContext } from '../../../../admin/api';
import { SitePluginPolicyStore } from '../../../../admin/plugins/site-policy';
import { personalPlanReader } from '../../../../cloud/access';
import { taxonomyFor } from '../../../../shop/access';
import { adminListing, listListings } from '../../../../shop/listings';
import { listOffers } from '../../../../shop/offers';
import { installedRelease, reviewProblem, withRequirements } from '../../../../shop/release';
import { shopOpen } from '../../../../shop/service';

export type AdminShop = Awaited<ReturnType<typeof readAdminShop>>;
export type AdminShopPlugin = AdminShop['plugins'][number];
export type AdminShopListing = ReturnType<typeof adminListing>;

/** Every plugin approved for the site, with what it needs before it can be listed. */
async function readAdminShop(event: H3Event) {
    const [policies, { offers, damaged }, taxonomy, { listings, damagedListings }] = await Promise.all([
        new SitePluginPolicyStore().list(), listOffers(), taxonomyFor(event), listListings(),
    ]);
    const ids = new Set([...policies.filter((policy) => policy.catalogVisible).map((policy) => policy.pluginId), ...offers.map((offer) => offer.pluginId), ...damaged]);
    const displayOf = (pluginId: string) => policies.find((policy) => policy.pluginId === pluginId)?.approvedRelease.display;
    const plugins = await Promise.all([...ids].sort().map(async (pluginId) => {
        const offer = offers.find((entry) => entry.pluginId === pluginId) ?? null;
        const release = await installedRelease(pluginId);
        const display = displayOf(pluginId);
        const requires = typeof release === 'string' ? [] : (await withRequirements([pluginId])).slice(1);
        const developerCategory = normalizePluginLibraryCategory(display?.category) ?? 'other';
        return {
            pluginId,
            name: display?.name ?? pluginId,
            publisherName: display?.publisherName ?? '',
            summary: display?.summary ?? '',
            developerCategory: { id: developerCategory, name: PLUGIN_LIBRARY_CATEGORY_LABELS[developerCategory] },
            ...pluginGroups(taxonomy, pluginId, developerCategory),
            icon: { name: display?.iconName, url: display?.iconUrl, glyph: display?.iconGlyph },
            problem: damaged.includes(pluginId) ? 'damaged' as const : typeof release === 'string' ? release : null,
            /** Required plugins, and whether their own listing keeps some people out. */
            requires: requires.map(({ pluginId: id }) => ({
                pluginId: id,
                name: displayOf(id)?.name ?? id,
                locked: damaged.includes(id) ? 'damaged' as const
                    : offers.some((entry) => entry.pluginId === id && entry.terms.kind !== 'free') ? 'plan' as const : null,
            })),
            offer: offer && {
                revision: offer.revision, listed: offer.listed, featured: offer.featured, terms: offer.terms,
                listedAt: offer.listedAt ?? offer.updatedAt, externalCostNote: offer.externalCostNote,
                approved: offer.approval !== null, selectedAlternative: offer.license.selectedAlternative,
                review: typeof release === 'string' ? null : reviewProblem(offer, release),
            },
            release: typeof release === 'string' ? null : {
                version: release.approved.version,
                releaseId: release.approved.releaseId,
                packageTreeSha256: release.approved.packageTreeSha256,
                authoritySha256: release.approved.authoritySha256,
                permissions: release.manifest.requestedGrants,
                license: {
                    expression: release.license.expression,
                    textSha256: release.license.textSha256,
                    alternatives: licenseAlternatives(release.license.expression),
                    rule: chargeRule(release.license.expression),
                },
            },
        };
    }));
    return {
        shopOpen: shopOpen(event),
        planAvailable: personalPlanReader() !== null,
        plugins,
        listings: listings.map((listing) => adminListing(listing, taxonomy)).sort((a, b) => a.name.localeCompare(b.name)),
        damagedListings,
    };
}

export default defineEventHandler(async (event) => {
    await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    return readAdminShop(event);
});
