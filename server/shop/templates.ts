import { createHash } from 'node:crypto';
import type { H3Event } from 'h3';
import { z } from 'zod';
import type { SessionContext } from '~~/shared/hooks/hook-domain-types';
import type { RecommendedPlugin, TemplatePluginLabel } from '~~/shared/shop/view';
import { enableApprovedPlugin, type EnableResult } from '../admin/plugins/enable-approved-plugin';
import { initializeSetting } from '../admin/stores/initialize-setting';
import { getWorkspaceSettingsStore } from '../admin/stores/registry';
import { offerFor } from './access';
import { installedRelease, reviewProblem } from './release';
import { getPlugin, setUpOwnedPlugin, shopOpen, shopPlugin, type ShopVisitor } from './service';

type TemplateOfferReview = { offerRevision: number; packageDigest: string };
type TemplateOffer = { label: TemplatePluginLabel; review?: TemplateOfferReview };

async function templateOffer(event: H3Event, pluginId: string, open: boolean, eligible: boolean): Promise<TemplateOffer> {
    const offer = open ? await offerFor(event, pluginId) : null;
    if (!offer) return { label: { terms: open && !eligible ? 'unavailable' : null, externalCostNote: null } };
    if (offer === 'invalid' || !offer.listed) return { label: { terms: 'unavailable', externalCostNote: null } };
    const release = await installedRelease(pluginId);
    if (!eligible || typeof release === 'string' || reviewProblem(offer, release)) {
        return { label: { terms: 'unavailable', externalCostNote: offer.externalCostNote } };
    }
    return {
        label: { terms: offer.terms.kind, externalCostNote: offer.externalCostNote },
        review: { offerRevision: offer.revision, packageDigest: release.approved.packageTreeSha256 },
    };
}

/** The same label is used in the template editor. */
export async function templatePluginLabel(event: H3Event, pluginId: string): Promise<TemplatePluginLabel> {
    return (await templateOffer(event, pluginId, shopOpen(event), true)).label;
}

/**
 * Fingerprint the same labels and releases we return to the visitor. Setup keeps
 * the matched offer revisions even when an earlier claim invalidates the request cache.
 */
export async function templateTerms(event: H3Event, pluginIds: readonly string[], eligibleIds: ReadonlySet<string>) {
    const open = shopOpen(event);
    const entries = await Promise.all([...pluginIds].sort().map(async (id) =>
        [id, await templateOffer(event, id, open, eligibleIds.has(id))] as const));
    const terms = createHash('sha256').update(JSON.stringify([open, entries])).digest('hex').slice(0, 32);
    return { terms, offers: new Map(entries) };
}

/** Turn on one Required plugin, adding it to the person's library when the terms are still the ones they saw. */
export async function setUpTemplatePlugin(
    event: H3Event,
    session: SessionContext,
    pluginId: string,
    request: { review?: TemplateOfferReview; requestId: string }
): Promise<EnableResult | 'needs-decision'> {
    const offer = await offerFor(event, pluginId);
    // With the Shop closed nothing is claimed. Access and approval rules still apply.
    if (!offer || offer === 'invalid' || !shopOpen(event)) return enableApprovedPlugin(event, session, pluginId);
    const visitor: ShopVisitor = { session, userId: session.user!.id, workspaceId: session.workspace!.id, canManage: true };
    const { inLibrary, action } = await shopPlugin(event, visitor, pluginId);
    if (action === 'open') return 'enabled';
    const adds = action === 'get-free' || action === 'add-to-library';
    if (!inLibrary && !adds) return 'locked';
    const { review, requestId } = request;
    const result = inLibrary
        ? await setUpOwnedPlugin(event, visitor, pluginId)
        : review ? await getPlugin(event, visitor, pluginId, { ...review, requestId }) : null;
    if (!result) return 'needs-decision';
    const { setup } = result;
    return setup === 'ask-owner' ? 'retry' : setup;
}

const KEY = 'template.recommended-plugins';
const SavedSchema = z.array(z.object({
    pluginId: z.string(), name: z.string(), description: z.string(), optional: z.boolean(), dismissed: z.boolean(),
}));
type Saved = z.infer<typeof SavedSchema>;

async function readSaved(event: H3Event, workspaceId: string): Promise<{ raw: string | null; items: Saved }> {
    const raw = await getWorkspaceSettingsStore(event).get(workspaceId, KEY);
    if (!raw) return { raw, items: [] };
    return { raw, items: SavedSchema.parse(JSON.parse(raw)) };
}

/** Saved before setup starts, so an interrupted setup still has its list. */
export async function saveRecommended(event: H3Event, workspaceId: string, items: Omit<Saved[number], 'dismissed'>[]): Promise<void> {
    if (!items.length) return;
    await initializeSetting(getWorkspaceSettingsStore(event), workspaceId, KEY, JSON.stringify(items.map((item) => ({ ...item, dismissed: false }))));
}

/** Status is worked out on every read, so it cannot go stale. */
export async function recommendedPlugins(event: H3Event, visitor: ShopVisitor): Promise<RecommendedPlugin[]> {
    const { items } = await readSaved(event, visitor.workspaceId);
    return Promise.all(items.filter((item) => !item.dismissed).map(async ({ pluginId, name, description, optional }) => {
        const plugin = await shopPlugin(event, visitor, pluginId);
        return { plugin: plugin.version ? plugin : { ...plugin, name }, description: description || plugin.summary, optional };
    }));
}

export async function dismissRecommended(event: H3Event, workspaceId: string, pluginId: string): Promise<void> {
    const { raw, items } = await readSaved(event, workspaceId);
    if (!items.some((item) => item.pluginId === pluginId && !item.dismissed)) return;
    const next = JSON.stringify(items.map((item) => (item.pluginId === pluginId ? { ...item, dismissed: true } : item)));
    const settings = getWorkspaceSettingsStore(event);
    if (!settings.compareAndSet) return settings.set(workspaceId, KEY, next);
    // Another tab dismissed something at the same moment.
    if (!(await settings.compareAndSet(workspaceId, KEY, raw, next))) return dismissRecommended(event, workspaceId, pluginId);
}
