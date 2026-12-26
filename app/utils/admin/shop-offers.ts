import type { AdminShop, AdminShopPlugin } from '~~/server/api/admin/shop/offers/index.get';
import type { ShopTerms } from '~~/shared/shop/contracts';
import type { ShelfPlugin } from '~~/shared/shop/storefront';
import type { ShopCardItem } from '~/components/shop/shop-ui';
import { parseErrorMessage } from './parse-error';

const STALE = 'This listing or its release changed since you opened it. Review the current version before saving.';
const MESSAGES: Record<string, string> = {
    'offer-conflict': STALE,
    release_changed: STALE,
    'not-approved': 'Approve this plugin for the site before listing it.',
    'not-installed': 'Install the approved release before listing it.',
    'license-missing': 'This release has no readable LICENSE file, so it cannot be listed.',
    plan_unavailable: 'This site has no plan to include the plugin in. Choose Free.',
    license_choice: 'Choose which license you are relying on.',
    must_be_free: 'This license only lets you offer the plugin for free.',
    license_confirmation: 'Read the license and confirm that it lets you charge.',
    marketplace_unreachable: 'The marketplace could not be reached to check for outside costs. Try again.',
    'offer-invalid': 'The saved listing is damaged. Restore it from a backup first.',
    not_listed: 'This plugin has no listing.',
};

export function shopOfferError(error: unknown): { message: string; stale: boolean } {
    const code = (error as { data?: { data?: { code?: string } } } | null)?.data?.data?.code ?? '';
    return {
        message: MESSAGES[code] ?? parseErrorMessage(error, 'Nothing was changed. Try again.'),
        stale: MESSAGES[code] === STALE,
    };
}

/** Refusals with a code, and refused input, carry copy written for administrators. */
export function shopAdminError(error: unknown, fallback: string): { code?: string; message: string } {
    const body = (error as { data?: { statusCode?: number; statusMessage?: string; data?: { code?: string } } } | null)?.data;
    const code = body?.data?.code;
    return { code, message: ((code || body?.statusCode === 400) && body.statusMessage) || parseErrorMessage(error, fallback) };
}

/** A listing as a new visitor would see it. `ready` is false while people cannot add it. */
export type PreviewPlugin = ShopCardItem & ShelfPlugin & { ready: boolean };
export function previewPlugins({ plugins, listings }: AdminShop): PreviewPlugin[] {
    return [...plugins.flatMap(({ offer, problem, ...plugin }) => offer ? [{
        kind: 'plugin' as const,
        pluginId: plugin.pluginId, name: plugin.name, publisherName: plugin.publisherName, icon: plugin.icon,
        category: plugin.category, tags: plugin.tags,
        summary: plugin.summary,
        terms: offer.terms,
        externalCostNote: offer.externalCostNote,
        listedAt: offer.listedAt,
        action: offer.terms.kind === 'free' ? 'get-free' as const : 'add-to-library' as const,
        inLibrary: false,
        ready: offer.listed && !problem && !offer.review,
    }] : []), ...listings.map((listing) => ({ ...listing, ready: listing.listed }))];
}

const names = (plugins: readonly { name: string }[]) => plugins.map(({ name }) => name).join(', ');

/** A plugin cannot run for someone who is locked out of a plugin it requires. */
export function dependencyWarnings(
    plugin: Pick<AdminShopPlugin, 'pluginId'> & { requires: readonly Pick<AdminShopPlugin['requires'][number], 'name' | 'locked'>[] },
    terms: ShopTerms['kind'] | undefined,
    plugins: readonly AdminShopPlugin[]
): string[] {
    const warnings: string[] = [];
    const damaged = plugin.requires.filter(({ locked }) => locked === 'damaged');
    const plan = plugin.requires.filter(({ locked }) => locked === 'plan');
    if (terms && damaged.length) warnings.push(`This plugin will not run, because it requires ${names(damaged)} and that listing is damaged.`);
    if (terms === 'free' && plan.length) warnings.push(`People without the plan cannot use this plugin, because it requires ${names(plan)}, which is included in the plan.`);
    if (terms === 'plan') {
        const dependents = plugins.filter((other) =>
            other.offer?.listed && other.offer.terms.kind === 'free' && other.requires.some(({ pluginId }) => pluginId === plugin.pluginId));
        if (dependents.length) warnings.push(`People without the plan will not be able to use ${names(dependents)}, because it requires this plugin.`);
    }
    return warnings;
}
