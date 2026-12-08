import { createError, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import type { SessionContext } from '~~/shared/hooks/hook-domain-types';
import { normalizePluginLibraryCategory } from '~~/shared/plugins/library-categories';
import { isLiveGrant } from '~~/shared/shop/access';
import type { ShopLibraryItem, ShopOffer } from '~~/shared/shop/contracts';
import { pluginGroups } from '~~/shared/shop/storefront';
import type { ShopAction, ShopItem, ShopPlugin, ShopSetupResult } from '~~/shared/shop/view';
import { PluginPackageRouteCatalog } from '../admin/plugins/package-route-catalog';
import { evaluateSelectedPackageRuntimeEligibility, shopRuntimeDecision } from '../admin/plugins/package-runtime-eligibility';
import { enableApprovedPlugin } from '../admin/plugins/enable-approved-plugin';
import { ImmutablePluginPackageStore } from '../admin/plugins/package-store';
import { rolloutCoordinatorFor } from '../admin/plugins/rollout-route-support';
import { getEnabledPlugins } from '../admin/plugins/workspace-plugin-store';
import { getWorkspaceSettingsStore } from '../admin/stores/registry';
import { can } from '../auth/can';
import { resolveEntitlements } from '../auth/entitlements/registry';
import { requireWorkspaceSession } from '../api/workspaces/_helpers';
import { forgetShopRecords, grantsFor, libraryFor, offerFor, resolveShopAccess, taxonomyFor } from './access';
import { ShopStoreError } from './files';
import { claimPlugin, readLibrary } from './library';
import { listListings, publicListing } from './listings';
import { listOffers, readOffer } from './offers';
import { installedRelease, reviewProblem, type InstalledRelease } from './release';

export interface ShopVisitor {
    session: SessionContext;
    userId: string;
    workspaceId: string;
    canManage: boolean;
}

export async function requireShopVisitor(event: H3Event): Promise<ShopVisitor> {
    const session = await requireWorkspaceSession(event);
    const userId = session.user?.id;
    const workspaceId = session.workspace?.id;
    if (!userId || !workspaceId) throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    // A hosted site starts a new person's trial here, so plan labels are right on the first visit.
    await resolveEntitlements(event, session);
    const canManage = can(session, 'plugins.manage', { kind: 'workspace', id: workspaceId }).allowed;
    return { session, userId, workspaceId, canManage };
}

export const shopOpen = (event: H3Event): boolean => useRuntimeConfig(event).public.features.shop.enabled;

export function requireShopOpen(event: H3Event): void {
    if (!shopOpen(event)) {
        throw createError({ statusCode: 404, statusMessage: 'The Shop is closed.', data: { code: 'shop_closed' } });
    }
}

const paused = (offer: ShopOffer, release: InstalledRelease) => reviewProblem(offer, release) !== null;

function refuse(code: string, statusMessage: string, statusCode = 409, data: object = {}): never {
    throw createError({ statusCode, statusMessage, data: { code, ...data } });
}

function workspaceRuntime(event: H3Event, { userId, workspaceId }: ShopVisitor, enabledPluginIds: string[]) {
    const key = `__or3_shop_workspace_runtime_${JSON.stringify([userId, workspaceId])}`;
    return (event.context[key] ??= new PluginPackageRouteCatalog().listSelected().then(
        (catalogs) => evaluateSelectedPackageRuntimeEligibility({
            event, workspaceId, enabledPluginIds,
            settingsStore: getWorkspaceSettingsStore(event),
            selectedPackages: catalogs.filter((catalog) => catalog.status === 'ready'),
            packageRuntimeDecision: shopRuntimeDecision(event, workspaceId),
        }),
    )) as ReturnType<typeof evaluateSelectedPackageRuntimeEligibility>;
}

/** Any plugin with an offer or a library entry, as this person sees it in this workspace. */
export async function shopPlugin(event: H3Event, visitor: ShopVisitor, pluginId: string, visibility?: 'listing' | 'details'): Promise<ShopPlugin> {
    const { userId, workspaceId, canManage } = visitor;
    const now = Date.now();
    const [offerState, library, releaseState, enabled, access, taxonomy] = await Promise.all([
        offerFor(event, pluginId),
        libraryFor(event, userId),
        installedRelease(pluginId),
        getEnabledPlugins(getWorkspaceSettingsStore(event), workspaceId),
        resolveShopAccess(event, pluginId, userId),
        taxonomyFor(event),
    ]);
    const offer = offerState === 'invalid' ? null : offerState;
    const release = typeof releaseState === 'string' ? null : releaseState;
    const item = library === 'invalid' ? undefined : library?.items.find((entry) => entry.pluginId === pluginId);
    const grants = offer ? (await grantsFor(event, offer, userId)).grants : item?.grants ?? [];
    const owned = grants.some((grant) => isLiveGrant(grant, now));
    const inLibrary = owned || item?.claim !== undefined;
    // A private details request may also open a plugin in the user's library.
    if ((visibility === 'listing' || (visibility === 'details' && !inLibrary))
        && (!shopOpen(event) || !offer?.listed || !release || paused(offer, release))) {
        throw createError({ statusCode: 404, statusMessage: 'This plugin is not in the Shop.' });
    }
    const enabledHere = enabled.includes(pluginId);
    const runtime = access.access === 'allowed' && enabledHere && release
        ? await workspaceRuntime(event, visitor, enabled).catch(() => null)
        : null;
    const current = runtime?.find(({ catalog }) => catalog.pluginId === pluginId && catalog.packageDigest === release?.approved.packageTreeSha256);
    let runtimeBlock: ShopPlugin['runtimeBlock'];
    if (current?.blockCode === 'package-policy-denied') runtimeBlock = 'workspace-policy';
    else if (current?.blockCode === 'package-dependency-blocked') runtimeBlock = 'dependency';
    else if (runtime && current?.status !== 'ready' && current?.blockCode !== 'package-grants-unreviewed') runtimeBlock = 'host';

    async function action(): Promise<ShopAction> {
        if (access.access === 'unavailable') return 'cannot-check';
        if (access.access === 'plan-required') return offer?.listed || inLibrary ? 'upgrade' : 'unavailable';
        if (enabledHere && release) {
            if (!runtime) return 'cannot-check';
            if (current?.status === 'ready') return 'open';
            if (current?.blockCode === 'package-grants-unreviewed') return 'needs-approval';
            return 'unavailable';
        }
        if (!inLibrary) {
            if (!shopOpen(event) || !offer?.listed || !release || paused(offer, release)) return 'unavailable';
            return offer.terms.kind === 'free' ? 'get-free' : 'add-to-library';
        }
        // A license review pauses new claims only. Owners need a current permission approval.
        if (!release || !offer || reviewProblem(offer, release) === 'permissions') return 'needs-approval';
        if (!canManage) return 'ask-owner';
        const setup = await rolloutCoordinatorFor(event).deps
            .checkSetup(workspaceId, pluginId, release.approved.packageTreeSha256)
            .catch(() => null);
        if (!setup) return 'cannot-check';
        if (setup === 'blocked') return 'unavailable';
        return setup === 'required' ? 'finish-setup' : 'turn-on';
    }

    const display = release?.approved.display;
    return {
        kind: 'plugin',
        pluginId,
        name: display?.name ?? pluginId,
        summary: display?.summary ?? '',
        publisherName: display?.publisherName ?? '',
        ...pluginGroups(taxonomy, pluginId, normalizePluginLibraryCategory(display?.category) ?? 'other'),
        icon: { name: display?.iconName, url: display?.iconUrl, glyph: display?.iconGlyph },
        terms: offer?.terms ?? null,
        offerRevision: offer?.revision ?? 0,
        listed: offer?.listed ?? false,
        featured: offer?.featured ?? false,
        listedAt: offer?.listedAt ?? offer?.updatedAt ?? 0,
        externalCostNote: offer?.externalCostNote ?? null,
        version: release?.approved.version ?? null,
        license: release?.license.expression ?? null,
        permissions: [...(release?.manifest.requestedGrants ?? [])],
        portableClient: release?.manifest.trust === 'isolated-client',
        worksOffline: release?.approved.worksOffline === true,
        inLibrary,
        owned,
        enabledHere,
        ...(runtimeBlock ? { runtimeBlock } : {}),
        planEndsAt: access.planEndsAt,
        action: await action(),
    };
}

/** Listed plugins people can add now. Ones waiting for an admin's review are left out. */
export async function listedPlugins(event: H3Event, visitor: ShopVisitor): Promise<ShopPlugin[]> {
    const { offers } = await listOffers();
    const ready = await Promise.all(offers.filter((offer) => offer.listed).map(async (offer) => {
        const release = await installedRelease(offer.pluginId);
        return typeof release === 'string' || paused(offer, release) ? null : offer.pluginId;
    }));
    return Promise.all(ready.filter((id) => id !== null).map((id) => shopPlugin(event, visitor, id)));
}

export async function listedItems(event: H3Event, visitor: ShopVisitor): Promise<ShopItem[]> {
    const [plugins, { listings }, taxonomy] = await Promise.all([listedPlugins(event, visitor), listListings(), taxonomyFor(event)]);
    return [...plugins, ...listings.filter(({ listed }) => listed).map((listing) => publicListing(listing, taxonomy))];
}

/** Claims and kept plugins, including unlisted ones, whether or not the Shop is open. */
export async function myPlugins(event: H3Event, visitor: ShopVisitor): Promise<{ items: ShopPlugin[]; complete: boolean }> {
    const library = await libraryFor(event, visitor.userId);
    const items: ShopLibraryItem[] = library === 'invalid' ? [] : library?.items ?? [];
    const ids = new Set(items.filter((item) => !item.hidden).map((item) => item.pluginId));
    const hidden = new Set(items.filter((item) => item.hidden).map((item) => item.pluginId));
    let complete = library !== 'invalid';
    for (const offer of (await listOffers()).offers) {
        if (!offer.keptGrantSnapshots.length || hidden.has(offer.pluginId)) continue;
        const { grants, complete: read } = await grantsFor(event, offer, visitor.userId);
        if (grants.length) ids.add(offer.pluginId);
        else if (!read) complete = false;
    }
    const plugins = await Promise.all([...ids].map((id) => shopPlugin(event, visitor, id)));
    return { items: plugins.sort((a, b) => a.name.localeCompare(b.name)), complete };
}

/** Turn on a plugin this person already has a right to. Works while unlisted or with the Shop closed. */
export async function setUpOwnedPlugin(event: H3Event, visitor: ShopVisitor, pluginId: string): Promise<ShopSetupResult> {
    const before = await shopPlugin(event, visitor, pluginId);
    if (!before.inLibrary) refuse('not_in_library', 'Add this plugin from the Shop first.', 403);
    const setup = visitor.canManage ? await enableApprovedPlugin(event, visitor.session, pluginId) : 'ask-owner';
    const refreshedVisitor = setup === 'ask-owner' ? { ...visitor, canManage: false } : visitor;
    return { plugin: await shopPlugin(event, refreshedVisitor, pluginId), setup };
}

/** Save the right first, then try the current workspace. A failed setup never undoes the claim. */
export async function getPlugin(
    event: H3Event,
    visitor: ShopVisitor,
    pluginId: string,
    request: { offerRevision: number; requestId: string; packageDigest?: string }
): Promise<ShopSetupResult> {
    try {
        // Offer edits take the same lock, so the terms cannot change while a claim is saved.
        await new ImmutablePluginPackageStore().runPluginOperation(pluginId, async () => {
            const saved = (await readLibrary(visitor.userId))?.items.find((item) => item.pluginId === pluginId);
            if (saved?.claim?.requestId === request.requestId
                || saved?.claimReceipts?.some(({ requestId }) => requestId === request.requestId)) return;
            requireShopOpen(event);
            const offer = await readOffer(pluginId);
            if (!offer?.listed) refuse('not_listed', 'This plugin is no longer in the Shop.', 404);
            if (offer.revision !== request.offerRevision) {
                refuse('terms_changed', 'The details changed. Review them and try again.');
            }
            const release = await installedRelease(pluginId);
            if (typeof release === 'string' || paused(offer, release)) {
                refuse('review_needed', 'An administrator is reviewing this plugin. Try again later.');
            }
            if (request.packageDigest && request.packageDigest !== release.approved.packageTreeSha256) {
                refuse('terms_changed', 'The details changed. Review them and try again.');
            }
            forgetShopRecords(event);
            const { access } = await resolveShopAccess(event, pluginId, visitor.userId);
            if (access === 'plan-required') refuse('plan_required', 'This plugin is included in the paid plan.', 402);
            if (access === 'unavailable') refuse('cannot_check', 'Access cannot be checked right now. Try again.', 503);
            await claimPlugin(visitor.userId, pluginId, { ...request, lasting: offer.terms.kind === 'free' });
        });
    } catch (error) {
        if (error instanceof ShopStoreError) refuse('cannot_check', 'Access cannot be checked right now. Try again.', 503);
        throw error;
    }
    forgetShopRecords(event);
    return setUpOwnedPlugin(event, visitor, pluginId);
}
