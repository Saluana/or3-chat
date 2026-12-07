import type { ShopTerms } from './contracts';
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

export interface ShopPlugin {
    pluginId: string;
    name: string;
    summary: string;
    publisherName: string;
    category: string;
    categoryName: string;
    tags: ShopGroup[];
    icon: { name?: string; url?: string; glyph?: string };
    /** Null when the listing no longer exists. */
    terms: ShopTerms | null;
    offerRevision: number;
    listed: boolean;
    featured: boolean;
    listedAt: number;
    externalCostNote: string | null;
    version: string | null;
    license: string | null;
    permissions: string[];
    portableClient: boolean;
    worksOffline: boolean;
    inLibrary: boolean;
    /** A right that does not depend on a plan. */
    owned: boolean;
    enabledHere: boolean;
    /** Why an enabled plugin cannot run for this workspace member. */
    runtimeBlock?: 'workspace-policy' | 'dependency' | 'host';
    planEndsAt: number | null;
    action: ShopAction;
}

export interface ShopCatalogPage {
    items: ShopPlugin[];
    featured: ShopPlugin[];
    categories: ShopGroup[];
    /** Null until an administrator saves a storefront, and while searching. */
    storefront: ShopFront<ShopPlugin> | null;
    total: number;
    page: number;
    pageSize: number;
}

export interface ShopPluginDetails {
    plugin: ShopPlugin;
    /** False when the marketplace could not be reached. */
    detailsAvailable: boolean;
    description: string;
    screenshots: { url: string; alt: string }[];
    sourceUrl?: string;
}

export interface ShopShelfPage {
    id: string;
    title: string;
    subtitle: string;
    items: ShopPlugin[];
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
