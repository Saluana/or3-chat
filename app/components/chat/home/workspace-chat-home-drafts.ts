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

export function deleteWorkspaceHomeDraft(key: string) {
    return store().delete(key);
}
