import { defineEventHandler, getQuery, getRequestURL, setResponseHeader, type H3Event } from 'h3';
import { chargeRule, licenseAlternatives } from '~~/shared/shop/license';
import { normalizePluginLibraryCategory, PLUGIN_LIBRARY_CATEGORY_LABELS } from '~~/shared/plugins/library-categories';
import { pluginGroups } from '~~/shared/shop/storefront';
import { requireAdminApiContext } from '../../../../admin/api';
import { PluginPackagePointerStore } from '../../../../admin/plugins/package-pointer-store';
import { SitePluginPolicyStore } from '../../../../admin/plugins/site-policy';
import { personalPlanReader } from '../../../../cloud/access';
import { taxonomyFor } from '../../../../shop/access';
import { mapShopFiles } from '../../../../shop/files';
import { adminListing, listListings } from '../../../../shop/listings';
import { listOffers } from '../../../../shop/offers';
import { browseRelease, installedRelease, reviewProblem, withRequirements } from '../../../../shop/release';
import { listedItems, shopOpen } from '../../../../shop/service';

export type AdminShop = Awaited<ReturnType<typeof readAdminShop>>;
export type AdminShopPlugin = AdminShop['plugins'][number];
export type AdminShopListing = ReturnType<typeof adminListing>;

/** Every plugin approved for the site, with what it needs before it can be listed. */
async function readAdminShop(event: H3Event) {
    const { view } = getQuery(event);
    const listingsOnly = view === 'listings';
    const full = !listingsOnly && view !== 'categories' && view !== 'storefront';
    const [policies, { offers, damaged }, taxonomy, { listings, damagedListings }] = await Promise.all([
        listingsOnly ? [] : new SitePluginPolicyStore().list(),
        listingsOnly ? { offers: [], damaged: [] } : listOffers(),
        taxonomyFor(event), listListings(),
    ]);
    // A local site may have a public domain configured for other services.
    // Only the configured origin may be used for cross-origin navigation.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(getRequestURL(event).hostname);
    const domain = local ? undefined : process.env.OR3_PUBLIC_DOMAIN;
    const url = domain && URL.canParse('https://' + domain) ? new URL('https://' + domain) : null;
    const publicOrigin = url && url.host === domain && url.hostname !== 'localhost' ? url.origin : null;
    const catalog = new Set(full && shopOpen(event)
        ? (await listedItems(event)).filter(item => item.kind === 'plugin').map(item => item.pluginId) : []);
    const damagedIds = new Set<string>(damaged);
    const byId = new Map(policies.map(policy => [policy.pluginId, policy]));
    const offersById = new Map(offers.map(offer => [offer.pluginId, offer]));
    const pointers = new PluginPackagePointerStore();
    const ids = new Set([...policies.filter((policy) => policy.catalogVisible).map((policy) => policy.pluginId), ...offers.map((offer) => offer.pluginId), ...damaged]);
    const displayOf = (pluginId: string) => byId.get(pluginId)?.approvedRelease.display;
    const plugins = await mapShopFiles([...ids].sort(), async (pluginId) => {
        const offer = offersById.get(pluginId) ?? null;
        const policy = byId.get(pluginId);
        // Layout editors need only the saved review and current selection. The Plugins tab
        // and every offer mutation still verify the package, license and dependencies.
        const preview = view === 'storefront' && offer?.listed && policy?.catalogVisible;
        const pointer = preview ? await pointers.readPointer(pluginId).catch(() => null) : null;
        const changed = preview && offer.license.reviewedReleaseId !== policy.approvedRelease.releaseId;
        const release = full ? await installedRelease(pluginId) : changed ? await browseRelease(pluginId) : null;
        const display = displayOf(pluginId);
        const requires = !full || !release || typeof release === 'string' ? [] : (await withRequirements([pluginId])).slice(1);
        const developerCategory = normalizePluginLibraryCategory(display?.category) ?? 'other';
        return {
            pluginId,
            inCatalog: catalog.has(pluginId),
            approvedVersion: policy?.approvedRelease.version,
            name: display?.name ?? pluginId,
            publisherName: display?.publisherName ?? '',
            summary: display?.summary ?? '',
            developerCategory: { id: developerCategory, name: PLUGIN_LIBRARY_CATEGORY_LABELS[developerCategory] },
            ...pluginGroups(taxonomy, pluginId, developerCategory),
            icon: { name: display?.iconName, url: display?.iconUrl, glyph: display?.iconGlyph },
            problem: damagedIds.has(pluginId) ? 'damaged' as const : typeof release === 'string' ? release
                : view === 'storefront' && (!preview || pointer?.current?.packageDigest !== policy.approvedRelease.packageTreeSha256)
                    ? 'not-installed' as const : null,
            /** Required plugins, and whether their own listing keeps some people out. */
            requires: requires.map(({ pluginId: id }) => ({
                pluginId: id,
                name: displayOf(id)?.name ?? id,
                locked: damagedIds.has(id) ? 'damaged' as const
                    : offersById.get(id)?.terms.kind === 'plan' ? 'plan' as const : null,
            })),
            offer: offer && {
                revision: offer.revision, listed: offer.listed, featured: offer.featured, terms: offer.terms,
                listedAt: offer.listedAt ?? offer.updatedAt, externalCostNote: offer.externalCostNote,
                approved: offer.approval !== null,
                reviewedLicense: { expression: offer.license.expression, textSha256: offer.license.textSha256 },
                selectedAlternative: offer.license.selectedAlternative,
                review: release && typeof release !== 'string' ? reviewProblem(offer, release)
                    : preview && offer.approval?.authoritySha256 !== policy.approvedRelease.authoritySha256 ? 'permissions' as const : null,
            },
            release: !release || typeof release === 'string' ? null : {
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
    });
    return {
        publicOrigin,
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
