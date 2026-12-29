import Dexie, { type Table } from 'dexie';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import type { WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';

export interface WorkspaceHomeDraft {
    revision: number;
    layout: WorkspaceHomeLayout | null;
    images: Record<string, string>;
    base?: WorkspaceHomeLayout | null;
    version?: string;
}

type StoredDraft = Omit<WorkspaceHomeDraft, 'images'> & {
    images?: Record<string, string>; // v1 inline assets, split on next save
    assetIds?: string[];
};
let tables: {
    drafts: Table<StoredDraft, string>;
    assets: Table<string, [string, string]>;
} | undefined;

function store() {
    if (!tables) {
        const database = new Dexie('or3-workspace-home-drafts');
        database.version(1).stores({ drafts: '' });
        database.version(2).stores({ assets: '' });
        tables = { drafts: database.table('drafts'), assets: database.table('assets') };
    }
    return tables;
}

export function readWorkspaceHomeDraft(key: string) {
    const { drafts, assets } = store();
    return drafts.db.transaction('r', drafts, assets, async (): Promise<WorkspaceHomeDraft | undefined> => {
        const stored = await drafts.get(key);
        if (!stored) return;
        const { assetIds = [], images = {}, ...draft } = stored;
        const data = await assets.bulkGet(assetIds.map(id => [key, id]));
        assetIds.forEach((id, i) => { if (data[i]) images[id] = data[i]; });
        return { ...draft, images };
    });
}

function matches(current?: StoredDraft, expected?: WorkspaceHomeDraft) {
    if (!current || !expected) return current === expected;
    return current.version ? current.version === expected.version : !expected.version && current.revision === expected.revision &&
        JSON.stringify(current.layout) === JSON.stringify(expected.layout) && JSON.stringify(current.images) === JSON.stringify(expected.images);
}

/** Browser-local revisions are independent of the workspace publication revision. */
export function writeWorkspaceHomeDraft(key: string, draft: WorkspaceHomeDraft, expected?: WorkspaceHomeDraft) {
    const { drafts, assets } = store();
    return drafts.db.transaction('rw', drafts, assets, async () => {
        const current = await drafts.get(key);
        if (!matches(current, expected)) return false;
        draft.version = createRuntimeUuid();
        const { images, ...metadata } = draft;
        const assetIds = Object.keys(images);
        const previous = new Set(current?.assetIds);
        for (const id of assetIds) {
            // Asset IDs are immutable. Layout edits only need to persist references.
            if (!previous.delete(id) || !expected?.images[id]) await assets.put(images[id]!, [key, id]);
        }
        for (const id of previous) await assets.delete([key, id]);
        await drafts.put({ ...metadata, assetIds }, key);
        return true;
    });
}

export async function deleteWorkspaceHomeDraft(key: string, expected: WorkspaceHomeDraft | undefined) {
    if (!expected) return true;
    const { drafts, assets } = store();
    return drafts.db.transaction('rw', drafts, assets, async () => {
        const current = await drafts.get(key);
        if (!current) return true;
        if (!matches(current, expected)) return false;
        for (const id of current.assetIds ?? []) await assets.delete([key, id]);
        await drafts.delete(key);
        return true;
    });
}
