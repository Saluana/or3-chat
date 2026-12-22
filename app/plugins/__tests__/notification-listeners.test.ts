import { createHookEngine } from '~~/shared/hooks/hook-engine-core';
import { observeSyncAction } from '~/core/sync/sync-observers';
import type { TypedHookEngine } from '~/core/hooks/typed-hooks';
import { describe, it, expect, vi, beforeEach } from 'vitest';

function setClient(value: boolean) {
    Object.defineProperty(import.meta, 'client', {
        value,
        configurable: true,
    });
    (globalThis as { __OR3_TEST_CLIENT?: boolean }).__OR3_TEST_CLIENT = value;
}

let engine = createHookEngine();
const handlers = new Map<string, (payload: unknown) => Promise<void>>();
const addActionMock = vi.fn(
    (name: string, handler: (payload: unknown) => Promise<void>) => {
        handlers.set(name, handler);
        engine.addAction(name, handler as never);
    }
);

const hooksMock = {
    addAction: addActionMock,
    doAction: vi.fn((name: string, payload: unknown) => engine.doAction(name, payload)),
    get _engine() { return engine; },
};

const createMock = vi.fn().mockResolvedValue(null);
const panesRef = { value: [] as Array<{ mode?: string; threadId?: string }> };
const runtimeConfigRef = {
    value: { public: { ssrAuthEnabled: false } } as {
        public: {
            ssrAuthEnabled?: boolean;
            sync?: {
                enabled?: boolean;
                provider?: string;
                convexUrl?: string;
            };
        };
    },
};

vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => hooksMock,
}));

vi.mock('~/core/notifications/notification-service', () => ({
    NotificationService: vi.fn(function () {
        return { create: createMock };
    }),
}));

vi.mock('~/core/notifications/notification-user', () => ({
    resolveNotificationUserId: () => accountId,
}));

const db = {};
let workspaceId = 'workspace-1';
let accountId = 'user-1';
vi.mock('~/db/client', () => ({
    getDb: () => db,
    getActiveWorkspaceId: () => workspaceId,
    getWorkspaceGeneration: () => 1,
}));

vi.mock('~/db/util', () => ({
    newId: () => 'action-1',
}));

vi.mock('~/utils/multiPaneApi', () => ({
    getGlobalMultiPaneApi: () => ({ panes: panesRef }),
}));

vi.mock('#app', () => ({
    defineNuxtPlugin: (plugin: () => void) => plugin(),
}));

vi.mock('#imports', () => ({
    useRuntimeConfig: () => runtimeConfigRef.value,
}));

vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { get value() {
        return { session: { authenticated: true, workspace: { id: workspaceId }, user: { id: accountId } } };
    } } }),
}));

describe('notification listeners plugin', () => {
    beforeEach(() => {
        vi.resetModules();
        handlers.clear();
        accountId = 'user-1';
        workspaceId = 'workspace-1';
        engine = createHookEngine();
        addActionMock.mockClear();
        createMock.mockClear();
        panesRef.value = [];
        runtimeConfigRef.value = { public: { ssrAuthEnabled: false } };
    });

    it.each([
        ['sync.bootstrap:action:start', 'sync.bootstrap:action:end'],
        ['sync.rescan:action:starting', 'sync.rescan:action:end'],
    ] as const)('preserves suppression phases past a hung %s listener', async (start, complete) => {
        setClient(true);
        let release!: () => void;
        const hung = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
        engine.addAction(start, hung, 0);
        await import('~/plugins/notification-listeners.client');
        const hooks = hooksMock as unknown as TypedHookEngine;
        const notify = (pk: string) => handlers.get('sync.error:action')?.({
            op: { tableName: 'messages', pk }, error: 'invalid', permanent: true,
        });
        try {
            await observeSyncAction(hooks, start, { scope: { workspaceId } } as never);
            await notify('during');
            expect(createMock).not.toHaveBeenCalled();
            await observeSyncAction(hooks, complete, { scope: { workspaceId }, cursor: 1, totalPulled: 1 } as never);
            release();
            await new Promise(resolve => setTimeout(resolve, 0));
            await notify('after');
            expect(createMock).toHaveBeenCalledTimes(1);
            // A second lifecycle still toggles suppression while its first start is unresolved.
            engine.addAction(start, () => new Promise(() => undefined), 0);
            await observeSyncAction(hooks, start, { scope: { workspaceId } } as never);
            await observeSyncAction(hooks, complete, { scope: { workspaceId }, cursor: 2, totalPulled: 1 } as never);
            await observeSyncAction(hooks, start, { scope: { workspaceId } } as never);
            await notify('during-again');
            expect(createMock).toHaveBeenCalledTimes(1);
        } finally { release?.(); }
    });

    it.each([true, false])('limits suppression to the account and workspace until both interrupted scans end (principal %s)', async withPrincipal => {
        setClient(true);
        await import('~/plugins/notification-listeners.client');
        const payload = { scope: { workspaceId, principalId: withPrincipal ? accountId : undefined } };
        const notify = () => handlers.get('sync.error:action')!({
            op: { tableName: 'messages', pk: 'item', accountId }, error: 'invalid', permanent: true,
        });
        await handlers.get('sync.bootstrap:action:start')!(payload);
        await handlers.get('sync.rescan:action:starting')!(payload);
        await handlers.get('sync.rescan:action:end')!(payload);
        await notify();
        expect(createMock).not.toHaveBeenCalled();
        workspaceId = 'other';
        await notify();
        workspaceId = 'workspace-1';
        accountId = 'other-user';
        await notify();
        expect(createMock).toHaveBeenCalledTimes(2);
        await handlers.get('sync.bootstrap:action:end')!(payload);
        accountId = 'user-1';
        await notify();
        expect(createMock).toHaveBeenCalledTimes(3);
    });

    it('groups a permanent rejection across rows while keeping notifications isolated by account and workspace', async () => {
        setClient(true);
        runtimeConfigRef.value = { public: { ssrAuthEnabled: true, sync: { enabled: true } } };
        await import('~/plugins/notification-listeners.client');
        const notify = (pk: string, owner = accountId, permanent = true) => handlers.get('sync.error:action')?.({
            op: { tableName: 'messages', pk, accountId: owner }, error: 'invalid', permanent,
        });
        await notify('transient', accountId, false);
        await notify('foreign', 'other');
        expect(createMock).not.toHaveBeenCalled();
        await Promise.all(Array.from({ length: 100 }, (_, n) => notify('private-row-' + n)));
        expect(createMock).toHaveBeenCalledOnce();
        const options = createMock.mock.calls[0]![1] as { idempotencyKey: string; isCurrent(): boolean };
        expect(options.idempotencyKey).not.toContain('private-row');
        expect(options.isCurrent()).toBe(true);
        accountId = 'user-2';
        expect(options.isCurrent()).toBe(false);
        await notify('current');
        workspaceId = 'workspace-2';
        await notify('current');
        expect(createMock).toHaveBeenCalledTimes(3);
    });

    it('is a no-op outside the client runtime', async () => {
        setClient(false);
        await import('~/plugins/notification-listeners.client');

        expect(addActionMock).not.toHaveBeenCalled();
    });

    it('does not emit system notifications when not client', async () => {
        setClient(false);
        const module = await import('~/plugins/notification-listeners.client');
        await module.emitSystemNotification({
            title: 'Sync error',
            body: 'Bad things',
        });

        expect(createMock).not.toHaveBeenCalled();
    });

    it('emits AI completion notification when thread is not open', async () => {
        setClient(true);
        await import('~/plugins/notification-listeners.client');

        const handler = handlers.get('ai.chat.stream:action:complete');
        await handler?.({
            threadId: 'thread-2',
            assistantId: 'msg-1',
            streamId: 'stream-1',
            totalLength: 10,
        });

        expect(createMock).toHaveBeenCalledTimes(1);
    });

    it('does not emit AI completion notification when thread is open', async () => {
        setClient(true);
        panesRef.value = [{ mode: 'chat', threadId: 'thread-1' }];
        await import('~/plugins/notification-listeners.client');

        const handler = handlers.get('ai.chat.stream:action:complete');
        await handler?.({
            threadId: 'thread-1',
            assistantId: 'msg-1',
            streamId: 'stream-1',
            totalLength: 10,
        });

        expect(createMock).not.toHaveBeenCalled();
    });

    it('does not emit AI error notification when aborted', async () => {
        setClient(true);
        await import('~/plugins/notification-listeners.client');

        const handler = handlers.get('ai.chat.stream:action:error');
        await handler?.({
            threadId: 'thread-3',
            streamId: 'stream-2',
            aborted: true,
        });

        expect(createMock).not.toHaveBeenCalled();
    });

    it('emits AI completion notification even when server notifications are enabled', async () => {
        setClient(true);
        runtimeConfigRef.value = {
            public: {
                ssrAuthEnabled: true,
                sync: {
                    enabled: true,
                    provider: 'convex',
                    convexUrl: 'https://example.convex.site',
                },
            },
        };
        await import('~/plugins/notification-listeners.client');

        const handler = handlers.get('ai.chat.stream:action:complete');
        await handler?.({
            threadId: 'thread-2',
            assistantId: 'msg-1',
            streamId: 'stream-1',
            totalLength: 10,
        });

        expect(createMock).toHaveBeenCalledTimes(1);
    });
});
