import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import type { H3Event } from 'h3';
import { vi } from 'vitest';
import { createSqliteWebhookStore } from 'or3-provider-sqlite/webhooks/sqlite-store';
import { getWebhookStore, registerWebhookStore } from '../utils/webhooks/store/registry';
import type { WebhookDeliveryLog } from '../utils/webhooks/store/types';

vi.mock('h3', async (original) => ({
    ...await original<typeof import('h3')>(),
    defineEventHandler: (handler: unknown) => handler,
    readBody: async (event: Partial<H3Event>) => event.context?.body,
    getRouterParam: (event: Partial<H3Event>, key: string) => event.context?.params?.[key] ?? null,
    getQuery: (event: Partial<H3Event>) => event.context?.query ?? {},
    createError: ({ statusCode, statusMessage }: { statusCode: number; statusMessage?: string }) =>
        Object.assign(new Error(statusMessage ?? 'Error'), { statusCode, statusMessage }),
}));

const { sendTestPingMock, stopDispatcherMock, createWebhookDispatcherMock } = vi.hoisted(() => ({
    sendTestPingMock: vi.fn(),
    stopDispatcherMock: vi.fn(),
    createWebhookDispatcherMock: vi.fn(),
}));

vi.mock('../utils/webhooks/dispatcher', async (original) => ({
    ...await original<typeof import('../utils/webhooks/dispatcher')>(),
    createWebhookDispatcher: createWebhookDispatcherMock,
}));

export { sendTestPingMock, stopDispatcherMock };

export function webhookRouteFixture(storeId: string, eventType: string) {
    const databases = new Set<InstanceType<typeof Database>>();

    function registerTestStore() {
        const database = new Database(':memory:');
        databases.add(database);
        const store = createSqliteWebhookStore({ database });
        registerWebhookStore({ id: storeId, create: () => store });
    }

    function getRegisteredStore() {
        const store = getWebhookStore(storeId);
        if (!store) throw new Error('Missing test webhook store');
        return store;
    }

    function createDeliveryLogInput(
        webhookId: string,
        overrides: Partial<Omit<WebhookDeliveryLog, 'id'>> = {}
    ): Omit<WebhookDeliveryLog, 'id'> {
        return {
            webhook_id: webhookId,
            event_id: randomUUID(),
            event_type: eventType,
            attempt: 1,
            status: 'pending',
            claimed_by: null,
            claimed_at: null,
            http_status: null,
            error_message: null,
            request_payload: '{"ok":true}',
            response_body: null,
            duration_ms: null,
            next_retry_at: Date.now(),
            created_at: Date.now(),
            ...overrides,
        };
    }

    return {
        registerTestStore,
        getRegisteredStore,
        createDeliveryLogInput,
        closeStore() {
            for (const database of databases) database.close();
            databases.clear();
        },
    };
}

export function resetWebhookDispatcher() {
    sendTestPingMock.mockReset().mockResolvedValue({
        success: true,
        statusCode: 200,
        durationMs: 25,
        error: null,
        responseBody: 'ok',
    });
    stopDispatcherMock.mockReset();
    createWebhookDispatcherMock.mockReset().mockImplementation(() => ({
        enqueue: vi.fn(),
        claimAndProcess: vi.fn(),
        sendTestPing: sendTestPingMock,
        start: vi.fn(),
        stop: stopDispatcherMock,
    }));
}
