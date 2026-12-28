/* @vitest-environment node */
import {
    webhookRouteFixture,
    resetWebhookDispatcher,
    sendTestPingMock,
} from '../../../../__tests__/webhook-routes';
import type { H3Event } from 'h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptSecret, encryptSecret } from '../../../../utils/webhooks/crypto';
import { createWebhookEventBridge } from '../../../../utils/webhooks/event-bridge';
import type {
    WebhookDeliveryLog,
    WebhookRegistration,
} from '../../../../utils/webhooks/store/types';

const {
    useRuntimeConfigMock,
    requireAdminApiContextMock,
    refreshCustomListenersMock,
} = vi.hoisted(() => ({
    useRuntimeConfigMock: vi.fn(),
    requireAdminApiContextMock: vi.fn(),
    refreshCustomListenersMock: vi.fn(),
}));

vi.mock('#imports', () => ({
    useRuntimeConfig: useRuntimeConfigMock as typeof useRuntimeConfigMock,
}));

vi.mock('../../../../admin/api', () => ({
    requireAdminApiContext:
        requireAdminApiContextMock as typeof requireAdminApiContextMock,
}));

vi.mock('../../../../utils/webhooks/runtime', () => ({
    refreshActiveWebhookCustomHookListeners:
        refreshCustomListenersMock as typeof refreshCustomListenersMock,
}));

const TEST_STORE_ID = 'test-admin-webhook-store';
const TEST_ENCRYPTION_KEY = 'test-admin-webhook-encryption-key';
const { registerTestStore, getRegisteredStore, createDeliveryLogInput, closeStore } =
    webhookRouteFixture(TEST_STORE_ID, 'admin.workspace.created');

type RuntimeConfig = ReturnType<typeof createRuntimeConfig>;

let runtimeConfig: RuntimeConfig;

function createRuntimeConfig() {
    return {
        webhooks: {
            enabled: true,
            adminMax: 50,
            rateLimitPerMinute: 120,
            deliveryTimeoutMs: 10_000,
            blockPrivateIps: false,
            encryptionKey: TEST_ENCRYPTION_KEY,
            maxRetryHours: 1,
            logRetentionHours: 72,
        },
        security: {
            forceHttps: false,
        },
        sync: {
            provider: TEST_STORE_ID,
        },
        public: {
            sync: {
                provider: TEST_STORE_ID,
            },
        },
    };
}

function makeEvent(input: {
    body?: unknown;
    params?: Record<string, string>;
    query?: Record<string, string | string[] | undefined>;
} = {}): H3Event {
    return {
        context: {
            body: input.body ?? {},
            params: input.params ?? {},
            query: input.query ?? {},
        },
        node: {
            req: {
                headers: {},
            },
            res: {},
        },
    } as unknown as H3Event;
}

function createAdminWebhookInput(
    overrides: Partial<
        Omit<WebhookRegistration, 'id' | 'health' | 'created_at' | 'updated_at'>
    > = {}
): Omit<WebhookRegistration, 'id' | 'health' | 'created_at' | 'updated_at'> {
    return {
        scope: 'admin',
        user_id: null,
        workspace_id: null,
        url: 'https://example.com/admin-hooks/main',
        label: 'Admin Primary',
        events: ['admin.workspace.created'],
        custom_hooks: [],
        signing_secret_enc: encryptSecret('whs_admin_seed_secret', TEST_ENCRYPTION_KEY),
        enabled: true,
        ...overrides,
    };
}

function createNitroApp() {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();

    return {
        hooks: {
            hook(name: string, fn: (...args: unknown[]) => unknown) {
                const bucket = listeners.get(name) ?? [];
                bucket.push(fn);
                listeners.set(name, bucket);
                return () => {
                    const current = listeners.get(name) ?? [];
                    listeners.set(
                        name,
                        current.filter((entry) => entry !== fn)
                    );
                };
            },
            async callHook(name: string, ...args: unknown[]) {
                for (const fn of listeners.get(name) ?? []) {
                    await fn(...args);
                }
            },
        },
    };
}

beforeEach(() => {
    runtimeConfig = createRuntimeConfig();
    registerTestStore();

    useRuntimeConfigMock.mockReset().mockImplementation(() => runtimeConfig);
    requireAdminApiContextMock.mockReset().mockResolvedValue({
        principal: { kind: 'super_admin', username: 'root' },
    });
    refreshCustomListenersMock.mockReset().mockResolvedValue(undefined);
    resetWebhookDispatcher();
});

afterEach(closeStore);

describe('admin webhook API routes', () => {
    it('supports the full admin webhook CRUD lifecycle and returns the signing secret only once', async () => {
        const createHandler =
            (await import('../index.post')).default as (
                event: H3Event
            ) => Promise<{
                webhook: Omit<WebhookRegistration, 'signing_secret_enc'>;
                signing_secret: string;
            }>;
        const listHandler =
            (await import('../index.get')).default as (
                event: H3Event
            ) => Promise<{ webhooks: Array<Omit<WebhookRegistration, 'signing_secret_enc'>> }>;
        const updateHandler =
            (await import('../[id].patch')).default as (
                event: H3Event
            ) => Promise<{ webhook: Omit<WebhookRegistration, 'signing_secret_enc'> }>;
        const toggleHandler =
            (await import('../[id]/toggle.post')).default as (
                event: H3Event
            ) => Promise<{ webhook: Omit<WebhookRegistration, 'signing_secret_enc'> }>;
        const deleteHandler =
            (await import('../[id].delete')).default as (
                event: H3Event
            ) => Promise<{ ok: true }>;

        const created = await createHandler(
            makeEvent({
                body: {
                    url: 'https://example.com/admin-hooks/created',
                    label: 'Ops hook',
                    events: ['admin.workspace.created', 'admin.job.completed'],
                    custom_hooks: ['db.messages.create:action:after'],
                    workspace_id: 'ws-42',
                },
            })
        );

        expect(created.webhook.scope).toBe('admin');
        expect(created.webhook.user_id).toBeNull();
        expect(created.webhook.custom_hooks).toEqual(['db.messages.create:action:after']);
        expect(created.signing_secret).toMatch(/^whs_/);
        expect(refreshCustomListenersMock).toHaveBeenCalledTimes(1);

        const stored = await getRegisteredStore().getWebhook(created.webhook.id);
        expect(stored).toBeTruthy();
        expect(
            decryptSecret(stored!.signing_secret_enc, TEST_ENCRYPTION_KEY)
        ).toBe(created.signing_secret);

        const listed = await listHandler(makeEvent());
        expect(listed.webhooks).toHaveLength(1);
        expect(listed.webhooks[0]).not.toHaveProperty('signing_secret_enc');

        const updated = await updateHandler(
            makeEvent({
                params: { id: created.webhook.id },
                body: {
                    label: 'Ops hook updated',
                    custom_hooks: ['db.threads.create:action:after'],
                    workspace_id: null,
                },
            })
        );

        expect(updated.webhook.label).toBe('Ops hook updated');
        expect(updated.webhook.custom_hooks).toEqual(['db.threads.create:action:after']);
        expect(updated.webhook.workspace_id).toBeNull();

        const toggled = await toggleHandler(
            makeEvent({
                params: { id: created.webhook.id },
                body: {},
            })
        );
        expect(toggled.webhook.enabled).toBe(false);

        await expect(
            deleteHandler(makeEvent({ params: { id: created.webhook.id } }))
        ).resolves.toEqual({ ok: true });
        expect(await getRegisteredStore().getWebhook(created.webhook.id)).toBeNull();
    });

    it.each(['not-a-real-hook', 'auth.invite:action:created'])('rejects invalid custom hook names %s', async (name) => {
        const handler =
            (await import('../index.post')).default as (
                event: H3Event
            ) => Promise<unknown>;

        await expect(
            handler(
                makeEvent({
                    body: {
                        url: 'https://example.com/admin-hooks/bad-custom',
                        events: [],
                        custom_hooks: [name],
                    },
                })
            )
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('enforces the admin webhook limit', async () => {
        const handler =
            (await import('../index.post')).default as (
                event: H3Event
            ) => Promise<unknown>;
        runtimeConfig.webhooks.adminMax = 1;

        await getRegisteredStore().createWebhook(createAdminWebhookInput());

        await expect(
            handler(
                makeEvent({
                    body: {
                        url: 'https://example.com/admin-hooks/overflow',
                        events: ['admin.workspace.created'],
                    },
                })
            )
        ).rejects.toMatchObject({ statusCode: 400, statusMessage: 'Webhook limit exceeded' });
    });

    it.each(['bad name:action:run', 'x:action:run\r\nX-Injected: 1', 'hook:action:', `${'a'.repeat(200)}:action:run`, 'émoji:action:run'])(
        'rejects a custom hook name that cannot be sent as a header: %j', async (hook) => {
            const { default: createHandler } = await import('../index.post');
            await expect(createHandler(makeEvent({ body: { url: 'https://example.com/hooks', custom_hooks: [hook] } })))
                .rejects.toMatchObject({ statusCode: 400 });
        });

    it('accepts the hook names the app emits', async () => {
        const { default: createHandler } = await import('../index.post');
        const custom_hooks = ['auth.user:action:created', 'ai.chat.messages:filter:before_send', 'admin.plugin:action:rolled-back', 'db.threads.delete:action:soft:after'];
        const { webhook } = await createHandler(makeEvent({ body: { url: 'https://example.com/hooks', custom_hooks } }));
        expect(webhook.custom_hooks).toEqual(custom_hooks);
    });

    it('authorizes an update before reading its body and limits the body size', async () => {
        const webhook = await getRegisteredStore().createWebhook(createAdminWebhookInput());
        const { default: patchHandler } = await import('../[id].patch');
        const event = makeEvent({ params: { id: webhook.id }, body: { label: 'x' } });
        event.node.req.headers['content-length'] = String(50 * 1024 * 1024);

        await expect(patchHandler(event)).rejects.toMatchObject({ statusCode: 413 });
        requireAdminApiContextMock.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }));
        await expect(patchHandler(event)).rejects.toMatchObject({ statusCode: 403 });
    });

    it('denies non-admin access', async () => {
        const handler =
            (await import('../index.get')).default as (
                event: H3Event
            ) => Promise<unknown>;
        requireAdminApiContextMock.mockRejectedValueOnce(
            Object.assign(new Error('Forbidden'), { statusCode: 403 })
        );

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 403 });
    });

    it('sends test pings and exposes recent delivery logs', async () => {
        const store = getRegisteredStore();
        const webhook = await store.createWebhook(
            createAdminWebhookInput({
                url: 'https://example.com/admin-hooks/testing',
            })
        );
        await store.createDeliveryLog(
            createDeliveryLogInput(webhook.id, {
                status: 'success',
                http_status: 202,
                response_body: 'ok-1',
                next_retry_at: null,
            })
        );
        await store.createDeliveryLog(
            createDeliveryLogInput(webhook.id, {
                status: 'success',
                http_status: 204,
                response_body: 'ok',
                next_retry_at: null,
            })
        );

        const testHandler =
            (await import('../[id]/test.post')).default as (
                event: H3Event
            ) => Promise<{
                success: boolean;
                statusCode: number | null;
                durationMs: number;
            }>;
        const logsHandler =
            (await import('../[id]/logs.get')).default as (
                event: H3Event
            ) => Promise<{ logs: WebhookDeliveryLog[] }>;

        const testResult = await testHandler(
            makeEvent({
                params: { id: webhook.id },
            })
        );
        expect(testResult.success).toBe(true);
        expect(sendTestPingMock).toHaveBeenCalledTimes(1);

        const refreshedWebhook = await store.getWebhook(webhook.id);
        expect(refreshedWebhook?.health).toBe('healthy');

        const logs = await logsHandler(
            makeEvent({
                params: { id: webhook.id },
            })
        );
        expect(logs.logs.length).toBeGreaterThanOrEqual(2);
        expect(logs.logs[0]?.request_payload).toContain('"event"');
    });

    it('applies workspace filters during admin event fan-out', async () => {
        const store = getRegisteredStore();
        await store.createWebhook(
            createAdminWebhookInput({
                workspace_id: 'ws-match',
                events: ['admin.workspace.created'],
            })
        );

        const enqueueMock = vi.fn().mockResolvedValue(undefined);
        const dispatcher = {
            enqueue: enqueueMock,
            claimAndProcess: vi.fn(),
            sendTestPing: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
        };
        const nitroApp = createNitroApp();
        const bridge = createWebhookEventBridge(store, dispatcher, nitroApp as never);
        bridge.start();

        await nitroApp.hooks.callHook('admin.workspace:action:created', {
            workspaceId: 'ws-other',
            id: 'ws-other',
        });
        expect(enqueueMock).not.toHaveBeenCalled();

        await nitroApp.hooks.callHook('admin.workspace:action:created', {
            workspaceId: 'ws-match',
            id: 'ws-match',
        });
        expect(enqueueMock).toHaveBeenCalledTimes(1);

        bridge.stop();
    });
});
