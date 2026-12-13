import { z } from 'zod';
import type { SiteProAccess } from '../pro/releases';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const proAcquire = z
    .object({
        releaseId: z.string().regex(/^rel_[A-Za-z0-9_.:-]{1,100}$/),
        siteId: z.string().regex(/^site_[a-f0-9]{32}$/),
        linkRevision: digest,
    })
    .strict();
export const proSelection = proAcquire.extend({
    kind: z.literal('site-pro'),
    acquisitionId: z.string().regex(/^pa_[a-f0-9]{32}$/),
});
export const proReviewQuery = proSelection.extend({
    version: z.string().min(1).max(64),
});
export const siteProAccess = proSelection.extend({
    envelopeDigest: digest,
    reviewProof: digest,
}) satisfies z.ZodType<SiteProAccess>;
