/* @vitest-environment node */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqliteWebhookStore } from 'or3-provider-sqlite/webhooks/sqlite-store';
import { testRuntimeConfig } from '../../../../tests/setup';
import { registerAuthWorkspaceStore } from '../../../auth/store/registry';
import type { AuthWorkspaceStore } from '../../../auth/store/types';
import { registerNotificationEmitter, resetNotificationEmitters } from '../../notifications/registry';
import { encryptSecret } from '../crypto';
import { createWebhookDispatcher, type WebhookDispatcherConfig } from '../dispatcher';
import { resetWebhookRateLimits } from '../rate-limit';
import type { WebhookDeliveryLog, WebhookRegistration, WebhookStore } from '../store/types';

const KEY = 'test-encryption-key';
const databases = new Set<InstanceType<typeof Database>>();

function createStore(): WebhookStore {
    const db = new Database(':memory:');
    databases.add(db);
    return createSqliteWebhookStore({ database: db });
}

function register(store: WebhookStore, overrides: Partial<WebhookRegistration> = {}) {
    return store.createWebhook({
        scope: 'user', user_id: 'user-1', workspace_id: 'ws-1', url: 'https://receiver.example/hook', label: '',
        events: ['thread.created'], custom_hooks: [], signing_secret_enc: encryptSecret('whs_secret', KEY),
        enabled: true, ...overrides,
    });
}

/** Rows are claimed oldest first, so `order` fixes their position in a batch. */
function queue(store: WebhookStore, webhookId: string, order: number, overrides: Partial<WebhookDeliveryLog> = {}) {
    const at = Date.now() - 10_000 + order;
    return store.createDeliveryLog({
        webhook_id: webhookId, event_id: randomUUID(), event_type: 'thread.created', attempt: 1, status: 'pending',
        claimed_by: null, claimed_at: null, http_status: null, error_message: null, request_payload: '{"ok":true}',
        response_body: null, duration_ms: null, next_retry_at: at, created_at: at, ...overrides,
    });
}

function dispatcherFor(store: WebhookStore, config: Partial<WebhookDispatcherConfig>) {
    return createWebhookDispatcher(store, {
        rateLimitPerMinute: 1_000, deliveryTimeoutMs: 1_000, blockPrivateIps: false,
        encryptionKey: KEY, maxRetryHours: 1, ...config,
    }, 'worker-1');
}

const statuses = async (store: WebhookStore, id: string) =>
    (await store.getDeliveryLogs(id, 0)).map(log => log.status).sort();

beforeEach(() => {
    testRuntimeConfig.value.sync.provider = 'webhook-reliability';
    registerAuthWorkspaceStore({ id: 'webhook-reliability', create: () => ({
        listUserWorkspaces: async () => [{ id: 'ws-1', role: 'viewer', isActive: true }],
    }) as unknown as AuthWorkspaceStore });
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetWebhookRateLimits();
    resetNotificationEmitters();
    for (const db of databases) db.close();
    databases.clear();
});

describe('webhook delivery reliability', () => {
    it.each([false, true])('checks retention after DNS before sending a payload (redirect %s)', async redirect => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const store = createStore();
        const webhook = await register(store);
        await queue(store, webhook.id, 0, { created_at: Date.now() - 3_599_990 });
        let first = true;
        const fetchImpl = vi.fn(async () => {
            if (!redirect || !first) return new Response('ok');
            first = false;
            return new Response(null, { status: 307, headers: { location: '/next' } });
        });
        let lookups = 0;
        const dispatcher = dispatcherFor(store, {
            maxRetryHours: 2, logRetentionHours: 1, blockPrivateIps: true, fetchImpl,
            urlResolver: async () => {
                if (++lookups === (redirect ? 2 : 1)) vi.setSystemTime(Date.now() + 20);
                return [{ address: '1.1.1.1', family: 4 }];
            },
        });
        await dispatcher.claimAndProcess();
        expect(fetchImpl).toHaveBeenCalledTimes(redirect ? 1 : 0);
        expect((await store.getDeliveryLogs(webhook.id, 0))[0]).toMatchObject({
            status: 'failed', attempt: 1, next_retry_at: null, error_message: expect.stringMatching(/retention/i),
        });
        // Expiration does not establish a receiver outage.
        await queue(store, webhook.id, 1);
        await dispatcher.claimAndProcess();
        expect(await statuses(store, webhook.id)).toEqual(['failed', 'success']);
    });

    it('fails before scheduling past retention and notifies once per delivery', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const store = createStore();
        const webhook = await register(store);
        const emitWebhookDeliveryFailed = vi.fn(async () => null);
        registerNotificationEmitter('webhook-reliability', {
            emitBackgroundJobComplete: async () => null, emitBackgroundJobError: async () => null, emitWebhookDeliveryFailed,
        });
        const dispatcher = dispatcherFor(store, {
            maxRetryHours: 2, logRetentionHours: 1, fetchImpl: async () => new Response('busy', { status: 503 }),
        });
        for (let i = 0; i < 2; i++) {
            await queue(store, webhook.id, i, { attempt: 5 });
            await dispatcher.claimAndProcess();
            expect(emitWebhookDeliveryFailed).toHaveBeenCalledTimes(i + 1);
        }
        for (const row of await store.getDeliveryLogs(webhook.id, 0)) {
            expect(row).toMatchObject({ status: 'failed', attempt: 5, next_retry_at: null, http_status: 503,
                response_body: 'busy', error_message: expect.stringMatching(/503.*retention/i) });
            expect(emitWebhookDeliveryFailed).toHaveBeenCalledWith(expect.objectContaining({ error: row.error_message }));
        }
        expect((await store.getWebhook(webhook.id))?.health).toBe('failing');
        expect(await store.purgeExpiredLogs(Date.now() + 1)).toBe(2);
    });

    it.each(['rate limit', 'unreachable'])('bounds %s deferrals without charging attempts', async reason => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const store = createStore();
        const webhook = await register(store);
        const fetchImpl = vi.fn(async () => {
            if (reason === 'unreachable') throw new Error('offline');
            return new Response('ok');
        });
        const dispatcher = dispatcherFor(store, { maxRetryHours: 2, logRetentionHours: 1, rateLimitPerMinute: 1, fetchImpl });
        await queue(store, webhook.id, 0);
        await dispatcher.claimAndProcess();
        const late = await queue(store, webhook.id, 1, { created_at: Date.now() - 3_590_000 });
        await dispatcher.claimAndProcess();
        expect(fetchImpl).toHaveBeenCalledOnce();
        expect((await store.getDeliveryLogs(webhook.id, 0)).find(row => row.id === late.id)).toMatchObject({
            status: 'failed', attempt: 1, next_retry_at: null, error_message: expect.stringMatching(new RegExp(reason + '.*retention', 'i')),
        });
    });

    it.each([[2, 1], [1, 72]])('expires pending and stale claims on startup with retry %i and retention %i', async (maxRetryHours, logRetentionHours) => {
        const store = createStore();
        const webhook = await register(store);
        const created_at = Date.now() - 3_601_000;
        await queue(store, webhook.id, 0, { created_at });
        await queue(store, webhook.id, 1, { created_at, status: 'in_flight', claimed_by: 'old', claimed_at: created_at });
        const fetchImpl = vi.fn(async () => new Response('ok'));
        const dispatcher = dispatcherFor(store, { maxRetryHours, logRetentionHours, fetchImpl });
        dispatcher.start();
        try {
            await vi.waitFor(async () => expect(await statuses(store, webhook.id)).toEqual(['failed', 'failed']));
            expect(fetchImpl).not.toHaveBeenCalled();
        } finally { dispatcher.stop(); }
    });

    it('keeps delivering the rest of a batch after one delivery hits a store error', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const store = createStore();
        const webhook = await register(store);
        for (let i = 0; i < 3; i++) await queue(store, webhook.id, i);
        vi.spyOn(store, 'getWebhook').mockRejectedValueOnce(new Error('store unavailable'));
        const fetchImpl = vi.fn(async () => new Response('ok'));
        await dispatcherFor(store, { fetchImpl, deliveryConcurrency: 1 }).claimAndProcess().catch(() => {});
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(await statuses(store, webhook.id)).toEqual(['in_flight', 'success', 'success']);
    });

    it('drains a backlog larger than one batch without waiting for the next poll', async () => {
        const store = createStore();
        const webhook = await register(store);
        for (let i = 0; i < 7; i++) await queue(store, webhook.id, i);
        await dispatcherFor(store, { batchSize: 3, fetchImpl: async () => new Response('ok') }).claimAndProcess();
        expect(await statuses(store, webhook.id)).toEqual(Array(7).fill('success'));
    });

    it('does not let one unreachable receiver hold the batch for a timeout per event', async () => {
        const store = createStore();
        const dead = await register(store, { url: 'https://dead.example/hook' });
        const healthy = await register(store, { url: 'https://healthy.example/hook' });
        for (let i = 0; i < 4; i++) await queue(store, dead.id, i);
        await queue(store, healthy.id, 5);
        const targets: string[] = [];
        await dispatcherFor(store, { deliveryConcurrency: 1, fetchImpl: async url => {
            targets.push(new URL(url).hostname);
            if (url.includes('dead')) throw new Error('connect ETIMEDOUT');
            return new Response('ok');
        } }).claimAndProcess();
        expect(targets).toEqual(['dead.example', 'healthy.example']);
        const logs = await store.getDeliveryLogs(dead.id, 0);
        // Only the event that was actually sent is charged an attempt.
        expect(logs.map(log => log.attempt).sort()).toEqual([1, 1, 1, 2]);
        expect(logs.every(log => log.status === 'pending' && log.next_retry_at! > Date.now())).toBe(true);
    });

    it('delivers everything that waited once an unreachable receiver answers again', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const store = createStore();
        const webhook = await register(store);
        for (let i = 0; i < 4; i++) await queue(store, webhook.id, i);
        const fetchImpl = vi.fn(async () => new Response('ok')).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        const dispatcher = dispatcherFor(store, { fetchImpl, deliveryConcurrency: 1 });
        await dispatcher.claimAndProcess();
        expect(await statuses(store, webhook.id)).toEqual(['pending', 'pending', 'pending', 'pending']);

        vi.setSystemTime(Date.now() + 30_000);
        await dispatcher.claimAndProcess();
        expect(await statuses(store, webhook.id)).toEqual(['success', 'success', 'success', 'success']);
    });

    it('returns undelivered work without charging an attempt when it stops mid-batch', async () => {
        const store = createStore();
        const webhook = await register(store);
        for (let i = 0; i < 3; i++) await queue(store, webhook.id, i);
        const fetchImpl = vi.fn(async () => { dispatcher.stop(); return new Response('ok'); });
        const dispatcher = dispatcherFor(store, { fetchImpl, deliveryConcurrency: 1 });
        await dispatcher.claimAndProcess();
        expect(fetchImpl).toHaveBeenCalledOnce();
        const logs = await store.getDeliveryLogs(webhook.id, 0);
        expect(logs.map(log => [log.status, log.attempt]).sort()).toEqual([['pending', 1], ['pending', 1], ['success', 1]]);
    });

    it('hands back a claim that is too old to finish before other workers may take it', async () => {
        const store = createStore();
        const webhook = await register(store);
        for (let i = 0; i < 2; i++) await queue(store, webhook.id, i);
        vi.useFakeTimers({ toFake: ['Date'] });
        const fetchImpl = vi.fn(async () => { vi.setSystemTime(Date.now() + 119_500); return new Response('ok'); });
        await dispatcherFor(store, { fetchImpl, deliveryConcurrency: 1, batchSize: 5 }).claimAndProcess();
        expect(fetchImpl).toHaveBeenCalledOnce();
        expect(await statuses(store, webhook.id)).toEqual(['pending', 'success']);
    });

    it('resends the signed payload across a 301 or 302 instead of a bodyless GET', async () => {
        const store = createStore();
        for (const status of [301, 302]) {
            const webhook = await register(store);
            await queue(store, webhook.id, 0);
            const fetchImpl = vi.fn()
                .mockResolvedValueOnce(new Response(null, { status, headers: { location: 'https://receiver.example/hook/' } }))
                .mockResolvedValueOnce(new Response('ok'));
            await dispatcherFor(store, { fetchImpl }).claimAndProcess();
            expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', body: '{"ok":true}' });
        }
    });

    it('delivers over a real connection through a redirect to a receiver that never ends its response', async () => {
        const received: { method?: string; body: string; signature: unknown }[] = [];
        const server = createServer((request, response) => {
            if (request.url === '/old') return void response.writeHead(302, { location: '/new' }).end();
            let body = '';
            request.on('data', chunk => { body += chunk; }).on('end', () => {
                received.push({ method: request.method, body, signature: request.headers['x-or3-signature'] });
                response.writeHead(200).write('partial');
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const store = createStore();
            const webhook = await register(store, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/old` });
            await queue(store, webhook.id, 0);
            const dispatcher = dispatcherFor(store, { deliveryTimeoutMs: 300 });
            await dispatcher.claimAndProcess();
            dispatcher.stop();
            expect(received).toEqual([{ method: 'POST', body: '{"ok":true}', signature: expect.stringMatching(/^sha256=/) }]);
            expect(await store.getDeliveryLogs(webhook.id, 0)).toMatchObject([
                { status: 'success', http_status: 200, response_body: 'partial', attempt: 1 },
            ]);
        } finally {
            server.closeAllConnections();
            server.close();
        }
    });

    it('refuses a redirect that would drop an HTTPS webhook to plain HTTP', async () => {
        const store = createStore();
        const fetchImpl = vi.fn(async () => new Response(null, { status: 307, headers: { location: 'http://receiver.example/hook' } }));
        const result = await dispatcherFor(store, { fetchImpl }).sendTestPing(await register(store), 'whs_secret');
        expect(fetchImpl).toHaveBeenCalledOnce();
        expect(result).toMatchObject({ success: false, error: 'Webhook URL must use HTTPS' });
    });

    it('accepts a 2xx whose response body never finishes', async () => {
        const store = createStore();
        const result = await dispatcherFor(store, { deliveryTimeoutMs: 30, fetchImpl: async () => new Response(new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode('partial')); },
        }), { status: 202 }) }).sendTestPing(await register(store), 'whs_secret');
        expect(result).toMatchObject({ success: true, statusCode: 202, error: null });
    });

    it('applies the delivery timeout to DNS resolution', async () => {
        const store = createStore();
        const fetchImpl = vi.fn(async () => new Response('ok'));
        const result = await Promise.race([
            dispatcherFor(store, { deliveryTimeoutMs: 30, blockPrivateIps: true, fetchImpl, urlResolver: () => new Promise(() => {}) })
                .sendTestPing(await register(store), 'whs_secret'),
            new Promise(resolve => setTimeout(() => resolve('hung'), 500)),
        ]);
        expect(result).toMatchObject({ success: false, statusCode: null, error: 'Webhook delivery timed out after 30ms' });
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('leaves an unchanged health value, and its updated time, alone', async () => {
        const store = createStore();
        const webhook = await register(store);
        for (let i = 0; i < 4; i++) await queue(store, webhook.id, i);
        const updateHealth = vi.spyOn(store, 'updateWebhookHealth');
        await dispatcherFor(store, { deliveryConcurrency: 1, fetchImpl: async () => new Response('ok') }).claimAndProcess();
        expect(updateHealth.mock.calls).toEqual([[webhook.id, 'healthy']]);
    });

    it('never turns a failed notification webhook into another notification', async () => {
        const store = createStore();
        const webhook = await register(store, { events: ['notification.created'] });
        const emitWebhookDeliveryFailed = vi.fn(async () => null);
        registerNotificationEmitter('webhook-reliability', {
            emitBackgroundJobComplete: async () => null, emitBackgroundJobError: async () => null, emitWebhookDeliveryFailed,
        });
        await queue(store, webhook.id, 0, { event_type: 'notification.created', attempt: 6,
            request_payload: JSON.stringify({ workspace_id: 'ws-1', data: { user_id: 'user-1' } }) });
        await dispatcherFor(store, { fetchImpl: async () => new Response('no', { status: 500 }) }).claimAndProcess();
        expect(await statuses(store, webhook.id)).toEqual(['failed']);
        expect(emitWebhookDeliveryFailed).not.toHaveBeenCalled();
    });

    it('recovers stale claims and pending work as soon as it starts', async () => {
        const store = createStore();
        const webhook = await register(store);
        await queue(store, webhook.id, 0, { status: 'in_flight', claimed_by: 'crashed', claimed_at: Date.now() - 10 * 60_000 });
        const dispatcher = dispatcherFor(store, { fetchImpl: async () => new Response('ok') });
        dispatcher.start();
        try { await vi.waitFor(async () => expect(await statuses(store, webhook.id)).toEqual(['success']), { timeout: 900 }); }
        finally { dispatcher.stop(); }
    });
});
