import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { onTestFinished } from 'vitest';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { evictWorkspaceDb, Or3DB, setActiveWorkspaceDb } from '../../client';

export async function openTestWorkspace(prefix = '') {
    const workspaceId = prefix ? `${prefix}-${crypto.randomUUID()}` : crypto.randomUUID();
    const db = setActiveWorkspaceDb(workspaceId);
    // Tests can switch workspaces or replace the handle before cleanup.
    onTestFinished(async () => {
        setActiveWorkspaceDb(null);
        evictWorkspaceDb(workspaceId);
        await Dexie.delete(db.name);
    });
    await db.open();
    return { db, workspaceId };
}

export function writableScope(db: Or3DB, workspaceId: string): WorkspaceOperationScope {
    return {
        db, workspaceId, generation: 0, subject: null,
        signal: new AbortController().signal, writable: true, assertCurrent() {},
    };
}

// Migration tests reopen the same database through different schemas.
// Keep every handle local and close it even if seeding or an assertion fails.
export function isolatedDatabase(prefix: string) {
    const name = `${prefix}-${crypto.randomUUID()}`;
    const handles: Dexie[] = [];
    onTestFinished(async () => {
        for (const db of handles) db.close();
        await Dexie.delete(name);
    });
    return {
        legacy() {
            const db = new Dexie(name);
            handles.push(db);
            return db;
        },
        async open() {
            const db = new Or3DB(name);
            handles.push(db);
            await db.open();
            return db;
        },
    };
}
