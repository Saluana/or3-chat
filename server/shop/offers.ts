import { chargeRule, licenseAlternatives } from '~~/shared/shop/license';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { fileSnapshot } from '../utils/file-snapshot';
import { ShopOfferSchema, ShopPluginIdSchema, type ShopGrant, type ShopOffer } from '~~/shared/shop/contracts';
import { mapShopFiles, readShopFile, shopPath, ShopStoreError, writeShopFile } from './files';

const KeptSchema = z
    .object({
        schemaVersion: z.literal(1),
        id: z.uuid(),
        pluginId: ShopPluginIdSchema,
        createdAt: z.number().int().nonnegative(),
        userIds: z.array(z.string().min(1)),
    })
    .strict();

const offerPath = (pluginId: string) => shopPath('offers', `${ShopPluginIdSchema.parse(pluginId)}.json`);
const keptPath = (id: string) => shopPath('kept', `${id}.json`);

/** Null when the plugin has never had an offer. Throws when its file is damaged. */
export async function readOffer(pluginId: string): Promise<ShopOffer | null> {
    const offer = await readShopFile(offerPath(pluginId), ShopOfferSchema, 'offer-invalid');
    if (offer && offer.pluginId !== pluginId) {
        throw new ShopStoreError('offer-invalid', `The offer for ${pluginId} names another plugin`);
    }
    return offer;
}

/** One damaged offer never hides the others. */
export async function listOffers(read: (id: string) => Promise<ShopOffer | null | 'invalid'> = readOffer): Promise<{ offers: ShopOffer[]; damaged: string[] }> {
    const names = await fs.readdir(shopPath('offers')).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const offers: ShopOffer[] = [];
    const damaged: string[] = [];
    const entries = await mapShopFiles(names.sort(), async (name) => {
        const pluginId = name.endsWith('.json') ? name.slice(0, -5) : '';
        if (!ShopPluginIdSchema.safeParse(pluginId).success) return null;
        try {
            const offer = await read(pluginId);
            return offer === 'invalid' ? pluginId : offer;
        } catch (error) {
            if (!(error instanceof ShopStoreError)) throw error;
            return pluginId;
        }
    });
    for (const entry of entries) {
        if (typeof entry === 'string') damaged.push(entry);
        else if (entry) offers.push(entry);
    }
    return { offers, damaged };
}

const keptIndex = fileSnapshot<string[]>(30_000);

/** Cache discovery only. Each request reads the actual offers and rights afresh. */
export function keptOfferIds(read: (id: string) => Promise<ShopOffer | null | 'invalid'>): Promise<string[]> {
    return keptIndex([shopPath('offers')], async () => (await listOffers(read)).offers
        .filter((offer) => offer.keptGrantSnapshots.length > 0).map((offer) => offer.pluginId));
}

export type ShopOfferDecision = Omit<
    ShopOffer,
    'schemaVersion' | 'pluginId' | 'revision' | 'keptGrantSnapshots' | 'listedAt' | 'updatedBy' | 'updatedAt'
>;

/**
 * Caller holds the plugin operation lock. The list of people keeping the plugin is
 * written first and only counts once this offer refers to it, so stopping between
 * the two writes leaves the old terms in force.
 */
export async function saveOfferWithinOperation(
    pluginId: string,
    expectedRevision: number,
    decision: ShopOfferDecision,
    actor: string,
    keepUserIds: readonly string[] = []
): Promise<ShopOffer> {
    if (decision.listed && decision.terms.kind === 'plan') {
        const { expression, selectedAlternative, basis } = decision.license;
        const rule = chargeRule(expression, selectedAlternative);
        const alternatives = licenseAlternatives(expression);
        if (rule === 'must-be-free' || basis === 'free' || (rule === 'needs-confirmation' && basis !== 'confirmed') ||
            (alternatives && alternatives.length > 1 && (!selectedAlternative || !alternatives.includes(selectedAlternative)))) {
            throw new ShopStoreError('offer-invalid', 'The reviewed license does not permit these Shop terms.');
        }
    }
    const current = await readOffer(pluginId);
    if ((current?.revision ?? 0) !== expectedRevision) {
        throw new ShopStoreError('offer-conflict', 'This listing changed in another tab. Reload and review it again.');
    }
    const now = Date.now();
    const kept = [...(current?.keptGrantSnapshots ?? [])];
    if (keepUserIds.length > 0) {
        const id = randomUUID();
        const userIds = [...new Set(keepUserIds)].sort();
        await writeShopFile(keptPath(id), KeptSchema.parse({ schemaVersion: 1, id, pluginId, createdAt: now, userIds }));
        kept.push(id);
    }
    const offer = ShopOfferSchema.parse({
        ...decision,
        schemaVersion: 1,
        pluginId,
        revision: expectedRevision + 1,
        keptGrantSnapshots: kept,
        listedAt: current?.listedAt ?? (current?.listed ? current.updatedAt : decision.listed ? now : null),
        updatedBy: actor,
        updatedAt: now,
    });
    await writeShopFile(offerPath(pluginId), offer);
    return offer;
}

// Lists never change once written, so each is read from disk once.
const keptLists = new Map<string, { pluginId: string; createdAt: number; users: ReadonlySet<string> }>();

async function readKept(pluginId: string, id: string) {
    const path = keptPath(id);
    let list = keptLists.get(path);
    if (!list) {
        const stored = await readShopFile(path, KeptSchema, 'kept-invalid');
        if (!stored) throw new ShopStoreError('kept-invalid', `${path} is missing. Restore it from a backup`);
        list = { pluginId: stored.pluginId, createdAt: stored.createdAt, users: new Set(stored.userIds) };
        keptLists.set(path, list);
    }
    if (list.pluginId !== pluginId) throw new ShopStoreError('kept-invalid', `${path} belongs to another plugin`);
    return list;
}

/** `complete` is false when a list could not be read, so absence is not proven. */
export async function keptGrants(
    offer: ShopOffer,
    userId: string
): Promise<{ grants: ShopGrant[]; complete: boolean }> {
    const grants: ShopGrant[] = [];
    let complete = true;
    for (const id of offer.keptGrantSnapshots) {
        try {
            const list = await readKept(offer.pluginId, id);
            if (list.users.has(userId)) {
                grants.push({ id, kind: 'free', reference: null, startsAt: list.createdAt, endsAt: null, revokedAt: null });
            }
        } catch (error) {
            if (!(error instanceof ShopStoreError)) throw error;
            complete = false;
        }
    }
    return { grants, complete };
}
