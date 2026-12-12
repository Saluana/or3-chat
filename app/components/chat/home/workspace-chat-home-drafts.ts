import Dexie, { type Table } from 'dexie';
import type { WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';

export interface WorkspaceHomeDraft {
    revision: number;
    layout: WorkspaceHomeLayout | null;
    images: Record<string, string>;
}

let drafts: Table<WorkspaceHomeDraft, string> | undefined;

function store() {
    if (!drafts) {
        const database = new Dexie('or3-workspace-home-drafts');
        database.version(1).stores({ drafts: '' });
        drafts = database.table('drafts');
    }
    return drafts;
}

export function readWorkspaceHomeDraft(key: string) {
    return store().get(key);
}

export function writeWorkspaceHomeDraft(key: string, draft: WorkspaceHomeDraft) {
    return store().put(draft, key);
}

/** Another tab can autosave under the same key while a publish is in flight. */
export async function deleteWorkspaceHomeDraft(key: string, expected: WorkspaceHomeDraft | undefined) {
    if (!expected) return;
    const table = store();
    await table.db.transaction('rw', table, async () => {
        const current = await table.get(key);
        if (current && JSON.stringify(current) === JSON.stringify(expected)) await table.delete(key);
    });
}
