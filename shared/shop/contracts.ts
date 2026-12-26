import { z } from 'zod';

const Sha256 = z.string().regex(/^sha256-[a-f0-9]{64}$/);
export const ShopPluginIdSchema = z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/)
    .refine((id) => !id.includes('..'));

/** Step 2 adds one-time prices. */
export const ShopTermsSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('free') }).strict(),
    z.object({ kind: z.literal('plan') }).strict(),
]);
export type ShopTerms = z.infer<typeof ShopTermsSchema>;

export const ShopOfferSchema = z
    .object({
        schemaVersion: z.literal(1),
        pluginId: ShopPluginIdSchema,
        revision: z.number().int().min(1),
        listed: z.boolean(),
        featured: z.boolean(),
        terms: ShopTermsSchema,
        /** Permissions approved for workspaces that add this plugin. Null after withdrawal. */
        approval: z
            .object({ authoritySha256: Sha256, grants: z.array(z.string().min(1).max(64)).max(64) })
            .strict()
            .nullable(),
        license: z
            .object({
                expression: z.string().max(128),
                textSha256: Sha256,
                reviewedReleaseId: z.string().min(1).max(128),
                basis: z.enum(['free', 'open-source', 'confirmed']),
                selectedAlternative: z.string().max(128).optional(),
                reviewedBy: z.string().min(1).max(256),
                reviewedAt: z.number().int().nonnegative(),
            })
            .strict(),
        /** Lists of people who kept the plugin when it stopped being free. Never removed. */
        keptGrantSnapshots: z.array(z.uuid()).max(1_000),
        /** Copied from the marketplace listing so cards can show it while that is unreachable. */
        externalCostNote: z.string().max(500).nullable(),
        /** When it first appeared in the Shop. */
        listedAt: z.number().int().nonnegative().nullable().default(null),
        updatedBy: z.string().min(1).max(256),
        updatedAt: z.number().int().nonnegative(),
    })
    .strict();
export type ShopOffer = z.infer<typeof ShopOfferSchema>;

export const ShopGrantSchema = z
    .object({
        id: z.string().min(1).max(128),
        kind: z.enum(['free', 'purchase']),
        /** Order item for purchases. */
        reference: z.string().max(256).nullable(),
        startsAt: z.number().int().nonnegative(),
        /** Null has no end. Subscriptions will set this. */
        endsAt: z.number().int().nonnegative().nullable(),
        revokedAt: z.number().int().nonnegative().nullable(),
    })
    .strict();
export type ShopGrant = z.infer<typeof ShopGrantSchema>;

const ShopClaimSchema = z.object({ offerRevision: z.number().int().min(1), requestId: z.uuid() }).strict();

export const ShopLibraryItemSchema = z
    .object({
        pluginId: ShopPluginIdSchema,
        addedAt: z.number().int().nonnegative(),
        hidden: z.boolean(),
        grants: z.array(ShopGrantSchema),
        /** The offer the person accepted, so a repeated request returns the same result. */
        claim: ShopClaimSchema.optional(),
        /** Other successful requests for this plugin, including simultaneous Get from two tabs. */
        claimReceipts: z.array(ShopClaimSchema).optional(),
    })
    .strict();
export type ShopLibraryItem = z.infer<typeof ShopLibraryItemSchema>;

export const ShopLibrarySchema = z
    .object({
        schemaVersion: z.literal(1),
        revision: z.number().int().min(1),
        userId: z.string().min(1),
        items: z.array(ShopLibraryItemSchema),
    })
    .strict();
export type ShopLibrary = z.infer<typeof ShopLibrarySchema>;
