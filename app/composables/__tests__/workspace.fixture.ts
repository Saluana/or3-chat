import Dexie from 'dexie';
import { afterEach, beforeEach, vi } from 'vitest';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { evictWorkspaceDb, getWorkspaceDb, setActiveWorkspaceDb } from '~/db/client';

// Each suite owns its database list. Track names before seeding, including
// workspaces that never become active or are left behind by a failed switch.
export function installWorkspaceFixture() {
    const databases = new Map<string, string>();
    beforeEach(() => setHookEngine(createTypedHookEngine(createHookEngine())));
    afterEach(async () => {
        try {
            vi.restoreAllMocks();
            setActiveWorkspaceDb(null);
            for (const [id, name] of databases) {
                evictWorkspaceDb(id);
                await Dexie.delete(name);
            }
        } finally {
            databases.clear();
            setHookEngine(null);
        }
    });

    return function createWorkspace(prefix: string, mode: 'active' | 'inactive' = 'inactive') {
        const id = `${prefix}-${crypto.randomUUID()}`;
        const db = mode === 'active' ? setActiveWorkspaceDb(id) : getWorkspaceDb(id);
        databases.set(id, db.name);
        return { id, db };
    };
}

export function createGate() {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    return {
        reached: entered.promise,
        wait() {
            entered.resolve();
            return gate.promise;
        },
        release: gate.resolve,
    };
}
