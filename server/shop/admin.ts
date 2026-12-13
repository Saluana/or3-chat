import { packageCosts } from './package-costs';
import { createError, type H3Event } from 'h3';
import { chargeRule, licenseAlternatives } from '~~/shared/shop/license';
import type { ShopOffer } from '~~/shared/shop/contracts';
import type { ShopOfferChange } from '../api/admin/shop/offers/index.post';
import { ImmutablePluginPackageStore } from '../admin/plugins/package-store';
import { personalPlanReader } from '../cloud/access';
import { readCatalogEntry } from '../utils/plugins/marketplace/service';
import { ShopStoreError } from './files';
import { membersWithAccess } from './kept-members';
import { lastingOwners } from './library';
import { readOffer, saveOfferWithinOperation, type ShopOfferDecision } from './offers';
import { installedRelease, reviewProblem, type InstalledRelease } from './release';

type Listing = Extract<ShopOfferChange, { action: 'preview' | 'list' }>;

function refuse(code: string, statusMessage: string, statusCode = 409): never {
    throw createError({ statusCode, statusMessage, data: { code } });
}

const problems = {
    'not-approved': 'Approve this plugin for the site before listing it.',
    'not-installed': 'Install the approved release before listing it.',
    'license-missing': 'This release has no readable LICENSE file, so it cannot be listed.',
};

async function reviewedRelease(input: Listing): Promise<InstalledRelease> {
    const release = await installedRelease(input.pluginId);
    if (typeof release === 'string') refuse(release, problems[release]);
    if (release.approved.releaseId !== input.releaseId ||
        release.approved.packageTreeSha256 !== input.packageTreeSha256 ||
        release.approved.authoritySha256 !== input.authoritySha256 ||
        release.license.expression !== input.licenseExpression ||
        release.license.textSha256 !== input.licenseTextSha256) {
        refuse('release_changed', 'The installed release changed. Review its permissions and license again.');
    }
    return release;
}

/** Limiting a plugin to a paid plan counts as charging for it. */
function licenseBasis(input: Listing, expression: string): ShopOffer['license']['basis'] {
    if (input.terms.kind === 'free') return 'free';
    if (!personalPlanReader()) refuse('plan_unavailable', 'This site has no paid plan to include the plugin in.', 400);
    const choice = input.selectedAlternative;
    const alternatives = licenseAlternatives(expression);
    if (chargeRule(expression) !== 'must-be-free' && alternatives && alternatives.length > 1 && (!choice || !alternatives.includes(choice))) {
        refuse('license_choice', 'Choose which license you are relying on.', 400);
    }
    const rule = chargeRule(expression, choice);
    if (rule === 'must-be-free') refuse('must_be_free', 'This license only allows the plugin to be offered for free.', 400);
    if (rule === 'allowed') return 'open-source';
    if (!input.licenseConfirmed) refuse('license_confirmation', 'Read the license and confirm that it lets you charge.', 400);
    return 'confirmed';
}

/** Cards must show outside costs, so a first listing waits until the marketplace can be read. */
async function externalCostNote(pluginId: string, current: ShopOffer | null): Promise<string | null> {
    try {
        const entry = (await readCatalogEntry(pluginId)) as { listing?: { externalCostNote?: unknown } } | null;
        const note = entry?.listing?.externalCostNote;
        return typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : null;
    } catch {
        if (current) return current.externalCostNote;
        refuse('marketplace_unreachable', 'The marketplace is unreachable, so outside costs could not be checked. Try again.', 503);
    }
}

export async function changeOffer(event: H3Event, input: ShopOfferChange, actor: string) {
    const { pluginId, expectedRevision } = input;
    const lock = <T>(work: () => Promise<T>) => new ImmutablePluginPackageStore().runPluginOperation(pluginId, work);
    try {
        if (input.action === 'unlist' || input.action === 'withdraw') {
            // Works even when the release or billing is unavailable.
            return await lock(async () => {
                const current = await readOffer(pluginId);
                if (!current) refuse('not_listed', 'This plugin has no listing.', 404);
                const change = input.action === 'unlist' ? { listed: false } : { approval: null, listed: false };
                const offer = await saveOfferWithinOperation(pluginId, expectedRevision, { ...decisionOf(current), ...change }, actor);
                return { offer, kept: 0 };
            });
        }

        if (input.action === 'show') {
            // Puts back exactly what was reviewed. Anything else needs a new review.
            return await lock(async () => {
                const current = await readOffer(pluginId);
                if (!current) refuse('not_listed', 'This plugin has no listing.', 404);
                const release = await installedRelease(pluginId);
                if (typeof release === 'string') refuse(release, problems[release]);
                if (reviewProblem(current, release)) refuse('release_changed', 'Review the permissions and license before showing this plugin.');
                if (current.terms.kind !== 'free' && !personalPlanReader()) refuse('plan_unavailable', 'This site has no paid plan to include the plugin in.', 400);
                const offer = await saveOfferWithinOperation(pluginId, expectedRevision, { ...decisionOf(current), listed: true }, actor);
                return { offer, kept: 0 };
            });
        }

        const previous = await readOffer(pluginId);
        if ((previous?.revision ?? 0) !== expectedRevision) {
            throw new ShopStoreError('offer-conflict', 'This listing changed in another tab. Reload and review it again.');
        }
        // Personal grants are already durable. Only the displayed count needs the library scan.
        const restricts = input.terms.kind !== 'free' && (!previous || previous.terms.kind === 'free');
        const [note, owners] = await Promise.all([
            reviewedRelease(input).then(release => release.approved.distribution === 'site-pro'
                ? packageCosts(release.selected.packagePath) : externalCostNote(pluginId, previous)),
            restricts ? lastingOwners(pluginId) : [],
        ]);
        return await lock(async () => {
            const current = await readOffer(pluginId);
            if ((current?.revision ?? 0) !== expectedRevision) {
                throw new ShopStoreError('offer-conflict', 'This listing changed in another tab. Reload and review it again.');
            }
            const release = await reviewedRelease(input);
            const basis = licenseBasis(input, release.license.expression);
            const keep = restricts ? await membersWithAccess(event, pluginId) : new Set<string>();
            // People who pressed Get already hold a lasting right. They are only counted here.
            const kept = new Set([...keep, ...owners]).size;
            if (input.action === 'preview') return { offer: null, kept };
            const offer = await saveOfferWithinOperation(pluginId, expectedRevision, {
                listed: input.listed,
                featured: input.featured,
                terms: input.terms,
                approval: { authoritySha256: release.approved.authoritySha256, grants: [...release.manifest.requestedGrants] },
                license: {
                    expression: release.license.expression,
                    textSha256: release.license.textSha256,
                    reviewedReleaseId: release.approved.releaseId,
                    basis,
                    ...(input.terms.kind !== 'free' && input.selectedAlternative ? { selectedAlternative: input.selectedAlternative } : {}),
                    reviewedBy: actor,
                    reviewedAt: Date.now(),
                },
                externalCostNote: note,
            }, actor, [...keep]);
            return { offer, kept };
        });
    } catch (error) {
        if (!(error instanceof ShopStoreError)) throw error;
        refuse(error.code, error.code === 'offer-conflict' ? error.message : 'The file for this listing is damaged. Repair or restore it first.');
    }
}

function decisionOf({ listed, featured, terms, approval, license, externalCostNote: note }: ShopOffer): ShopOfferDecision {
    return { listed, featured, terms, approval, license, externalCostNote: note };
}
