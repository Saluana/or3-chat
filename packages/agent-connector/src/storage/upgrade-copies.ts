import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const linkingCopy = 'journal.before-linked-devices.sqlite';
/** One per data folder, next to it. */
export const upgradeCopy = (dataDir: string) => dataDir + '.before-upgrade-';
/** Not finished yet, or never finished. */
export const unfinishedCopy = (dataDir: string) => dataDir + '.copying-';

/**
 * A copy from before an upgrade holds every chat, also ones deleted since, and the key to them.
 * It is only good for going back soon after, so it doesn't stay.
 */
export function removeUpgradeCopies(dataDir: string, olderThanMs?: number) {
    const parent = dirname(dataDir);
    const beside = [upgradeCopy(dataDir), unfinishedCopy(dataDir)].map((path) => basename(path));
    const copies = [
        ...readdirSync(parent).filter((name) => beside.some((start) => name.startsWith(start))).map((name) => join(parent, name)),
        ...readdirSync(dataDir).filter((name) => name.startsWith(linkingCopy)).map((name) => join(dataDir, name)),
    ];
    for (const copy of copies) {
        const stat = lstatSync(copy, { throwIfNoEntry: false });
        const old = stat && (olderThanMs === undefined || Date.now() - stat.mtimeMs >= olderThanMs);
        if (old && stat.uid === process.getuid?.()) rmSync(copy, { recursive: true, force: true });
    }
}
