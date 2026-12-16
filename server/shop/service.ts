import { createError, type H3Event } from 'h3';
import { join } from 'node:path';
import { useRuntimeConfig } from '#imports';
import type { SessionContext } from '~~/shared/hooks/hook-domain-types';
import { normalizePluginLibraryCategory } from '~~/shared/plugins/library-categories';
import { isLiveGrant } from '~~/shared/shop/access';
import type { ShopLibraryItem, ShopOffer } from '~~/shared/shop/contracts';
import { pluginGroups } from '~~/shared/shop/storefront';
import type { ShopAction, ShopCardItem, ShopListing, ShopPlugin, ShopSetupResult } from '~~/shared/shop/view';
import { EXTENSIONS_BASE_DIR } from '../admin/extensions/paths';
import { PluginPackageRouteCatalog } from '../admin/plugins/package-route-catalog';
import { evaluateSelectedPackageRuntimeEligibility, shopRuntimeDecision } from '../admin/plugins/package-runtime-eligibility';
import { enableApprovedPlugin } from '../admin/plugins/enable-approved-plugin';
import { ImmutablePluginPackageStore } from '../admin/plugins/package-store';
import { rolloutCoordinatorFor } from '../admin/plugins/rollout-route-support';
import { getEnabledPlugins } from '../admin/plugins/workspace-plugin-store';
import { getWorkspaceAccessStore, getWorkspaceSettingsStore } from '../admin/stores/registry';
import { can } from '../auth/can';
import { resolveEntitlements } from '../auth/entitlements/registry';
import { requireWorkspaceSession } from '../api/workspaces/_helpers';
import { fileSnapshot } from '../utils/file-snapshot';
import { forgetShopRecords, grantsFor, libraryFor, offerFor, resolveShopAccess, taxonomyFor } from './access';
import { mapShopFiles, shopPath, ShopStoreError } from './files';
import { claimPlugin, readLibrary } from './library';
import { listingCard, listListingCards } from './listings';
import { keptOfferIds, listOffers, readOffer } from './offers';
import { SitePluginPolicyStore } from '../admin/plugins/site-policy';
import { browseRelease, installedRelease, reviewProblem } from './release';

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

const paused = (offer: ShopOffer, release: Parameters<typeof reviewProblem>[1]) => reviewProblem(offer, release) !== null;

function refuse(code: string, statusMessage: string, statusCode = 409, data: object = {}): never {
    throw createError({ statusCode, statusMessage, data: { code, ...data } });
}

function workspaceRuntime(event: H3Event, { userId, workspaceId }: ShopVisitor, enabledPluginIds: string[], browse: boolean) {
    const key = `__or3_shop_workspace_runtime_${JSON.stringify([userId, workspaceId, browse])}`;
    if (event.context[key]) return event.context[key] as ReturnType<typeof evaluateSelectedPackageRuntimeEligibility>;
    const catalog = new PluginPackageRouteCatalog();
    const selected = browse ? mapShopFiles(enabledPluginIds, async (id) => {
        const release = await browseRelease(id);
        return typeof release === 'string' ? catalog.readSelected(id) : release.selected;
    }) : catalog.listSelected(enabledPluginIds);
    return (event.context[key] = selected.then(
        (catalogs) => evaluateSelectedPackageRuntimeEligibility({
            event, workspaceId, enabledPluginIds,
            settingsStore: getWorkspaceSettingsStore(event),
            selectedPackages: catalogs.filter((catalog) => catalog.status === 'ready'),
            packageRuntimeDecision: shopRuntimeDecision(event, workspaceId),
        }),
    )) as ReturnType<typeof evaluateSelectedPackageRuntimeEligibility>;
}

async function checkSetup(event: H3Event, workspaceId: string, pluginId: string, packageDigest: string) {
    const key = `__or3_shop_setup_workspace_${workspaceId}`;
    const access = getWorkspaceAccessStore(event);
    const workspace = await ((event.context[key] ??= access.getWorkspace({ workspaceId })) as ReturnType<typeof access.getWorkspace>);
    if (!workspace?.ownerUserId) return 'blocked';
    // Give the coordinator the workspace already resolved for this request.
    return rolloutCoordinatorFor(event, workspace).deps.checkSetup(workspaceId, pluginId, packageDigest);
}

/** Any plugin with an offer or a library entry, as this person sees it in this workspace. */
export async function shopPlugin(event: H3Event, visitor: ShopVisitor, pluginId: string, visibility?: 'listing' | 'details' | 'library'): Promise<ShopPlugin> {
    return (await shopPluginView(event, visitor, pluginId, visibility)).plugin;
}

/** Keep the media decision tied to the same approved release as the member view. */
export async function shopPluginView(event: H3Event, visitor: ShopVisitor, pluginId: string, visibility?: 'listing' | 'details' | 'library') {
    const { userId, workspaceId, canManage } = visitor;
    const now = Date.now();
    const [offerState, library, releaseState, enabled, access, taxonomy] = await Promise.all([
        offerFor(event, pluginId),
        libraryFor(event, userId),
        visibility ? browseRelease(pluginId) : installedRelease(pluginId),
        (event.context[`__or3_shop_enabled_${workspaceId}`] ??=
            getEnabledPlugins(getWorkspaceSettingsStore(event), workspaceId)) as Promise<string[]>,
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
        ? await workspaceRuntime(event, visitor, enabled, Boolean(visibility)).catch(() => null)
        : null;
    const current = runtime?.find(({ catalog }) => catalog.pluginId === pluginId && catalog.packageDigest === release?.approved.packageTreeSha256);
    let runtimeBlock: ShopPlugin['runtimeBlock'];
    if (current?.blockCode === 'package-policy-denied') runtimeBlock = 'workspace-policy';
    else if (current?.blockCode === 'package-dependency-blocked') runtimeBlock = 'dependency';
    else if (runtime && current?.status !== 'ready' && current?.blockCode !== 'package-grants-unreviewed') runtimeBlock = 'host';

    // Keep the display identity while a newer approved package is waiting for installation.
    // The policy alone never authorizes a claim, enable or launch.
    const pending = inLibrary && offer?.listed && releaseState === 'not-installed'
        ? await new SitePluginPolicyStore().read(pluginId).catch(() => null) : null;
    const pendingDisplay = pending?.catalogVisible ? pending.approvedRelease.display : null;

    async function action(): Promise<ShopAction> {
        if (access.access === 'unavailable') return 'cannot-check';
        if (access.access === 'plan-required') return offer?.listed || inLibrary ? 'upgrade' : 'unavailable';
        if (pendingDisplay) return 'update-pending';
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
        const setup = await checkSetup(event, workspaceId, pluginId, release.approved.packageTreeSha256)
            .catch(() => null);
        if (!setup) return 'cannot-check';
        if (setup === 'blocked') return 'unavailable';
        return setup === 'required' ? 'finish-setup' : 'turn-on';
    }

    const display = release?.approved.display ?? pendingDisplay;
    const plugin: ShopPlugin = {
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
        canManage,
        ...(runtimeBlock ? { runtimeBlock } : {}),
        planEndsAt: access.planEndsAt,
        action: await action(),
    };
    return { plugin, publicMedia: !!release && release.approved.distribution !== 'site-pro' };
}

export type ShopCatalogItem = ShopListing | Pick<ShopPlugin,
    'kind' | 'pluginId' | 'name' | 'summary' | 'publisherName' | 'category' | 'tags' | 'listedAt' | 'featured'>;

const catalogSnapshot = fileSnapshot<readonly ShopCatalogItem[]>(30_000);

/** Site-wide listing metadata only. Never cache member rights, actions, or workspace state here. */
export function listedItems(event: H3Event): Promise<readonly ShopCatalogItem[]> {
    return catalogSnapshot([
        shopPath('offers'), shopPath('listings'), shopPath('categories.json'),
        join(EXTENSIONS_BASE_DIR, '.plugin-admin'), join(EXTENSIONS_BASE_DIR, '.active'),
    ], async () => {
        const taxonomy = await taxonomyFor(event);
        const [{ offers }, { listings }] = await Promise.all([listOffers(), listListingCards(taxonomy)]);
        const items: ShopCatalogItem[] = listings.filter(({ listed }) => listed);
        const listedOffers = offers.filter(({ listed }) => listed);
        const plugins = await mapShopFiles(listedOffers, async (offer): Promise<ShopCatalogItem | null> => {
            const release = await browseRelease(offer.pluginId);
            if (typeof release === 'string' || paused(offer, release)) return null;
            const { pluginId } = offer;
            const { name, summary, publisherName, category } = release.approved.display;
            return {
                kind: 'plugin', pluginId, name, summary, publisherName,
                ...pluginGroups(taxonomy, pluginId, normalizePluginLibraryCategory(category) ?? 'other'),
                listedAt: offer.listedAt ?? offer.updatedAt, featured: offer.featured,
            };
        });
        for (const plugin of plugins) if (plugin) items.push(plugin);
        return items.sort((a, b) => a.name.localeCompare(b.name));
    });
}

/** Callers supply the unique cards visible on this page. */
export async function catalogCards(event: H3Event, visitor: ShopVisitor, items: readonly ShopCatalogItem[]): Promise<ShopCardItem[]> {
    const cards = await mapShopFiles(items, async (item): Promise<ShopCardItem | null> => {
        try {
            // Directory snapshots see atomic saves. Check individual visible records for in-place damage too.
            const plugin = item.kind === 'plugin' ? await shopPlugin(event, visitor, item.pluginId, 'listing')
                : await listingCard(item.pluginId, await taxonomyFor(event));
            if (!plugin?.listed) return null;
            const { pluginId, name, summary, publisherName, category, icon, externalCostNote, kind } = plugin;
            const display = { pluginId, name, summary, publisherName, category, icon, externalCostNote };
            if (kind === 'prompt') return { ...display, kind };
            if (kind === 'connector') return { ...display, kind, connector: { url: plugin.connector.url } };
            const { action, terms, inLibrary, portableClient, canManage } = plugin;
            return { ...display, kind, action, terms, inLibrary, portableClient, canManage };
        } catch (error) {
            if (error instanceof ShopStoreError && error.code === 'listing-invalid') return null;
            // An administrator can unlist an item during the request.
            if (typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 404) return null;
            throw error;
        }
    });
    return cards.filter(card => card !== null);
}

/** Claims and kept plugins, including unlisted ones, whether or not the Shop is open. */
export async function myPlugins(event: H3Event, visitor: ShopVisitor): Promise<{ items: ShopPlugin[]; hiddenItems: ShopPlugin[]; complete: boolean }> {
    const library = await libraryFor(event, visitor.userId);
    const items: ShopLibraryItem[] = library === 'invalid' ? [] : library?.items ?? [];
    const ids = new Set(items.filter((item) => !item.hidden).map((item) => item.pluginId));
    const hidden = new Set(items.filter((item) => item.hidden).map((item) => item.pluginId));
    let complete = library !== 'invalid';
    await mapShopFiles(await keptOfferIds(id => offerFor(event, id)), async (id) => {
        if (hidden.has(id) || ids.has(id)) return;
        const offer = await offerFor(event, id);
        if (!offer || offer === 'invalid') {
            complete = false;
            return;
        }
        const { grants, complete: read } = await grantsFor(event, offer, visitor.userId);
        if (grants.length) ids.add(offer.pluginId);
        else if (!read) complete = false;
    });
    const plugins = await mapShopFiles([...ids, ...hidden], (id) => shopPlugin(event, visitor, id, 'library'));
    plugins.sort((a, b) => a.name.localeCompare(b.name));
    return {
        items: plugins.filter(plugin => !hidden.has(plugin.pluginId)),
        hiddenItems: plugins.filter(plugin => hidden.has(plugin.pluginId) && plugin.inLibrary),
        complete,
    };
}

/** Turn on a plugin this person already has a right to. Works while unlisted or with the Shop closed. */
export async function setUpOwnedPlugin(event: H3Event, visitor: ShopVisitor, pluginId: string): Promise<ShopSetupResult> {
    const before = await shopPlugin(event, visitor, pluginId);
    if (!before.inLibrary) refuse('not_in_library', 'Add this plugin from the Shop first.', 403);
    const setup = visitor.canManage ? await enableApprovedPlugin(event, visitor.session, pluginId) : 'ask-owner';
    const refreshedVisitor = setup === 'ask-owner' ? { ...visitor, canManage: false } : visitor;
    return { plugin: await shopPlugin(event, refreshedVisitor, pluginId), setup };
}

/** Return only after the personal claim is durable, before any rollout work. */
export async function savePluginClaim(
    event: H3Event,
    visitor: ShopVisitor,
    pluginId: string,
    request: { offerRevision: number; requestId: string; packageDigest?: string }
): Promise<{ canManage: boolean }> {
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
            if (access === 'plan-required') refuse('plan_required', 'This plugin requires Cloud access.', 402);
            if (access === 'unavailable') refuse('cannot_check', 'Access cannot be checked right now. Try again.', 503);
            await claimPlugin(visitor.userId, pluginId, { ...request, lasting: offer.terms.kind === 'free' });
        });
    } catch (error) {
        if (error instanceof ShopStoreError) refuse('cannot_check', 'Access cannot be checked right now. Try again.', 503);
        throw error;
    }
    forgetShopRecords(event);
    return { canManage: visitor.canManage };
}

/** Templates and callers requesting a combined result still wait for setup. */
export async function getPlugin(
    event: H3Event, visitor: ShopVisitor, pluginId: string, request: Parameters<typeof savePluginClaim>[3],
): Promise<ShopSetupResult> {
    await savePluginClaim(event, visitor, pluginId, request);
    return setUpOwnedPlugin(event, visitor, pluginId);
}
