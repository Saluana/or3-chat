import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const linkingCopy = 'journal.before-linked-devices.sqlite';
/** One per data folder, next to it. */
export const upgradeCopy = (dataDir: string) => dataDir + '.before-upgrade-';
/** Not finished yet, or never finished. */
export const unfinishedCopy = (dataDir: string) => dataDir + '.copying-';

const generated = /^(?:\.before-upgrade-[0-9a-f]{12}-|\.copying-)[A-Za-z0-9]{6}$/;

/**
 * Only a folder with the exact name OR3 gives its own copies, see `prepareData`.
 * People keep theirs in the same place under similar names, like Finder's `<copy> 2`.
 */
export function isUpgradeCopy(dataDir: string, name: string) {
    const base = basename(dataDir);
    return name.startsWith(base) && generated.test(name.slice(base.length)) &&
        !!lstatSync(join(dirname(dataDir), name), { throwIfNoEntry: false })?.isDirectory();
}

/**
 * A copy from before an upgrade holds every chat, also ones deleted since, and the key to them.
 * It is only good for going back soon after, so it doesn't stay.
 */
export function removeUpgradeCopies(dataDir: string, olderThanMs?: number) {
    const parent = dirname(dataDir);
    const copies = [
        ...readdirSync(parent).filter((name) => isUpgradeCopy(dataDir, name)).map((name) => join(parent, name)),
        // This folder is OR3's own. Interrupted copies and SQLite's extra files go too.
        ...readdirSync(dataDir).filter((name) => name.startsWith(linkingCopy)).map((name) => join(dataDir, name)),
    ];
    for (const copy of copies) {
        const stat = lstatSync(copy, { throwIfNoEntry: false });
        const old = stat && (olderThanMs === undefined || Date.now() - stat.mtimeMs >= olderThanMs);
        if (old && stat.uid === process.getuid?.()) rmSync(copy, { recursive: true, force: true });
    }
}
