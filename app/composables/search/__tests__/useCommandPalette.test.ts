import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDeferredBootTask } from '~/utils/deferred-boot';
import { nextTick, ref } from 'vue';
import { provideAgentShortcuts } from '../agentShortcuts';
import { setActiveWorkspaceDb, getActiveWorkspaceId, getWorkspaceGeneration, evictWorkspaceDb } from '~/db/client';
import type {
    PaletteCoordinator,
    PaletteCoordinatorSnapshot,
} from '~/core/search/command-palette/coordinator';
import type {
    PaletteAction,
    PaletteActionResult,
    PalettePreview,
    PaletteResult,
} from '~/core/search/command-palette/types';

const executePaletteAction = vi.fn();
const hydratePreview = vi.fn();
const setQuery = vi.fn();
const retrySource = vi.fn();
const loadSearchModule = vi.fn();

let snapshot: PaletteCoordinatorSnapshot;
let listeners: ((snapshot: PaletteCoordinatorSnapshot) => void)[] = [];

function emitSnapshot(next: Partial<PaletteCoordinatorSnapshot>): void {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) listener(snapshot);
}

const coordinator: PaletteCoordinator = {
    setQuery,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
        listeners.push(listener);
        return () => {
            listeners = listeners.filter((entry) => entry !== listener);
        };
    },
    ensureWarm: vi.fn(async () => {}),
    refreshSources: vi.fn(async () => {}),
    retrySource,
    getResource: vi.fn(),
    searchSource: vi.fn(async () => []),
    searchOnce: vi.fn(async () => ({ results: [], statuses: [], snapshots: new Map() })),
    hydratePreview,
    dispose: vi.fn(),
};

vi.mock('~/core/search/command-palette/prewarm', () => ({
    loadCommandPaletteSearchModule: () => loadSearchModule(),
    scheduleCommandPalettePrewarm: vi.fn(),
}));

vi.mock('~/core/search/command-palette/lifecycle', () => ({
    bindPaletteLifecycle: () => () => {},
}));

vi.mock('~/core/search/command-palette/registry', () => ({
    listPaletteCategories: () => [
        { id: 'chat', label: 'Chats', aliases: ['chat'], order: 10 },
        { id: 'command', label: 'Commands', aliases: ['cmd'], order: 20 },
    ],
    listPaletteSources: () => [
        { id: 'chat', label: 'Chats' },
        { id: 'command', label: 'Commands' },
    ],
}));

vi.mock('~/core/search/command-palette/action-executor', () => ({
    executePaletteAction: (...args: unknown[]) => executePaletteAction(...args),
}));

const {
    disposeCommandPalette,
    getPaletteHostContext,
    setPaletteHostContext,
    useCommandPalette,
} = await import('../useCommandPalette');

function action(overrides: Partial<PaletteAction> = {}): PaletteAction {
    return {
        id: 'open',
        label: 'Open',
        kind: 'open-chat',
        payload: { threadId: 't1' },
        ...overrides,
    } as PaletteAction;
}

function result(overrides: Partial<PaletteResult> = {}): PaletteResult {
    return {
        key: 'chat:t1',
        sourceId: 'chat',
        categoryId: 'chat',
        recordId: 't1',
        title: 'Thread one',
        primaryAction: action(),
        secondaryActions: [],
        metadata: {},
        ...overrides,
    } as PaletteResult;
}

const host = {
    canOpenNewPane: () => true,
} as never;

describe('useCommandPalette', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        listeners = [];
        snapshot = {
            query: '',
            parsedKind: 'all',
            results: [],
            statuses: [],
            workspaceGeneration: 1,
            loading: false,
        };
        hydratePreview.mockResolvedValue({
            title: 'Thread one',
            categoryId: 'chat',
        } satisfies PalettePreview);
        executePaletteAction.mockResolvedValue({ ok: true });
        loadSearchModule.mockResolvedValue({ createPaletteCoordinator: () => coordinator });
        disposeCommandPalette();
        setPaletteHostContext(host);
    });

    it('opens live agent titles without indexing or hydrating them and removes them on lock', async () => {
        const locked = ref(false);
        const cleanup = provideAgentShortcuts('or3-agents', () => locked.value ? [] : [
            { id: 't', title: 'Seed totals', agent: 'Hermes', updatedAt: 3 },
        ]);
        const palette = useCommandPalette();
        try {
            await palette.warm();
            palette.open();
            palette.query.value = 'hermes seed';
            await nextTick();
            emitSnapshot({ query: 'hermes seed', results: [] });
            expect(palette.activeResult.value?.title).toBe('Seed totals');
            expect(palette.preview.value?.description).toBe('Hermes');
            expect(hydratePreview).not.toHaveBeenCalled();
            locked.value = true;
            await nextTick();
            expect(palette.flatResults.value).toHaveLength(0);
            expect(palette.preview.value).toBeNull();
            locked.value = false;
            await nextTick();
            await palette.runPrimary();
            expect(executePaletteAction).toHaveBeenCalledWith(expect.objectContaining({
                action: expect.objectContaining({
                    target: { kind: 'pane-app', appId: 'or3-agents', recordId: 't', destination: 'active' },
                }),
            }));
        } finally {
            palette.close();
            cleanup();
        }
    });

    it('counts live agent matches against the configured source and total limits', async () => {
        const limits = await import('~/core/search/command-palette/types');
        const perSource = vi.spyOn(limits, 'PALETTE_MAX_PER_SOURCE', 'get').mockReturnValue(1);
        const total = vi.spyOn(limits, 'PALETTE_MAX_TOTAL', 'get').mockReturnValue(2);
        const cleanup = provideAgentShortcuts('agents', () => [
            { id: 'a', title: 'Plan', agent: 'Writer', updatedAt: 2 },
            { id: 'b', title: 'Plan', agent: 'Writer', updatedAt: 1 },
        ]);
        const palette = useCommandPalette();
        try {
            await palette.warm();
            palette.open();
            palette.query.value = 'plan';
            await nextTick();
            emitSnapshot({ query: 'plan', results: [
                result(), result({ key: 'doc:d', sourceId: 'document', categoryId: 'document' }),
            ] });
            expect(palette.flatResults.value.map(item => item.key))
                .toEqual(['agent-shortcuts:agents:a', 'chat:t1']);
        } finally {
            palette.close();
            cleanup();
            perSource.mockRestore();
            total.mockRestore();
        }
    });

    it('retries search initialization after a transient module load failure', async () => {
        const failure = new Error('Chunk download interrupted');
        loadSearchModule.mockRejectedValueOnce(failure);
        const palette = useCommandPalette();
        await expect(palette.warm()).rejects.toBe(failure);
        await expect(palette.warm()).resolves.toBeUndefined();
        expect(loadSearchModule).toHaveBeenCalledTimes(2);
        palette.open();
        await nextTick();
        emitSnapshot({ results: [result()] });
        expect(palette.activeResult.value?.key).toBe('chat:t1');
        palette.close();
    });

    it('registers its sources before a search that runs during startup', async () => {
        const order: string[] = [];
        const dispose = registerDeferredBootTask('palette', () => { order.push('sources'); });
        loadSearchModule.mockImplementation(async () => {
            order.push('search');
            return { createPaletteCoordinator: () => coordinator };
        });
        await useCommandPalette().warm();
        expect(order).toEqual(['sources', 'search']);
        dispose();
    });

    it('releases the search indexes after the palette stays closed', async () => {
        vi.useFakeTimers();
        try {
            const palette = useCommandPalette();
            palette.open();
            await Promise.resolve();
            vi.mocked(coordinator.dispose).mockClear();

            palette.close();
            await vi.advanceTimersByTimeAsync(2 * 60 * 1000);

            expect(coordinator.dispose).toHaveBeenCalledTimes(1);
            expect(palette.getCoordinator()).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('groups results and selects the first selectable row', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();

        emitSnapshot({
            results: [
                result({
                    key: 'chat:a',
                    primaryAction: action({ disabled: true }),
                }),
                result({ key: 'chat:b' }),
                result({
                    key: 'command:c',
                    categoryId: 'command',
                    sourceId: 'command',
                }),
            ],
        });
        await nextTick();

        expect(palette.groups.value.map((group) => group.label)).toEqual([
            'Chats',
            'Commands',
        ]);
        expect(palette.activeKey.value).toBe('chat:b');
    });

    it('wraps arrow navigation across groups and skips disabled rows', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({
            results: [
                result({ key: 'chat:a' }),
                result({
                    key: 'chat:disabled',
                    primaryAction: action({ disabled: true }),
                }),
                result({
                    key: 'command:c',
                    categoryId: 'command',
                    sourceId: 'command',
                }),
            ],
        });
        await nextTick();

        expect(palette.activeKey.value).toBe('chat:a');
        palette.moveActive(1);
        expect(palette.activeKey.value).toBe('command:c');
        palette.moveActive(1);
        expect(palette.activeKey.value).toBe('chat:a');
        palette.moveActive(-1);
        expect(palette.activeKey.value).toBe('command:c');
    });

    it('ignores hover selection until the pointer moves after keyboard navigation', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({
            results: [result({ key: 'chat:a' }), result({ key: 'chat:b' })],
        });
        await nextTick();

        // A cursor resting over another row must not steal the selection.
        palette.hoverActive('chat:b');
        expect(palette.activeKey.value).toBe('chat:a');

        palette.releaseHoverLock();
        palette.hoverActive('chat:b');
        expect(palette.activeKey.value).toBe('chat:b');

        // Arrow keys re-lock so the pointer has to move again.
        palette.moveActive(-1);
        palette.hoverActive('chat:b');
        expect(palette.activeKey.value).toBe('chat:a');
    });

    it('ignores hover selection while the action tray is open', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({
            results: [
                result({
                    key: 'chat:a',
                    secondaryActions: [action({ id: 'pane', label: 'New pane' })],
                }),
                result({ key: 'chat:b' }),
            ],
        });
        await nextTick();

        palette.releaseHoverLock();
        expect(palette.openActionTray()).toBe(true);
        palette.hoverActive('chat:b');
        expect(palette.activeKey.value).toBe('chat:a');
    });

    it('requires a fresh first click after pointer selection changes', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({
            results: [result({ key: 'chat:a' }), result({ key: 'chat:b' })],
        });
        await nextTick();

        await palette.activateByPointer('chat:a');
        await palette.activateByPointer('chat:b');

        expect(palette.activeKey.value).toBe('chat:b');
        expect(executePaletteAction).not.toHaveBeenCalled();

        await palette.activateByPointer('chat:b');
        expect(executePaletteAction).toHaveBeenCalledTimes(1);
    });

    it('refreshes the selected preview when its result changes without changing identity', async () => {
        const palette = useCommandPalette(); palette.open(); await Promise.resolve();
        emitSnapshot({ results: [result()] }); await nextTick(); await nextTick();
        expect(palette.preview.value?.title).toBe('Thread one');
        hydratePreview.mockResolvedValue({ title: 'Renamed', categoryId: 'chat', snippet: 'Edited body' });
        emitSnapshot({ results: [result({ title: 'Renamed' })] });
        await nextTick(); await nextTick();
        expect(palette.preview.value?.title).toBe('Renamed');
        expect(palette.preview.value?.snippet).toBe('Edited body');
    });

    it('hydrates a preview for the active result without navigating', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({ results: [result({ key: 'chat:a' })] });
        await nextTick();
        await Promise.resolve();
        await Promise.resolve();

        expect(hydratePreview).toHaveBeenCalledTimes(1);
        expect(palette.preview.value?.title).toBe('Thread one');
        expect(executePaletteAction).not.toHaveBeenCalled();
    });

    it('releases image object URLs after replacement hydrates and after close leave completes', async () => {
        const cleanupOne = vi.fn();
        const cleanupTwo = vi.fn();
        hydratePreview
            .mockResolvedValueOnce({
                title: 'Image one',
                categoryId: 'image',
                imageObjectUrl: 'blob:one',
                cleanup: cleanupOne,
            } satisfies PalettePreview)
            .mockResolvedValueOnce({
                title: 'Image two',
                categoryId: 'image',
                imageObjectUrl: 'blob:two',
                cleanup: cleanupTwo,
            } satisfies PalettePreview);

        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({
            results: [result({ key: 'chat:a' }), result({ key: 'chat:b' })],
        });
        await nextTick();
        await Promise.resolve();
        await Promise.resolve();
        expect(palette.preview.value?.imageObjectUrl).toBe('blob:one');

        palette.setActive('chat:b');
        // Previous preview stays painted while the replacement hydrates.
        expect(cleanupOne).not.toHaveBeenCalled();
        expect(palette.preview.value?.imageObjectUrl).toBe('blob:one');

        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(cleanupOne).toHaveBeenCalledTimes(1);
        expect(palette.preview.value?.imageObjectUrl).toBe('blob:two');

        palette.query.value = 'image';
        palette.close();
        // Both query and preview stay for the leave transition, then clear.
        expect(cleanupTwo).not.toHaveBeenCalled();
        expect(palette.preview.value?.imageObjectUrl).toBe('blob:two');
        expect(palette.query.value).toBe('image');
        palette.resetAfterClose();
        expect(cleanupTwo).toHaveBeenCalledTimes(1);
        expect(palette.preview.value).toBeNull();
        expect(palette.query.value).toBe('');
    });

    it('falls back to an unavailable preview when hydration fails', async () => {
        hydratePreview.mockRejectedValue(new Error('gone'));
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({ results: [result({ key: 'chat:a' })] });
        await nextTick();
        await Promise.resolve();
        await Promise.resolve();

        expect(palette.preview.value?.unavailable).toBe(true);
        expect(palette.previewLoading.value).toBe(false);
    });

    it('does not change the palette after a superseded navigation completes', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({ results: [result({ key: 'chat:a' })] });
        await nextTick();
        executePaletteAction.mockResolvedValueOnce({
            ok: false,
            error: { code: 'navigation-failed', message: 'Newer failure' },
        });
        await palette.runPrimary();
        const announcement = palette.announcement.value;
        executePaletteAction.mockResolvedValueOnce({ ok: true, superseded: true, closeOnSuccess: false });
        await palette.runPrimary();
        expect(palette.isOpen.value).toBe(true);
        expect(palette.errorMessage.value).toBe('Newer failure');
        expect(palette.announcement.value).toBe(announcement);
    });

    it('dispatches a slow command once across repeated activations and refreshed rows, then allows retry', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        const command = () => result({ key: 'command:new-chat', sourceId: 'command', categoryId: 'command',
            primaryAction: action({ id: 'command:run:new-chat', target: { kind: 'command', commandId: 'new-chat' } }) });
        emitSnapshot({ results: [command()] });
        await nextTick();
        let settle!: (value: PaletteActionResult) => void;
        executePaletteAction.mockReturnValueOnce(new Promise<PaletteActionResult>(resolve => { settle = resolve; }));
        const first = palette.runPrimary();
        emitSnapshot({ results: [command()] });
        await nextTick();
        const repeat = palette.runPrimary();
        const tap = palette.runAction(palette.activeResult.value!.primaryAction, 'command');
        settle({ ok: false, error: { code: 'execution-failed', message: 'Try again' } });
        await Promise.all([first, repeat, tap]);
        expect(executePaletteAction).toHaveBeenCalledTimes(1);
        expect(palette.isOpen.value).toBe(true);
        expect(palette.errorMessage.value).toBe('Try again');
        await palette.runPrimary();
        expect(executePaletteAction).toHaveBeenCalledTimes(2);
        expect(palette.isOpen.value).toBe(false);
    });

    it('respects closeOnSuccess: false', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({
            results: [
                result({
                    key: 'chat:a',
                    primaryAction: action({ closeOnSuccess: false }),
                }),
            ],
        });
        await nextTick();

        await palette.runPrimary();
        expect(palette.isOpen.value).toBe(true);
    });

    it('announces when the active result has no secondary actions', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({ results: [result({ key: 'chat:a' })] });
        await nextTick();

        expect(palette.openActionTray()).toBe(false);
        expect(palette.announcement.value).toBe('No additional actions available');
        expect(palette.actionTrayOpen.value).toBe(false);
    });

    it('opens the tray when an enabled secondary action exists', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({
            results: [
                result({
                    key: 'chat:a',
                    secondaryActions: [action({ id: 'new-pane', label: 'New pane' })],
                }),
            ],
        });
        await nextTick();

        expect(palette.openActionTray()).toBe(true);
        expect(palette.actionTrayOpen.value).toBe(true);
    });

    it('writes a category alias prefix when filtering', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        palette.query.value = 'hello';
        palette.setCategoryFilter('chat');

        expect(palette.query.value).toBe('chat: hello');

        palette.setCategoryFilter(null);
        expect(palette.query.value).toBe('hello');
    });

    it('surfaces failed sources and retries them on request', async () => {
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({
            statuses: [
                { sourceId: 'chat', state: 'error', error: 'boom' } as never,
            ],
        });
        await nextTick();

        expect(palette.failedStatuses.value).toHaveLength(1);
        expect(palette.sourceLabels.value.chat).toBe('Chats');

        await palette.retrySource('chat');
        expect(retrySource).toHaveBeenCalledWith('chat');
    });

    it('reports a recoverable error when no host context is wired', async () => {
        setPaletteHostContext(null);
        const palette = useCommandPalette();
        palette.open();
        await Promise.resolve();
        emitSnapshot({ results: [result({ key: 'chat:a' })] });
        await nextTick();

        await palette.runPrimary();
        expect(palette.isOpen.value).toBe(true);
        expect(palette.errorMessage.value).toBe(
            'Navigation is unavailable right now.'
        );
    });

    for (const outcome of ['success', 'failure'] as const) {
        it.each(['changed', 'returned', 'unchanged'] as const)(`fences late palette action ${outcome} after workspace is %s`, async change => {
            const previousWorkspace = getActiveWorkspaceId();
            let finish!: (value: PaletteActionResult) => void;
            const held = new Promise<PaletteActionResult>(resolve => { finish = resolve; });
            executePaletteAction.mockReturnValueOnce(held);
            setActiveWorkspaceDb('palette-action-isolation-a');
            const palette = useCommandPalette();
            try {
                palette.open();
                await Promise.resolve();
                emitSnapshot({ results: [result({ key: 'chat:shared', title: 'Synthetic workspace A' })], workspaceGeneration: getWorkspaceGeneration() });
                await nextTick();
                const pending = palette.runPrimary();
                await vi.waitFor(() => expect(executePaletteAction).toHaveBeenCalledOnce());
                if (change !== 'unchanged') {
                    setActiveWorkspaceDb('palette-action-isolation-b');
                    emitSnapshot({ results: [], workspaceGeneration: getWorkspaceGeneration() });
                    if (change === 'returned') {
                        setActiveWorkspaceDb('palette-action-isolation-a');
                        emitSnapshot({ results: [], workspaceGeneration: getWorkspaceGeneration() });
                    }
                    emitSnapshot({ results: [result({ key: 'chat:shared', title: 'Synthetic current workspace' })], workspaceGeneration: getWorkspaceGeneration() });
                    await nextTick();
                }
                finish(outcome === 'success' ? { ok: true } : { ok: false, error: { code: 'navigation-failed', message: 'synthetic-private-workspace-a-filename' } });
                await pending;
                expect(palette.isOpen.value).toBe(change !== 'unchanged' || outcome !== 'success');
                expect(palette.errorMessage.value).toBe(change === 'unchanged' && outcome === 'failure' ? 'synthetic-private-workspace-a-filename' : null);
                if (change === 'unchanged' && outcome === 'failure') {
                    expect(palette.activeKey.value).toBe('chat:shared');
                }
                if (change !== 'unchanged') expect(palette.announcement.value).not.toContain('synthetic-private-workspace-a-filename');
            } finally {
                disposeCommandPalette();
                setActiveWorkspaceDb(previousWorkspace);
                evictWorkspaceDb('palette-action-isolation-a');
                evictWorkspaceDb('palette-action-isolation-b');
            }
        });
    }

    it('does not let an older shell disposer clear a newer host context', () => {
        const older = { canOpenNewPane: () => false } as never;
        const newer = { canOpenNewPane: () => true } as never;
        const disposeOlder = setPaletteHostContext(older);
        const disposeNewer = setPaletteHostContext(newer);

        disposeOlder();
        expect(getPaletteHostContext()).toBe(newer);
        disposeNewer();
        expect(getPaletteHostContext()).toBeNull();
    });
});
