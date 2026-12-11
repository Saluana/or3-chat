import type { ShopTerms } from './contracts';
import type { ShopConnectorSettings, ShopItemKind } from './listings';
import type { ShopFront, ShopGroup } from './storefront';

/** The one main action for a plugin, decided by the server so every screen agrees. */
export type ShopAction =
    | 'get-free'
    | 'add-to-library'
    | 'open'
    | 'turn-on'
    | 'finish-setup'
    | 'upgrade'
    | 'ask-owner'
    | 'needs-approval'
    | 'cannot-check'
    | 'unavailable';

/** What every Shop item has. `pluginId` also holds the id of a prompt or connector. */
interface ShopItemDisplay {
    pluginId: string;
    name: string;
    summary: string;
    publisherName: string;
    category: string;
    categoryName: string;
    tags: ShopGroup[];
    /** `image` is a logo served by this site. `url` is a marketplace image. */
    icon: { name?: string; url?: string; glyph?: string; image?: string };
    listed: boolean;
    listedAt: number;
    externalCostNote: string | null;
}

export interface ShopPlugin extends ShopItemDisplay {
    kind: 'plugin';
    /** Null when the listing no longer exists. */
    terms: ShopTerms | null;
    offerRevision: number;
    featured: boolean;
    version: string | null;
    license: string | null;
    permissions: string[];
    portableClient: boolean;
    worksOffline: boolean;
    inLibrary: boolean;
    /** A right that does not depend on a plan. */
    owned: boolean;
    enabledHere: boolean;
    canManage: boolean;
    /** Why an enabled plugin cannot run for this workspace member. */
    runtimeBlock?: 'workspace-policy' | 'dependency' | 'host';
    planEndsAt: number | null;
    action: ShopAction;
}

/** A prompt or connector. Whether the person has it already is known only in their browser. */
export type ShopListing = ShopItemDisplay & ({ kind: 'prompt' } | { kind: 'connector'; connector: ShopConnectorSettings });
export type ShopItem = ShopPlugin | ShopListing;

export interface ShopCatalogPage {
    items: ShopItem[];
    featured: ShopPlugin[];
    categories: ShopGroup[];
    /** First page of the default home view only. */
    categoryPreviews: (ShopGroup & { items: ShopItem[]; total: number })[];
    /** The kinds of item in the Shop, whatever the current filters. */
    kinds: ShopItemKind[];
    /** Null until an administrator saves a storefront, and while searching. */
    storefront: ShopFront<ShopItem> | null;
    total: number;
    page: number;
    pageSize: number;
}

export interface ShopPluginDetails<T extends ShopItem = ShopItem> {
    plugin: T;
    /** False when the marketplace could not be reached. */
    detailsAvailable: boolean;
    mediaPending?: boolean;
    description: string;
    screenshots: { url: string; alt: string }[];
    sourceUrl?: string;
    /** The full text of a prompt. */
    promptText?: string;
}

export interface ShopShelfPage {
    id: string;
    title: string;
    subtitle: string;
    items: ShopItem[];
    total: number;
    page: number;
    pageSize: number;
}

export interface ShopSetupResult {
    plugin: ShopPlugin;
    /** What happened in the current workspace. The right itself is already saved. */
    setup: 'enabled' | 'needs-setup' | 'needs-approval' | 'retry' | 'locked' | 'ask-owner';
}

/** Terms are null when the Shop is closed or does not manage the plugin. */
export interface TemplatePluginLabel {
    terms: 'free' | 'plan' | 'unavailable' | null;
    externalCostNote: string | null;
}
export interface TemplatePluginList {
    /** Fingerprint of everything shown, sent back when someone uses the template. */
    terms: string;
    items: (TemplatePluginLabel & { name: string; description: string; optional: boolean })[];
}
export interface RecommendedPlugin {
    plugin: ShopPlugin;
    description: string;
    optional: boolean;
}
