import type { ProLink, ProPurchase } from './connection';

export interface ProRelease {
    releaseId: string;
    pluginId: string;
    version: string;
    publishedAt: string;
    acquisitionId: string | null;
    reason: 'publication' | 'critical-fix';
    available: boolean;
}
export interface ProPageQuery {
    limit?: number;
    cursor?: string;
}
interface Page {
    status: ProLink & { purchase: ProPurchase };
    nextCursor: string | null;
    linkRevision: string;
}
export interface ProReleasePage extends Page {
    releases: ProRelease[];
}
export interface ProAcquisitionPage extends Page {
    acquisitions: (ProRelease & { acquisitionId: string; acquiredAt: string })[];
}
/** POST /api/admin/pro/acquire. Only releaseId goes upstream. */
export interface ProAcquireRequest {
    releaseId: string;
    siteId: string;
    linkRevision: string;
}
export interface ProAcquireResponse extends ProAcquireRequest {
    acquisitionId: string;
}
/** GET /api/admin/shop/marketplace/:pluginId query. Saved versions need no POST. */
export interface ProReviewQuery extends ProAcquireResponse {
    version: string;
    kind: 'site-pro';
}
/** Echo review.access on site-catalog, grants and acquisition POSTs. */
export interface SiteProAccess extends ProAcquireResponse {
    kind: 'site-pro';
    envelopeDigest: string;
    reviewProof: string;
}
