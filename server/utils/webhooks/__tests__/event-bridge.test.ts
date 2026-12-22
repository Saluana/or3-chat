/* @vitest-environment node */
import { createHooks } from 'hookable';
import { describe, expect, it, vi } from 'vitest';
import {
    createWebhookEventBridge,
} from '../event-bridge';
import type { WebhookDispatcher } from '../dispatcher';
import type { WebhookRegistration, WebhookStore } from '../store/types';

function createTestHarness() {
    const byEvent = new Map<string, WebhookLike[]>();
    const byCustomHook = new Map<string, WebhookLike[]>();
    let activeCustomHooks: string[] = [];

    const store: Partial<WebhookStore> = {
        listWebhooksByEvent: vi.fn(
            async (
                eventType: string,
                scope: 'user' | 'admin',
                workspaceId?: string
            ) => {
                return (
                    byEvent.get(`${scope}:${eventType}:${workspaceId ?? '*'}`) ??
                    byEvent.get(`${scope}:${eventType}`) ??
                    []
                );
            }
        ),
        listWebhooksByCustomHook: vi.fn(async (hookName: string) => {
            return byCustomHook.get(hookName) ?? [];
        }),
        listActiveCustomHookNames: vi.fn(async () => activeCustomHooks),
    };

    const dispatcher: Partial<WebhookDispatcher> = {
        enqueue: vi.fn(async () => {}),
    };

    const nitroApp = {
        hooks: createHooks<Record<string, (...args: any[]) => unknown>>(),
    } as any;

    return {
        byEvent,
        byCustomHook,
        setActiveCustomHooks(next: string[]) {
            activeCustomHooks = next;
        },
        store: store as WebhookStore,
        dispatcher: dispatcher as WebhookDispatcher,
        enqueue: dispatcher.enqueue as ReturnType<typeof vi.fn>,
        listByEvent: store.listWebhooksByEvent as ReturnType<typeof vi.fn>,
        listCustomHooks: store.listActiveCustomHookNames as ReturnType<typeof vi.fn>,
        nitroApp,
    };
}

type WebhookLike = WebhookRegistration;

function activeWebhook(
    overrides: Partial<WebhookRegistration> = {}
): WebhookRegistration {
    return {
        id: 'wh_1',
        scope: 'user',
        enabled: true,
        user_id: 'user-1',
        workspace_id: 'ws-1',
        url: 'https://example.com/webhooks',
        label: 'Primary',
        events: ['thread.created'],
        custom_hooks: [],
        signing_secret_enc: 'enc-secret',
        health: 'unknown',
        created_at: 1,
        updated_at: 1,
        ...overrides,
    };
}

describe('webhook event bridge', () => {
    it('re-checks curated event subscriptions on every emission', async () => {
        const harness = createTestHarness();
        const bridge = createWebhookEventBridge(
            harness.store,
            harness.dispatcher,
            harness.nitroApp
        );

        bridge.start();

        await harness.nitroApp.hooks.callHook('db.threads.create:action:after', {
            id: 'thread-1',
            workspace_id: 'ws-1',
        });
        await harness.nitroApp.hooks.callHook('db.threads.create:action:after', {
            id: 'thread-2',
            workspace_id: 'ws-1',
        });

        expect(harness.listByEvent).toHaveBeenCalledTimes(2);
        expect(harness.enqueue).not.toHaveBeenCalled();
    });

    it('queries each workspace-specific event emission independently', async () => {
        const harness = createTestHarness();
        const bridge = createWebhookEventBridge(
            harness.store,
            harness.dispatcher,
            harness.nitroApp
        );

        harness.byEvent.set(
            'admin:admin.workspace.created:ws-2',
            [activeWebhook({ id: 'wh_admin', scope: 'admin', user_id: null, workspace_id: 'ws-2' })]
        );

        bridge.start();

        await harness.nitroApp.hooks.callHook('admin.workspace:action:created', {
            id: 'ws-1',
            workspace_id: 'ws-1',
        });
        await harness.nitroApp.hooks.callHook('admin.workspace:action:created', {
            id: 'ws-2',
            workspace_id: 'ws-2',
        });

        expect(harness.listByEvent).toHaveBeenCalledTimes(2);
        expect(harness.enqueue).toHaveBeenCalledTimes(1);
        expect(harness.enqueue.mock.calls[0]?.[0]).toMatchObject({
            eventType: 'admin.workspace.created',
            webhookId: 'wh_admin',
        });
    });

    it('skips disabled webhooks returned by the store', async () => {
        const harness = createTestHarness();
        const bridge = createWebhookEventBridge(
            harness.store,
            harness.dispatcher,
            harness.nitroApp
        );

        harness.byEvent.set('user:thread.created', [
            activeWebhook({ enabled: false }),
        ]);

        bridge.start();
        await harness.nitroApp.hooks.callHook('db.threads.create:action:after', {
            id: 'thread-1',
            workspace_id: 'ws-1',
        });

        expect(harness.enqueue).not.toHaveBeenCalled();
    });

    it('skips user webhook events that do not expose a workspace id', async () => {
        const harness = createTestHarness();
        const bridge = createWebhookEventBridge(
            harness.store,
            harness.dispatcher,
            harness.nitroApp
        );

        harness.byEvent.set('user:message.completed:ws-1', [
            activeWebhook({ id: 'wh_message', events: ['message.completed'] }),
        ]);

        bridge.start();
        await harness.nitroApp.hooks.callHook('ai.chat.stream:action:complete', {
            threadId: 'thread-1',
            messageId: 'message-1',
        });

        expect(harness.listByEvent).not.toHaveBeenCalled();
        expect(harness.enqueue).not.toHaveBeenCalled();
    });

    it('keeps fan-out alive when one enqueue fails', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const harness = createTestHarness();
        harness.enqueue.mockImplementation(async (job) => {
            if (job.webhookId === 'wh_bad') {
                throw new Error('broken enqueue');
            }
        });
        const bridge = createWebhookEventBridge(
            harness.store,
            harness.dispatcher,
            harness.nitroApp
        );

        harness.byEvent.set('user:thread.created:ws-1', [
            activeWebhook({ id: 'wh_bad' }),
            activeWebhook({ id: 'wh_ok' }),
        ]);

        bridge.start();
        await expect(
            harness.nitroApp.hooks.callHook('db.threads.create:action:after', {
                id: 'thread-1',
                workspace_id: 'ws-1',
            })
        ).resolves.toBeUndefined();

        expect(harness.enqueue.mock.calls.map(([job]) => job.webhookId)).toEqual(['wh_bad', 'wh_ok']);
        expect(warnSpy).toHaveBeenCalledWith(
            '[webhooks] Failed to enqueue curated webhook delivery',
            expect.objectContaining({
                eventType: 'thread.created',
                webhookId: 'wh_bad',
            })
        );
        warnSpy.mockRestore();
    });

    it('applies the admin workspace filter for custom hooks', async () => {
        const harness = createTestHarness();
        const bridge = createWebhookEventBridge(
            harness.store,
            harness.dispatcher,
            harness.nitroApp
        );

        harness.setActiveCustomHooks(['custom:action:hook']);
        harness.byCustomHook.set('custom:action:hook', [
            activeWebhook({ id: 'wh_match', user_id: null, workspace_id: 'ws-1' }),
            activeWebhook({ id: 'wh_skip', user_id: null, workspace_id: 'ws-2' }),
        ]);

        bridge.start();
        await bridge.refreshCustomHookListeners();
        await harness.nitroApp.hooks.callHook('custom:action:hook', {
            id: 'payload-1',
            workspace_id: 'ws-1',
        });

        expect(harness.enqueue).toHaveBeenCalledTimes(1);
        expect(harness.enqueue.mock.calls[0]?.[0]).toMatchObject({
            webhookId: 'wh_match',
            eventType: 'custom:action:hook',
        });
    });

    it('processes custom hooks even before local listeners are refreshed', async () => {
        const harness = createTestHarness();
        const bridge = createWebhookEventBridge(
            harness.store,
            harness.dispatcher,
            harness.nitroApp
        );

        harness.setActiveCustomHooks(['custom:action:hook']);
        harness.byCustomHook.set('custom:action:hook', [
            activeWebhook({ id: 'wh_fallback', user_id: null, workspace_id: null }),
        ]);

        bridge.start();
        await harness.nitroApp.hooks.callHook('custom:action:hook', {
            id: 'payload-1',
        });

        expect(harness.enqueue).toHaveBeenCalledTimes(1);
        expect(harness.enqueue.mock.calls[0]?.[0]).toMatchObject({
            webhookId: 'wh_fallback',
            eventType: 'custom:action:hook',
        });
    });

    it('extracts workspace filters for custom hooks from multi-arg emissions', async () => {
        const harness = createTestHarness();
        const bridge = createWebhookEventBridge(
            harness.store,
            harness.dispatcher,
            harness.nitroApp
        );

        harness.setActiveCustomHooks(['custom:action:hook']);
        harness.byCustomHook.set('custom:action:hook', [
            activeWebhook({ id: 'wh_match', user_id: null, workspace_id: 'ws-1' }),
        ]);

        bridge.start();
        await bridge.refreshCustomHookListeners();
        await harness.nitroApp.hooks.callHook(
            'custom:action:hook',
            { id: 'first' },
            { workspace_id: 'ws-1' }
        );

        expect(harness.enqueue).toHaveBeenCalledTimes(1);
        expect(harness.enqueue.mock.calls[0]?.[0]).toMatchObject({
            webhookId: 'wh_match',
            eventType: 'custom:action:hook',
        });
    });

    it('removes stale custom hook listeners when bindings are refreshed', async () => {
        const harness = createTestHarness();
        const bridge = createWebhookEventBridge(
            harness.store,
            harness.dispatcher,
            harness.nitroApp
        );

        harness.setActiveCustomHooks(['custom:action:hook']);
        harness.byCustomHook.set('custom:action:hook', [
            activeWebhook({ id: 'wh_1', user_id: null, workspace_id: null }),
        ]);

        bridge.start();
        await bridge.refreshCustomHookListeners();
        await harness.nitroApp.hooks.callHook('custom:action:hook', { id: 'payload-1' });
        expect(harness.enqueue).toHaveBeenCalledTimes(1);

        harness.enqueue.mockClear();
        harness.setActiveCustomHooks([]);
        harness.byCustomHook.delete('custom:action:hook');
        await bridge.refreshCustomHookListeners();
        await harness.nitroApp.hooks.callHook('custom:action:hook', { id: 'payload-2' });

        expect(harness.enqueue).not.toHaveBeenCalled();
    });
});

describe('document events', () => {
    it.each([
        ['doc', 1], ['prompt', 0], ['or3:document-revision', 0], ['or3:document-revision-chunk', 0],
        ['or3:file', 0], ['or3:plugin-private:vault', 0],
    ])('treats a %s record as %i document event(s)', async (postType, count) => {
        const h = createTestHarness();
        h.byEvent.set('user:document.updated', [activeWebhook({ events: ['document.updated'] })]);
        const bridge = createWebhookEventBridge(h.store, h.dispatcher, h.nitroApp);
        bridge.start();
        await h.nitroApp.hooks.callHook('db.documents.update:action:after', {
            id: 'post-1', workspace_id: 'ws-1', title: 'Title', post_type: postType,
        });
        expect(h.enqueue).toHaveBeenCalledTimes(count);
        bridge.stop();
    });
});

describe('custom hook listeners', () => {
    it('notices a hook registered on another instance within five seconds', async () => {
        vi.useFakeTimers();
        const h = createTestHarness();
        const bridge = createWebhookEventBridge(h.store, h.dispatcher, h.nitroApp);
        bridge.start();
        await bridge.refreshCustomHookListeners();
        h.setActiveCustomHooks(['custom:action:hook']);
        h.byCustomHook.set('custom:action:hook', [activeWebhook({ user_id: null, workspace_id: null })]);

        vi.advanceTimersByTime(5_000);
        await h.nitroApp.hooks.callHook('custom:action:hook', { id: '1' });
        await h.nitroApp.hooks.callHook('custom:action:hook', { id: '2' });

        expect(h.enqueue).toHaveBeenCalledTimes(2);
        bridge.stop();
        vi.useRealTimers();
    });

    it('never fails the operation that emitted the hook', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const h = createTestHarness();
        h.setActiveCustomHooks(['custom:action:hook']);
        (h.store.listWebhooksByCustomHook as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('store unavailable'));
        const bridge = createWebhookEventBridge(h.store, h.dispatcher, h.nitroApp);
        bridge.start();
        await bridge.refreshCustomHookListeners();
        await expect(h.nitroApp.hooks.callHook('custom:action:hook', { id: '1' })).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalled();
        bridge.stop();
        warn.mockRestore();
    });

    it('does not query the store for every hook when no webhook uses custom hooks', async () => {
        const h = createTestHarness();
        const bridge = createWebhookEventBridge(h.store, h.dispatcher, h.nitroApp);
        bridge.start();
        await bridge.refreshCustomHookListeners();
        h.listCustomHooks.mockClear();
        for (let i = 0; i < 50; i++) await h.nitroApp.hooks.callHook('db.kv.update:action:after', { workspace_id: 'ws-1' });
        expect(h.store.listWebhooksByCustomHook).not.toHaveBeenCalled();
        expect(h.listCustomHooks).not.toHaveBeenCalled();
        bridge.stop();
    });
});

it('does not forward private invitations through a legacy registration or fallback', async () => {
    const h = createTestHarness();
    const name = 'auth.invite:action:created';
    h.byCustomHook.set(name, [activeWebhook({ scope: 'admin' })]);
    h.setActiveCustomHooks([name]);
    const bridge = createWebhookEventBridge(h.store, h.dispatcher, h.nitroApp);
    bridge.start();
    await bridge.refreshCustomHookListeners();
    await h.nitroApp.hooks.callHookParallel(name, { workspaceId: 'ws-1' });
    await h.nitroApp.hooks.callHook(name, { workspaceId: 'ws-1' });
    expect(h.store.listWebhooksByCustomHook).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
    bridge.stop();
});
