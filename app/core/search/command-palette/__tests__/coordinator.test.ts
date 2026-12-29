import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    __resetPaletteRegistryForTests,
    registerPaletteCommand,
    registerPaletteSource,
} from '../registry';
import { CORE_PALETTE_CATEGORIES, type PaletteResource } from '../types';
import { createDashboardPaletteSource } from '../sources/dashboard-source';
import {
    registerDashboardPlugin,
    unregisterDashboardPlugin,
} from '~/composables/dashboard/useDashboardPlugins';

vi.mock('~/db/client', () => {
    let generation = 1;
    const listeners = new Set<
        (event: {
            oldWorkspaceId: string | null;
            newWorkspaceId: string | null;
            generation: number;
        }) => void
    >();
    return {
        getActiveWorkspaceId: () => 'ws-a',
        getDb: () => ({}),
        getWorkspaceGeneration: () => generation,
        subscribeActiveWorkspaceDb: (
            listener: (event: {
                oldWorkspaceId: string | null;
                newWorkspaceId: string | null;
                generation: number;
            }) => void
        ) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
});

vi.mock('~/core/search/orama', () => ({
    createDb: vi.fn(async () => ({ id: 'db' })),
    insertDocumentsBatched: vi.fn(async () => undefined),
    removeDoc: vi.fn(async () => undefined),
    searchWithIndex: vi.fn(async (_db, term: string) => {
        if (term.includes('secret-a')) {
            return {
                hits: [
                    {
                        score: 10,
                        document: {
                            id: '1',
                            resourceKey: 'chat:1',
                            recordId: '1',
                            title: 'Thread',
                            subtitle: '',
                            keywords: '',
                            body: 'secret-a phrase',
                            updatedAt: 5,
                            chunkIndex: 0,
                        },
                    },
                ],
            };
        }
        return { hits: [] };
    }),
}));

function makeResource(
    overrides: Partial<PaletteResource> & { key: string; recordId: string }
): PaletteResource {
    return {
        sourceId: 'chat',
        categoryId: 'chat',
        title: 'Thread',
        content: '',
        updatedAt: 1,
        primaryAction: {
            id: 'open',
            label: 'Open',
            target: {
                kind: 'chat',
                threadId: overrides.recordId,
                destination: 'active',
            },
        },
        ...overrides,
    };
}

describe('createPaletteCoordinator', () => {
    beforeEach(() => {
        __resetPaletteRegistryForTests();
        unregisterDashboardPlugin('palette-live-dashboard');
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('applies the Minimal Chat command list to empty searches', async () => {
        const { MINIMAL_CHAT_PROFILE } = await import('~/core/workspace-profiles/builtins');
        const { resolveWorkspaceProfile } = await import('~/core/workspace-profiles/resolver');
        const { resolvedWorkspaceProfile, DEFAULT_WORKSPACE_PROFILE_INVENTORY } =
            await import('~/core/workspace-profiles/projection');
        const { createCommandPaletteSource } = await import('../sources/command-source');
        const { createPaletteCoordinator } = await import('../coordinator');
        const previous = resolvedWorkspaceProfile.value;
        for (const [order, id] of ['new-document', 'open-dashboard', 'new-chat'].entries()) {
            registerPaletteCommand({ id, label: id, order }, () => ({ ok: true }));
        }
        registerPaletteSource(createCommandPaletteSource());
        const coordinator = createPaletteCoordinator();
        try {
            resolvedWorkspaceProfile.value = resolveWorkspaceProfile(
                MINIMAL_CHAT_PROFILE, DEFAULT_WORKSPACE_PROFILE_INVENTORY,
                { maxDesktopPanes: 3, mobilePolicy: 'single-pane' }
            );
            await coordinator.ensureWarm();
            expect(coordinator.getSnapshot().results.map(row => row.recordId))
                .toEqual(['new-chat', 'open-dashboard']);
        } finally {
            coordinator.dispose();
            resolvedWorkspaceProfile.value = previous;
        }
    });

    it('keeps Settings and Dashboard discovery separate within their shared source', async () => {
        const settings = registerDashboardPlugin({ id: 'palette-filter-settings', label: 'Test settings',
            icon: 'i-lucide-settings', capabilities: ['canAccessSettings'] });
        const dashboard = registerDashboardPlugin({ id: 'palette-filter-dashboard', label: 'Test dashboard',
            icon: 'i-lucide-layout-dashboard' });
        registerPaletteSource(createDashboardPaletteSource());
        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator({ debounceMs: 0 });
        try {
            await coordinator.ensureWarm();
            for (const [query, key] of [['setting:', 'dashboard:palette-filter-settings'], ['dashboard:', 'dashboard:palette-filter-dashboard']]) {
                coordinator.setQuery(query!);
                await vi.advanceTimersByTimeAsync(0);
                expect(coordinator.getSnapshot().results.map(result => result.key)).toEqual([key]);
            }
            const { searchWithIndex } = await import('~/core/search/orama');
            vi.mocked(searchWithIndex).mockRejectedValueOnce(new Error('Index unavailable'));
            for (const [query, key] of [['setting: test', 'dashboard:palette-filter-settings'], ['dashboard: test', 'dashboard:palette-filter-dashboard']]) {
                coordinator.setQuery(query!);
                await vi.advanceTimersByTimeAsync(0);
                expect(coordinator.getSnapshot().results.map(result => result.key)).toEqual([key]);
            }
            coordinator.setQuery('');
            await vi.advanceTimersByTimeAsync(0);
            expect(coordinator.getSnapshot().results).toHaveLength(2);
        } finally { coordinator.dispose(); settings.dispose(); dashboard.dispose(); }
    });

    it('does not let a cold category query overwrite a later search after warming', async () => {
        let release!: (rows: PaletteResource[]) => void;
        registerPaletteSource({
            id: 'chat', label: 'Chats', order: 20,
            category: CORE_PALETTE_CATEGORIES.find(category => category.id === 'chat')!,
            load: () => new Promise<PaletteResource[]>(resolve => { release = resolve; }),
        });
        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator({ debounceMs: 10 });
        try {
            coordinator.setQuery('chat:');
            await vi.advanceTimersByTimeAsync(10);
            coordinator.setQuery('no matches');
            release([makeResource({ key: 'chat:1', recordId: '1' })]);
            await vi.advanceTimersByTimeAsync(0);
            expect(coordinator.getSnapshot()).toMatchObject({
                query: 'no matches', loading: false, results: [],
            });
        } finally { coordinator.dispose(); }
    });

    it('fans out, caps results, and supports empty-query discovery', async () => {
        const chatCategory = CORE_PALETTE_CATEGORIES.find((c) => c.id === 'chat')!;
        registerPaletteCommand(
            { id: 'new-chat', label: 'New chat', order: 1 },
            () => ({ ok: true })
        );
        registerPaletteSource({
            id: 'chat',
            label: 'Chats',
            category: chatCategory,
            order: 20,
            load: async () => [
                makeResource({
                    key: 'chat:1',
                    recordId: '1',
                    content: 'secret-a phrase',
                    updatedAt: 10,
                }),
                makeResource({
                    key: 'chat:2',
                    recordId: '2',
                    content: 'other',
                    updatedAt: 9,
                }),
            ],
        });

        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator({ debounceMs: 120 });
        await coordinator.ensureWarm();

        const empty = coordinator.getSnapshot();
        expect(empty.results[0]?.categoryId).toBe('command');
        expect(
            empty.results.some((r) => r.categoryId === 'chat')
        ).toBe(true);

        coordinator.setQuery('secret-a');
        await vi.advanceTimersByTimeAsync(120);
        // allow microtasks
        await Promise.resolve();
        const searched = coordinator.getSnapshot();
        expect(searched.results.some((r) => r.key === 'chat:1')).toBe(true);

        coordinator.setQuery('chat:');
        await vi.advanceTimersByTimeAsync(120);
        await Promise.resolve();
        const filtered = coordinator.getSnapshot();
        expect(filtered.parsedKind).toBe('category');
        expect(filtered.categoryId).toBe('chat');

        coordinator.dispose();
    });

    it('applies a conversation delta without reloading or dropping unrelated records', async () => {
        vi.useRealTimers();
        const resource = (id: string, title: string) => makeResource({ key: `chat:${id}`, recordId: id, title });
        const load = vi.fn(async () => [resource('a', 'Old A'), resource('b', 'Keep B'), resource('c', 'Remove C')]);
        const loadRecords = vi.fn(async () => ({ resources: [resource('a', 'Updated A')], removedKeys: ['chat:c'] }));
        registerPaletteSource({ id: 'chat', label: 'Chats', order: 20,
            category: CORE_PALETTE_CATEGORIES.find(category => category.id === 'chat')!, load, loadRecords });
        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator({ debounceMs: 0 });
        try {
            await coordinator.ensureWarm();
            await coordinator.refreshSources(['chat'], new Map([['chat', ['a', 'c']]]));
            expect(load).toHaveBeenCalledTimes(1);
            expect(loadRecords).toHaveBeenCalledWith(expect.anything(), ['a', 'c']);
            expect(coordinator.getSnapshot().results.map(result => result.title).sort()).toEqual(['Keep B', 'Updated A']);
        } finally { coordinator.dispose(); }
    });

    it('recovers a missed edit when the next delta affects a different chat', async () => {
        const first = makeResource({ key: 'chat:a', recordId: 'a', title: 'Original' });
        const second = makeResource({ key: 'chat:b', recordId: 'b' });
        let rows = [first, second];
        registerPaletteSource({
            id: 'chat', label: 'Chats', order: 20,
            category: CORE_PALETTE_CATEGORIES.find(category => category.id === 'chat')!,
            load: async () => rows,
            loadRecords: async (_context, ids) => {
                if (ids.includes('a')) throw new Error('Read interrupted');
                return { resources: rows.filter(row => ids.includes(row.recordId)), removedKeys: [] };
            },
        });
        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator();
        try {
            await coordinator.ensureWarm();
            rows = [{ ...first, title: 'Edited' }, second];
            await coordinator.refreshSources(['chat'], new Map([['chat', ['a']]]));
            expect(coordinator.getSnapshot().statuses[0]?.state).toBe('error');
            rows = [rows[0]!, { ...second, title: 'Another edit' }];
            await coordinator.refreshSources(['chat'], new Map([['chat', ['b']]]));
            expect(coordinator.getSnapshot().results.map(row => row.title).sort())
                .toEqual(['Another edit', 'Edited']);
        } finally { coordinator.dispose(); }
    });

    it('reconciles existing source data and removes unregistered sources', async () => {
        vi.useRealTimers();
        const chatCategory = CORE_PALETTE_CATEGORIES.find((c) => c.id === 'chat')!;
        let current = [
            makeResource({
                key: 'chat:a',
                recordId: 'a',
                title: 'Before edit',
                updatedAt: 1,
            }),
        ];
        const handle = registerPaletteSource({
            id: 'chat',
            label: 'Chats',
            category: chatCategory,
            order: 20,
            load: async () => current,
        });

        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator({ debounceMs: 0 });
        await coordinator.ensureWarm();
        expect(coordinator.getSnapshot().results[0]?.title).toBe('Before edit');

        current = [
            makeResource({
                key: 'chat:b',
                recordId: 'b',
                title: 'After edit',
                updatedAt: 2,
            }),
        ];
        await coordinator.ensureWarm();
        expect(coordinator.getSnapshot().results.map((item) => item.key)).toEqual([
            'chat:b',
        ]);

        handle.dispose();
        await coordinator.ensureWarm();
        expect(coordinator.getSnapshot().results).toEqual([]);
        coordinator.dispose();
    });

    it('refreshes an already-warm dashboard source when its registry changes', async () => {
        vi.useRealTimers();
        registerPaletteSource(createDashboardPaletteSource());
        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator({ debounceMs: 0 });
        await coordinator.ensureWarm();
        expect(
            coordinator
                .getSnapshot()
                .results.some((item) => item.key === 'dashboard:palette-live-dashboard')
        ).toBe(false);

        const handle = registerDashboardPlugin({
            id: 'palette-live-dashboard',
            icon: 'i-lucide-test-tube',
            image: '/plugin-icon.webp',
            label: 'Live dashboard',
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(
            coordinator
                .getSnapshot()
                .results.find((item) => item.key === 'dashboard:palette-live-dashboard')
        ).toMatchObject({ image: '/plugin-icon.webp', icon: 'i-lucide-test-tube' });

        handle.dispose();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(
            coordinator
                .getSnapshot()
                .results.some((item) => item.key === 'dashboard:palette-live-dashboard')
        ).toBe(false);
        coordinator.dispose();
    });

    it('cancels a one-off search without waiting for or canceling the shared build', async () => {
        let release!: (rows: PaletteResource[]) => void;
        const load = vi.fn(() => new Promise<PaletteResource[]>(resolve => { release = resolve; }));
        registerPaletteSource({
            id: 'chat', label: 'Chats', order: 20, load,
            category: CORE_PALETTE_CATEGORIES.find(category => category.id === 'chat')!,
        });
        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator();
        const controller = new AbortController();
        try {
            const options = { term: '', sourceIds: ['chat'], limit: 1 };
            const canceled = coordinator.searchOnce({ ...options, signal: controller.signal })
                .catch((error: Error) => error.name);
            const other = coordinator.searchOnce(options);
            controller.abort();
            await vi.advanceTimersByTimeAsync(0);
            const outcome = await Promise.race([canceled, Promise.resolve('pending')]);

            release([makeResource({ key: 'chat:1', recordId: '1' })]);
            expect((await other).results[0]?.key).toBe('chat:1');
            expect(load).toHaveBeenCalledTimes(1);
            expect(outcome).toBe('AbortError');
        } finally { coordinator.dispose(); }
    });

    it('retries only the requested source', async () => {
        vi.useRealTimers();
        const chatCategory = CORE_PALETTE_CATEGORIES.find(
            (category) => category.id === 'chat'
        )!;
        const projectCategory = CORE_PALETTE_CATEGORIES.find(
            (category) => category.id === 'project'
        )!;
        let chatLoads = 0;
        let projectLoads = 0;
        registerPaletteSource({
            id: 'chat',
            label: 'Chats',
            category: chatCategory,
            order: 20,
            load: async () => {
                chatLoads += 1;
                return [];
            },
        });
        registerPaletteSource({
            id: 'project',
            label: 'Projects',
            category: projectCategory,
            order: 30,
            load: async () => {
                projectLoads += 1;
                return [];
            },
        });
        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator({ debounceMs: 0 });
        await coordinator.ensureWarm();
        expect([chatLoads, projectLoads]).toEqual([1, 1]);

        await coordinator.retrySource('chat');
        expect([chatLoads, projectLoads]).toEqual([2, 1]);
        coordinator.dispose();
    });

    it('caps each source before filling empty-query suggestions', async () => {
        const limits = await import('../types');
        const cap = vi.spyOn(limits, 'PALETTE_MAX_PER_SOURCE', 'get').mockReturnValue(1);
        const { createPaletteCoordinator } = await import('../coordinator');
        registerPaletteCommand({ id: 'first', label: 'First', order: 1 }, () => ({ ok: true }));
        registerPaletteCommand({ id: 'second', label: 'Second', order: 2 }, () => ({ ok: true }));
        registerPaletteSource({
            id: 'chat', label: 'Chats', order: 20,
            category: CORE_PALETTE_CATEGORIES.find(category => category.id === 'chat')!,
            load: async () => [
                makeResource({ key: 'chat:a', recordId: 'a', updatedAt: 1 }),
                makeResource({ key: 'chat:b', recordId: 'b', updatedAt: 2 }),
            ],
        });
        const coordinator = createPaletteCoordinator();
        try {
            await coordinator.ensureWarm();
            expect(coordinator.getSnapshot().results.map(item => item.key))
                .toEqual(['command:first', 'chat:b']);
        } finally { coordinator.dispose(); cap.mockRestore(); }
    });

    it('removes a source before loading or displaying a newly denied replacement', async () => {
        vi.useRealTimers();
        const chatCategory = CORE_PALETTE_CATEGORIES.find(
            (category) => category.id === 'chat'
        )!;
        registerPaletteSource({
            id: 'plugin-search',
            label: 'Plugin search',
            category: chatCategory,
            order: 25,
            pluginId: 'plugin-search-owner',
            load: async () => [
                makeResource({
                    key: 'plugin-search:secret',
                    sourceId: 'plugin-search',
                    recordId: 'secret',
                    title: 'Visible before revoke',
                }),
            ],
        });
        const { createPaletteCoordinator } = await import('../coordinator');
        const coordinator = createPaletteCoordinator({ debounceMs: 0 });
        await coordinator.ensureWarm();
        expect(
            coordinator
                .getSnapshot()
                .results.some((item) => item.key === 'plugin-search:secret')
        ).toBe(true);

        const deniedLoad = vi.fn(async () => []);
        registerPaletteSource({
            id: 'plugin-search',
            label: 'Plugin search',
            category: chatCategory,
            order: 25,
            pluginId: 'plugin-search-owner',
            access: { requiredEntitlements: ['revoked-palette-access'] },
            load: deniedLoad,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(deniedLoad).not.toHaveBeenCalled();
        expect(
            coordinator
                .getSnapshot()
                .results.some((item) => item.key === 'plugin-search:secret')
        ).toBe(false);
        coordinator.dispose();
    });
});
