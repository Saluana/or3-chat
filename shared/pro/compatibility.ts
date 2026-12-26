import type { ProReleasePage } from './releases';

const numeric = '(?:0|[1-9][0-9]*)';
const pre = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const exact = new RegExp(
    `^${numeric}\\.${numeric}\\.${numeric}(?:-${pre}(?:\\.${pre})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`
);
export function exactVersion(value: string) {
    return value.length <= 64 && exact.test(value);
}

export interface InstalledProVersion {
    pluginId: string;
    releaseId: string;
    version: string;
    envelopeDigest: string | null;
}
export interface ProCompatibilityItem extends InstalledProVersion {
    envelopeDigest: string;
    safety: 'ok' | 'safety' | 'verification';
    outcome: 'passed' | 'failed' | 'untested';
    testedAt: string | null;
    configuration: string | null;
    evidenceSha256: string | null;
    requiredChanges: string[];
    permissionsAdded: string[];
    permissionsRemoved: string[];
    backup: string;
    rollback: string;
    details: string | null;
}
export interface ProCompatibilityPage extends Omit<ProReleasePage, 'releases'> {
    chatVersion: string;
    items: ProCompatibilityItem[];
    /** Local snapshot on the first page only. Never sent to Marketplace. */
    installed?: InstalledProVersion[];
}
