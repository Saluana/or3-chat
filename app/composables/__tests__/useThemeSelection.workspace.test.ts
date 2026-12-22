import { setKvByName, getKvByName } from '~/db/kv';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
    generation: 0,
    invalidate: () => {},
    activeDbName: 'or3-db-a',
    kvByDb: new Map([['or3-db-b', 'theme-b']]),
    resolvers: new Map(),
    setCalls: [] as Array<{
        key: string;
        value: string | null;
        dbName: string;
    }>,
}));

vi.mock('~/db/client', () => ({
    getWorkspaceGeneration: () => state.generation,
    subscribeActiveWorkspaceDb: (callback: () => void) => {
        state.invalidate = callback;
        return () => {};
    },
    getDb: () => ({ name: state.activeDbName }),
}));

vi.mock('~/db/kv', () => ({
    getKvByName: vi.fn(async (key: string, db?: { name: string }) => {
        const dbName = db?.name ?? state.activeDbName;
        if (dbName === 'or3-db-a' && !state.kvByDb.has('or3-db-a')) {
            // Delayed first load for A; resolves when the test releases it.
            await new Promise<any>((resolve) => {
                state.resolvers.set('load-a', resolve);
            });
        }
        const value = state.kvByDb.get(dbName);
        return value ? { value } : undefined;
    }),
    setKvByName: vi.fn(async (key: string, value: string | null, db?: { name: string }) => {
        state.setCalls.push({ key, value, dbName: db?.name ?? state.activeDbName });
        return { id: `kv:${key}` };
    }),
}));

import {
    __resetThemeSelectionForTests,
    useThemeSelection,
} from '../useThemeSelection';

describe('useThemeSelection workspace ownership', () => {
    beforeEach(() => {
        state.activeDbName = 'or3-db-a';
        state.kvByDb = new Map([['or3-db-b', 'theme-b']]);
        state.resolvers.clear();
        localStorage.clear();
        state.setCalls.length = 0;
        vi.clearAllMocks();
        __resetThemeSelectionForTests();
    });

    it('discards a stale load from A after B becomes active', async () => {
        const api = useThemeSelection();
        // Start A's load (pends on the deferred resolver).
        const loadA = api.ensureLoaded();
        await Promise.resolve();
        // Switch to B before A resolves; B loads immediately.
        state.activeDbName = 'or3-db-b';
        await api.ensureLoaded();
        expect(api.selectedTheme.value).toBe('theme-b');

        // A's delayed read finally completes with a conflicting value.
        state.kvByDb.set('or3-db-a', 'theme-a');
        state.resolvers.get('load-a')?.({ value: 'theme-a' });
        await loadA;
        await Promise.resolve();

        // B's selection must survive the stale completion.
        expect(api.selectedTheme.value).toBe('theme-b');
    });

    it('saves to the captured database instead of the newly active one', async () => {
        const api = useThemeSelection();
        // Admit the save while A is active; its load pends.
        state.activeDbName = 'or3-db-a';
        const save = api.setSelectedTheme('theme-a-new');
        await Promise.resolve();
        // Switch before the queued write executes.
        state.activeDbName = 'or3-db-b';
        state.resolvers.get('load-a')?.(undefined);
        await save;

        const themeWrites = state.setCalls.filter((c) => c.key === 'theme_selection');
        expect(themeWrites.length).toBeGreaterThan(0);
        for (const write of themeWrites) {
            expect(write.dbName).toBe('or3-db-a');
        }
        expect(
            themeWrites.some((w) => w.dbName === 'or3-db-b')
        ).toBe(false);
    });

    it('invalidates synchronously, including A → B → A with the original read pending', async () => {
        const api = useThemeSelection();
        const first = api.ensureLoaded();
        const release = state.resolvers.get('load-a');
        state.activeDbName = 'or3-db-b';
        state.generation++;
        state.invalidate();
        await api.ensureLoaded();
        expect(api.selectedTheme.value).toBe('theme-b');
        state.activeDbName = 'or3-db-a';
        state.generation++;
        state.invalidate();
        expect(api.selectedTheme.value).toBeNull();
        state.kvByDb.set('or3-db-a', 'fresh');
        await api.ensureLoaded();
        state.kvByDb.set('or3-db-a', 'stale');
        release();
        await first;
        expect(api.selectedTheme.value).toBe('fresh');
        expect(getKvByName).toHaveBeenCalledTimes(3);
    });

    it('retries after an abandoned read even without another load in between', async () => {
        const api = useThemeSelection();
        const pending = api.ensureLoaded();
        state.activeDbName = 'or3-db-b';
        state.resolvers.get('load-a')();
        await pending;
        state.activeDbName = 'or3-db-a';
        state.kvByDb.set('or3-db-a', 'retried');
        await api.ensureLoaded();
        expect(api.selectedTheme.value).toBe('retried');
    });

    it('retains the legacy key until a KV write succeeds, then migrates only once', async () => {
        state.activeDbName = 'empty';
        localStorage.setItem('activeTheme', 'retro');
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(setKvByName).mockRejectedValueOnce(new Error('storage failure'));
        const api = useThemeSelection();
        await api.ensureLoaded();
        expect(localStorage.getItem('activeTheme')).toBe('retro');
        await api.ensureLoaded();
        expect(api.selectedTheme.value).toBe('retro');
        expect(localStorage.getItem('activeTheme')).toBeNull();
        state.activeDbName = 'another';
        state.generation++;
        state.invalidate();
        await api.ensureLoaded();
        expect(api.selectedTheme.value).toBeNull();
        expect(setKvByName).toHaveBeenCalledTimes(2);
        error.mockRestore();
    });
});
