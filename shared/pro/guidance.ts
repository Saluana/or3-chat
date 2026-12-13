import type { ProReleasePage } from './releases';

/** Informational only. Only the release and acquisition lists authorize review. */
export interface ProGuidanceItem {
    releaseId: string;
    pluginId: string;
    version: string;
    publishedAt: string;
    firstPublishedAt: string | null;
    acquisitionId: string | null;
    state: 'included' | 'outside-window' | 'blocked';
    blockReason: 'safety' | 'verification' | null;
    access: { free: boolean; individual: boolean; plusIncluded: boolean } | null;
}

export interface ProGuidancePage extends Omit<ProReleasePage, 'releases'> {
    items: ProGuidanceItem[];
}
