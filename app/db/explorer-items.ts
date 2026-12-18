import Dexie, { cmp } from 'dexie';
import type { Or3DB } from './client';
import { computeExplorerItemKey } from './derived-indexes';
import type { ExplorerItemKey, FileMeta } from './schema';
import { explorerItemKey } from '~~/shared/explorer/records';
import { FILE_CATALOG_POST_TYPE } from '~~/shared/posts/workspace-item';

export interface ExplorerItemMetadata {
    id: string;
    kind: 'document' | 'file';
    title: string;
    updatedAt: number;
    clock: number;
    textCoverage: ExplorerItemKey[6];
    file?: FileMeta;
}

/** Read metadata without loading post bodies unless the covering index fails. */
export async function listExplorerItems(db: Or3DB, state: ExplorerItemKey[0], members?: ReadonlySet<string>): Promise<ExplorerItemMetadata[]> {
    if (members?.size === 0) return [];
    const keys: ExplorerItemKey[] = [];
    try {
        await db.posts.where('explorer_item_key').between(
            [state, Dexie.minKey], [state, Dexie.maxKey], true, true,
        ).eachKey(key => {
            const entry = key as ExplorerItemKey;
            if (!members || members.has(explorerItemKey({ kind: entry[1], item_id: entry[4] }))) keys.push(entry);
        });
    } catch {
        keys.length = 0;
        const collect = (postType: string) => db.posts.where('postType').equals(postType).each(row => {
            const entry = computeExplorerItemKey(row);
            if (entry && entry[0] === state
                && (!members || members.has(explorerItemKey({ kind: entry[1], item_id: entry[4] })))) keys.push(entry);
        });
        await Promise.all([collect('doc'), collect(FILE_CATALOG_POST_TYPE)]);
        keys.sort(cmp);
    }

    const hashes = [...new Set(keys.map(key => key[5]).filter(Boolean))];
    const fileMeta = new Map<string, FileMeta>();
    const batches = Array.from({ length: Math.ceil(hashes.length / 100) }, (_, index) =>
        db.file_meta.bulkGet(hashes.slice(index * 100, (index + 1) * 100)));
    for (const batch of await Promise.all(batches)) {
        for (const row of batch) {
            if (row && !row.deleted) fileMeta.set(row.hash, row);
        }
    }
    return keys.flatMap(([, kind, updatedAt, title, id, hash, textCoverage, clock]) => {
        const file = fileMeta.get(hash);
        if (kind === 'file' && !file) return [];
        return [{ kind, updatedAt, title, id, textCoverage, clock, file }];
    });
}
