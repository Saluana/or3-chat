import { z } from 'zod';

/** Prompts and connectors an administrator writes. Plugins use offers, which also cover licenses and rights. */
export const SHOP_LISTING_KINDS = ['connector', 'prompt'] as const;
export type ShopListingKind = (typeof SHOP_LISTING_KINDS)[number];
export const SHOP_ITEM_KINDS = ['plugin', ...SHOP_LISTING_KINDS] as const;
export type ShopItemKind = (typeof SHOP_ITEM_KINDS)[number];
export const SHOP_KIND_LABELS: Record<ShopItemKind, { one: string; many: string }> = {
    plugin: { one: 'Plugin', many: 'Plugins' },
    connector: { one: 'Connector', many: 'Connectors' },
    prompt: { one: 'Prompt', many: 'Prompts' },
};

/**
 * A listing's id is also a valid Shop plugin id, so shelves, banner links, categories, tags and
 * `/shop/<id>` hold either. The server makes it from the first name plus a random ending, and no plugin
 * with an id of this form can be listed.
 */
export const ShopListingIdSchema = z.string().regex(/^(?:prompt|connector)\.[a-z0-9][a-z0-9-]{0,59}-[0-9a-f]{8}$/);

/** Icons an administrator can pick instead of uploading a logo. The first two are the defaults. */
export const SHOP_LISTING_ICONS = [
    'lucide:message-square-text', 'lucide:plug', 'lucide:pencil-line', 'lucide:book-open', 'lucide:search', 'lucide:code',
    'lucide:calendar', 'lucide:mail', 'lucide:chart-column', 'lucide:database', 'lucide:folder', 'lucide:file-text',
    'lucide:image', 'lucide:music', 'lucide:globe', 'lucide:languages', 'lucide:graduation-cap', 'lucide:lightbulb',
    'lucide:list-checks', 'lucide:briefcase', 'lucide:heart', 'lucide:users', 'lucide:sparkles',
] as const;
export const DEFAULT_LISTING_ICON: Record<ShopListingKind, (typeof SHOP_LISTING_ICONS)[number]> = {
    prompt: 'lucide:message-square-text',
    connector: 'lucide:plug',
};

/** The editor shrinks a chosen logo before it is sent, so saved listings stay small. */
export const SHOP_LISTING_IMAGE_MAX_BYTES = 128 * 1024;
export const SHOP_PROMPT_MAX_LENGTH = 12_000;
/** Each line becomes a paragraph in the person's copy, which must stay small enough to sync. */
export const SHOP_PROMPT_MAX_LINES = 1_000;

const text = (max: number) => z.string().trim().max(max);
const common = {
    name: text(80).min(1),
    summary: text(200).min(1),
    description: text(5_000),
    publisherName: text(80),
    externalCostNote: text(500).nullable(),
    icon: z.enum(SHOP_LISTING_ICONS),
};
export const ShopConnectorSettingsSchema = z
    .object({
        url: text(2048).min(1),
        /** `members`: each person signs in with their own account. */
        signIn: z.enum(['none', 'members']),
        clientId: text(512).min(1).optional(),
        issuer: text(2048).min(1).optional(),
    })
    .strict();
export type ShopConnectorSettings = z.infer<typeof ShopConnectorSettingsSchema>;

export const ShopListingContentSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('prompt'), ...common, text: z.string().max(SHOP_PROMPT_MAX_LENGTH).refine((value) => value.trim() && value.split('\n').length <= SHOP_PROMPT_MAX_LINES) }).strict(),
    z.object({ kind: z.literal('connector'), ...common, connector: ShopConnectorSettingsSchema }).strict(),
]);
export type ShopListingContent = z.infer<typeof ShopListingContentSchema>;

const groups = { categoryId: z.string().min(1).max(64), tagIds: z.array(z.string().min(1).max(64)).max(20) };
const Revision = z.number().int().nonnegative();
/** POST /api/admin/shop/listings */
export const ShopListingChangeSchema = z.discriminatedUnion('action', [
    z
        .object({
            action: z.literal('save'),
            /** Null creates one. `requestId` makes a repeated create return the first result. */
            id: ShopListingIdSchema.nullable(),
            requestId: z.uuid(),
            expectedRevision: Revision,
            listed: z.boolean(),
            content: ShopListingContentSchema,
            /** A data URL replaces the logo, null removes it, and leaving it out keeps it. */
            image: z.string().max(Math.ceil(SHOP_LISTING_IMAGE_MAX_BYTES / 3) * 4 + 32).nullable().optional(),
            ...groups,
            /** Where it was when the editor opened. The category page can move it without changing this listing. */
            expectedGroups: z.object(groups).strict().optional(),
        })
        .strict(),
    z.object({ action: z.literal('visibility'), id: ShopListingIdSchema, expectedRevision: Revision, listed: z.boolean() }).strict(),
    z.object({ action: z.literal('delete'), id: ShopListingIdSchema, expectedRevision: Revision }).strict(),
]);
export type ShopListingChange = z.infer<typeof ShopListingChangeSchema>;

/** POST /api/admin/shop/connector-check, before a connector is listed. */
export type ConnectorCheck =
    | { status: 'open'; actions: string[] }
    /** People can sign in. `needsClientId` services do not let apps register themselves. */
    | { status: 'sign-in'; needsClientId: boolean }
    /** The service wants a key, and has no sign-in OR3 can use. */
    | { status: 'key-only' }
    | { status: 'incompatible' | 'unreachable' | 'invalid-address' };
