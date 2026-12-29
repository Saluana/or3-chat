import { createHookEngine } from '~~/shared/hooks/hook-engine-core';
import { createTypedHookEngine, type TypedHookEngine } from '~/core/hooks/typed-hooks';
import { observeSyncAction } from '~/core/sync/sync-observers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaletteCoordinator } from '../coordinator';

let actualHooks: TypedHookEngine | undefined;
const actions = new Map<string, (payload?: unknown) => void>();
const addAction = vi.fn((name: string, fn: (payload?: unknown) => void) => {
    actions.set(name, fn);
});
const removeAction = vi.fn((name: string, fn: (payload?: unknown) => void) => {
    if (actions.get(name) === fn) actions.delete(name);
});

vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => actualHooks ?? ({ addAction, removeAction }),
}));

vi.mock('../registry', () => ({
    listPaletteSources: () => [
        { id: 'chat' },
        { id: 'document' },
        { id: 'todo-source', pluginId: 'todo-plugin' },
    ],
}));

describe('bindPaletteLifecycle', () => {
    beforeEach(() => {
        actualHooks = undefined;
        actions.clear();
        addAction.mockClear();
        removeAction.mockClear();
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it.each(['sync.bootstrap:action:complete', 'sync.pull:action:applied', 'sync.rescan:action:completed'] as const)(
        'reconciles each %s after commit despite a hung first observer', async name => {
            actualHooks = createTypedHookEngine(createHookEngine());
            let release!: () => void;
            const hung = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
            actualHooks._engine.addAction(name, hung, 0);
            const refreshSources = vi.fn(async () => undefined);
            const { bindPaletteLifecycle } = await import('../lifecycle');
            const dispose = bindPaletteLifecycle({ refreshSources } as unknown as PaletteCoordinator);
            try {
                for (let iteration = 0; iteration < 2; iteration++) {
                    const delivery = observeSyncAction(actualHooks, name, {} as never);
                    await vi.advanceTimersByTimeAsync(250);
                    await delivery;
                    expect(refreshSources).toHaveBeenCalledTimes(iteration + 1);
                }
                expect(hung).toHaveBeenCalledTimes(1);
            } finally { release(); dispose(); }
        }
    );

    it('refreshes a persisted background answer only in its active workspace', async () => {
        const { getActiveWorkspaceId } = await import('~/db/client');
        const { bindPaletteLifecycle } = await import('../lifecycle');
        const refreshSources = vi.fn();
        const dispose = bindPaletteLifecycle({ refreshSources } as unknown as PaletteCoordinator);
        try {
            const finished = actions.get('ai.chat.job:action:finished');
            finished?.({ workspaceId: 'elsewhere', threadId: 'other', status: 'complete' });
            finished?.({ workspaceId: getActiveWorkspaceId() ?? 'local', threadId: 'answer', status: 'complete' });
            await vi.advanceTimersByTimeAsync(250);
            expect(refreshSources).toHaveBeenCalledWith(['chat'], new Map([['chat', ['answer']]]));
        } finally { dispose(); }
    });

    it('refreshes only the thread whose selected answer changed', async () => {
        const refreshSources = vi.fn();
        const { bindPaletteLifecycle } = await import('../lifecycle');
        const dispose = bindPaletteLifecycle({ refreshSources } as unknown as PaletteCoordinator);
        try {
            actions.get('ai.chat.answer:action:selected')?.({ threadId: 'thread', versionId: 'answer' });
            await vi.advanceTimersByTimeAsync(250);
            expect(refreshSources).toHaveBeenCalledWith(['chat'], new Map([['chat', ['thread']]]));
        } finally { dispose(); }
    });

    it('coalesces affected conversations and lets unknown mutations or sync require a full refresh', async () => {
        const refreshSources = vi.fn(async () => undefined);
        const { bindPaletteLifecycle } = await import('../lifecycle');
        const dispose = bindPaletteLifecycle({ refreshSources } as unknown as PaletteCoordinator);
        try {
            actions.get('db.messages.append:action:after')?.({ thread_id: 'a' });
            actions.get('db.messages.upsert:action:after')?.({ entity: { thread_id: 'b' } });
            actions.get('db.messages.append:action:after')?.({ thread_id: 'a' });
            await vi.advanceTimersByTimeAsync(250);
            expect(refreshSources).toHaveBeenLastCalledWith(['chat'], new Map([['chat', ['a', 'b']]]));
            actions.get('db.messages.append:action:after')?.({ thread_id: 'a' });
            actions.get('db.messages.move:action:after')?.({ messageId: 'm', toThreadId: 'b' });
            await vi.advanceTimersByTimeAsync(250);
            expect(refreshSources).toHaveBeenLastCalledWith(['chat']);
            actions.get('db.messages.append:action:after')?.({ thread_id: 'a' });
            actions.get('sync.pull:action:applied')?.();
            await vi.advanceTimersByTimeAsync(250);
            expect(refreshSources).toHaveBeenLastCalledWith(undefined);
        } finally { dispose(); }
    });

    it('binds real mutation hooks and refreshes only affected sources', async () => {
        const refreshSources = vi.fn(async () => undefined);
        const coordinator = { refreshSources } as unknown as PaletteCoordinator;
        const { bindPaletteLifecycle } = await import('../lifecycle');
        const dispose = bindPaletteLifecycle(coordinator);

        expect(actions.has('db.messages.append:action:after')).toBe(true);
        expect(actions.has('db.messages.update:action:after')).toBe(false);
        actions.get('db.messages.append:action:after')?.();
        await vi.advanceTimersByTimeAsync(250);
        expect(refreshSources).toHaveBeenLastCalledWith(['chat']);

        actions.get('db.posts.upsert:action:after')?.();
        await vi.advanceTimersByTimeAsync(250);
        expect(refreshSources).toHaveBeenLastCalledWith([
            'document',
            'file',
            'todo-source',
        ]);

        actions.get('db.prompts.update:action:after')?.();
        await vi.advanceTimersByTimeAsync(250);
        expect(refreshSources).toHaveBeenLastCalledWith(['prompt']);

        actions.get('sync.pull:action:applied')?.();
        await vi.advanceTimersByTimeAsync(250);
        expect(refreshSources).toHaveBeenLastCalledWith(undefined);

        dispose();
        expect(actions.size).toBe(0);
    });

    it('coalesces document create, update, delete and Files mutations independently of chat changes', async () => {
        const refreshSources = vi.fn(async () => undefined);
        const { bindPaletteLifecycle } = await import('../lifecycle');
        const dispose = bindPaletteLifecycle({ refreshSources } as unknown as PaletteCoordinator);
        try {
            actions.get('db.documents.create:action:after')?.({ entity: { id: 'created' } });
            actions.get('db.documents.update:action:after')?.({
                existing: { id: 'edited' }, updated: { id: 'edited' }, patch: { id: 'edited' },
            });
            actions.get('db.documents.delete:action:soft:after')?.({ id: 'deleted', entity: { id: 'deleted' } });
            actions.get('db.documents.delete:action:hard:after')?.({ id: 'removed', entity: { id: 'removed' } });
            actions.get('db.posts.create:action:after')?.({ entity: { id: 'post-created', postType: 'doc' } });
            actions.get('db.posts.upsert:action:after')?.({ entity: { id: 'trashed', postType: 'doc' } });
            actions.get('db.posts.delete:action:soft:after')?.({ id: 'post-deleted', entity: { id: 'post-deleted' } });
            actions.get('db.posts.delete:action:hard:after')?.({ id: 'post-removed', entity: { id: 'post-removed' } });
            actions.get('db.messages.append:action:after')?.({ thread_id: 'chat-one' });
            await vi.advanceTimersByTimeAsync(250);
            expect(refreshSources).toHaveBeenLastCalledWith(
                ['document', 'file', 'todo-source', 'chat'],
                new Map([
                    ['document', ['created', 'edited', 'deleted', 'removed', 'post-created', 'trashed', 'post-deleted', 'post-removed']],
                    ['chat', ['chat-one']],
                ])
            );

            actions.get('db.documents.update:action:after')?.({ updated: { id: 'edited' } });
            actions.get('db.documents.delete:action:hard:after')?.({});
            actions.get('db.documents.create:action:after')?.({ entity: { id: 'later-created' } });
            actions.get('db.messages.append:action:after')?.({ thread_id: 'chat-two' });
            await vi.advanceTimersByTimeAsync(250);
            expect(refreshSources).toHaveBeenLastCalledWith(
                ['document', 'chat'], new Map([['chat', ['chat-two']]])
            );

            actions.get('db.documents.update:action:after')?.({ existing: { id: 'old' }, updated: { id: 'different' } });
            await vi.advanceTimersByTimeAsync(250);
            expect(refreshSources).toHaveBeenLastCalledWith(['document']);

            actions.get('db.documents.update:action:after')?.({ updated: { id: 'edited' } });
            actions.get('sync.pull:action:applied')?.();
            await vi.advanceTimersByTimeAsync(250);
            expect(refreshSources).toHaveBeenLastCalledWith(undefined);
        } finally { dispose(); }
    });
});
