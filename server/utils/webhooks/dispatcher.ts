import { policyNumber } from '../../../shared/config/operator-policy';
import { assertUserOpen, isAccountClosed } from '../account-deletion/registry';
import { webhookHasCurrentAccess } from './membership';
import { randomUUID } from 'node:crypto';
import { useRuntimeConfig } from '#imports';
import { fetch as undiciFetch } from 'undici';
import { decryptSecret } from './crypto';
import { buildWebhookPayload, canReceiveWebhookPayload } from './payload';
import { checkWebhookRateLimit } from './rate-limit';
import { buildDeliveryHeaders, signPayload } from './signing';
import { createSsrfSafeAgent } from './ssrf-safe-agent';
import { validateWebhookUrl } from './url-validator';
import type { WebhookUrlResolver } from './url-validator';
import { resolveWebhookStoreProviderId } from './store/resolve-store';
import type { WebhookDeliveryLog, WebhookHealth, WebhookStore } from './store/types';
import type { WebhookPayload } from '../../../shared/webhooks/payload';
import type { WebhookRegistration } from './store/types';
import { getNotificationEmitter } from '../notifications/registry';

export const RETRY_DELAYS = [
    0,
    30_000,
    120_000,
    600_000,
    1_800_000,
    3_600_000,
] as const;

const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_REAPER_INTERVAL_MS = 60_000;
const STALE_IN_FLIGHT_MS = 2 * 60 * 1000;
const MAX_RESPONSE_BODY_BYTES = 4 * 1024;
const MAX_REDIRECTS = 5;

async function readResponsePrefix(response: Response, signal: AbortSignal): Promise<string | null> {
    if (!response.body) return null;
    const reader = response.body.getReader();
    const prefix = new Uint8Array(MAX_RESPONSE_BODY_BYTES);
    let length = 0;
    // The status line already decided the outcome. A body that stalls or breaks
    // only shortens the diagnostic prefix.
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        while (length < prefix.length) {
            const { done, value } = await reader.read();
            if (done) break;
            const bytes = value.subarray(0, prefix.length - length);
            prefix.set(bytes, length);
            length += bytes.length;
        }
        if (length === prefix.length) await reader.cancel();
    } catch {
        /* keep the bytes that arrived */
    } finally {
        signal.removeEventListener('abort', cancel);
        reader.releaseLock();
    }
    // Streaming decode drops an incomplete trailing UTF-8 sequence at the cap.
    return length ? new TextDecoder().decode(prefix.subarray(0, length), { stream: true }) : null;
}

export interface WebhookDeliveryJob {
    webhookId: string;
    eventType: string;
    eventId: string;
    payload: WebhookPayload<unknown> | Record<string, unknown>;
}

export interface TestPingResult {
    success: boolean;
    statusCode: number | null;
    durationMs: number;
    error: string | null;
    responseBody: string | null;
}

type DispatchingFetch = (
    input: string,
    init: RequestInit & { dispatcher?: unknown }
) => Promise<Response>;

export interface WebhookDispatcherConfig {
    rateLimitPerMinute: number;
    deliveryTimeoutMs: number;
    blockPrivateIps: boolean;
    requireHttps?: boolean;
    encryptionKey: string;
    maxRetryHours: number;
    logRetentionHours?: number;
    batchSize?: number;
    pollIntervalMs?: number;
    reaperIntervalMs?: number;
    deliveryConcurrency?: number;
    fetchImpl?: DispatchingFetch;
    /** Host admission. False while the server drains for a restart or shutdown. */
    canStartWork?: () => boolean;
    /** Lets the host wait for a running batch before it exits. */
    trackWork?: (work: Promise<void>) => Promise<void>;
    /** Test-only DNS injection; production uses the system resolver. */
    urlResolver?: WebhookUrlResolver;
}

export interface WebhookDispatcher {
    enqueue(job: WebhookDeliveryJob): Promise<void>;
    claimAndProcess(): Promise<void>;
    sendTestPing(
        webhook: WebhookRegistration,
        signingSecret: string,
        payload?: WebhookPayload<{ ok: boolean; test: true }>
    ): Promise<TestPingResult>;
    start(): void;
    stop(): void;
}

type DeliveryAttemptResult = {
    success: boolean;
    statusCode: number | null;
    durationMs: number;
    error: string | null;
    responseBody: string | null;
};

async function emitWebhookFailureNotification(
    webhook: WebhookRegistration,
    eventType: string,
    attempt: number,
    error: string | null
): Promise<void> {
    // A notification about a failed notification webhook would trigger that
    // same webhook, fail again and feed itself.
    if (!webhook.user_id || !webhook.workspace_id || eventType === 'notification.created') {
        return;
    }

    const emitter = getNotificationEmitter(resolveWebhookStoreProviderId(useRuntimeConfig()) ?? '');
    if (!emitter?.emitWebhookDeliveryFailed) {
        return;
    }

    await emitter.emitWebhookDeliveryFailed({
        webhookId: webhook.id,
        workspaceId: webhook.workspace_id,
        userId: webhook.user_id,
        eventType,
        attempt,
        error,
    });
}

export async function recalculateWebhookHealth(
    store: WebhookStore,
    webhookId: string
): Promise<void> {
    const lastThree = await store.getRecentTerminalDeliveries(webhookId, 3);
    const health: WebhookHealth = lastThree.some((log) => log.status === 'failed')
        ? 'failing'
        : lastThree.length === 3 ? 'healthy' : 'unknown';

    // Writing health also bumps the registration's updated_at.
    const webhook = await store.getWebhook(webhookId);
    if (webhook && webhook.health !== health) await store.updateWebhookHealth(webhookId, health);
}

export function buildWebhookTestPingPayload(
    webhook: Pick<WebhookRegistration, 'workspace_id' | 'user_id' | 'scope'>
): WebhookPayload<{ ok: boolean; test: true }> {
    return buildWebhookPayload({
        event: 'webhook.test',
        data: {
            ok: true,
            test: true,
        },
        workspaceId: webhook.workspace_id,
        userId: webhook.user_id,
        scope: webhook.scope,
    }) as WebhookPayload<{ ok: boolean; test: true }>;
}

export function createWebhookDispatcher(
    store: WebhookStore,
    config: WebhookDispatcherConfig,
    workerId: string = randomUUID()
): WebhookDispatcher {
    const batchSize = Math.max(1, Math.floor(config.batchSize ?? DEFAULT_BATCH_SIZE));
    const pollIntervalMs = Math.max(
        1000,
        Math.floor(config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    );
    const reaperIntervalMs = Math.max(
        1000,
        Math.floor(config.reaperIntervalMs ?? DEFAULT_REAPER_INTERVAL_MS)
    );
    const deliveryConcurrency = Math.max(
        1,
        Math.floor(config.deliveryConcurrency ?? policyNumber('integrations.webhooks.maxConcurrentDeliveries', 4))
    );
    const fetchImpl: DispatchingFetch =
        config.fetchImpl ??
        // The SSRF agent comes from the installed undici package. Node's global
        // fetch bundles its own undici and rejects that agent ("fetch failed").
        ((input, init) => undiciFetch(input, init as never) as unknown as Promise<Response>);
    const agent = createSsrfSafeAgent({
        blockPrivateIps: config.blockPrivateIps,
    });
    const deliveryTimeoutMs = Math.max(1, Math.floor(config.deliveryTimeoutMs));
    const retryHours = Math.max(1, config.maxRetryHours);
    const retentionHours = Math.max(1, config.logRetentionHours ?? retryHours);
    const retryWindowMs = Math.min(retryHours, retentionHours) * 60 * 60 * 1000;
    const limit = retentionHours < retryHours ? 'log retention deadline' : 'retry deadline';
    // Another worker may take a claim after this long.
    const staleClaimMs = Math.max(STALE_IN_FLIGHT_MS, 2 * deliveryTimeoutMs);
    // When to try a webhook again after its receiver did not answer. Trying it for
    // every queued event would hold up the other webhooks for a timeout each.
    const unreachableUntil = new Map<string, number>();
    let stopped = false;
    const canStartWork = () => !stopped && (config.canStartWork?.() ?? true);

    async function fetchWithValidatedRedirects(
        targetUrl: string,
        init: RequestInit & { dispatcher?: unknown; signal: AbortSignal },
        webhook: WebhookRegistration,
        retryDeadline: number
    ): Promise<Response> {
        let currentUrl = targetUrl;
        let currentInit = init;
        let requireHttps = config.requireHttps;

        for (let redirectCount = 0; ; redirectCount += 1) {
            const parsedUrl = await validateWebhookUrl(currentUrl, {
                requireHttps,
                blockPrivateIps: config.blockPrivateIps,
                resolver: config.urlResolver,
            });
            // DNS lookups cannot be cancelled and may answer after the deadline.
            init.signal.throwIfAborted();
            if (Date.now() > retryDeadline) throw new Error(`Webhook ${limit} passed before dispatch`);
            requireHttps ||= parsedUrl.protocol === 'https:';
            // DNS and each redirect yield control after membership checks.
            // Never start a new request for a user fenced in the meantime.
            if (webhook.scope === 'user' && webhook.user_id) assertUserOpen(webhook.user_id);
            const response = await fetchImpl(parsedUrl.toString(), {
                ...currentInit,
                redirect: 'manual',
            });

            if (![301, 302, 303, 307, 308].includes(response.status)) {
                return response;
            }

            const location = response.headers.get('location');
            if (!location) {
                return response;
            }

            if (redirectCount >= MAX_REDIRECTS) {
                await response.body?.cancel();
                throw new Error('Webhook redirect limit exceeded');
            }

            await response.body?.cancel();
            // Browsers turn a POST into a bodyless GET after 301 and 302. Doing so
            // here would record a delivery whose payload never arrived. Only 303
            // says the receiver already processed the original request.
            if (response.status === 303) {
                const headers = new Headers(currentInit.headers);
                for (const header of [
                    'content-encoding',
                    'content-language',
                    'content-length',
                    'content-location',
                    'content-type',
                ]) {
                    headers.delete(header);
                }
                currentInit = {
                    ...currentInit,
                    method: 'GET',
                    body: undefined,
                    headers,
                };
            }

            try {
                currentUrl = new URL(location, parsedUrl).toString();
            } catch {
                throw new Error('Webhook redirect target is invalid');
            }
        }
    }

    let processInterval: ReturnType<typeof setInterval> | null = null;
    let reaperInterval: ReturnType<typeof setInterval> | null = null;
    let processing = false;

    async function deliver(
        webhook: WebhookRegistration,
        body: string,
        signingSecret: string,
        eventType: string,
        eventId: string,
        retryDeadline = Infinity
    ): Promise<DeliveryAttemptResult> {
        const timestamp = Math.floor(Date.now() / 1000);
        const signature = signPayload(body, signingSecret, timestamp);
        const headers = buildDeliveryHeaders(eventType, eventId, signature, timestamp);
        const controller = new AbortController();
        const startedAt = Date.now();
        const timedOut = new Promise<never>((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(
                new Error(`Webhook delivery timed out after ${deliveryTimeoutMs}ms`)
            ), { once: true });
        });
        const timeout = setTimeout(() => controller.abort(), deliveryTimeoutMs);

        try {
            const response = await Promise.race([fetchWithValidatedRedirects(webhook.url, {
                method: 'POST',
                headers,
                body,
                signal: controller.signal,
                dispatcher: agent as never,
            }, webhook, retryDeadline), timedOut]);

            const success = response.status >= 200 && response.status < 300;
            return {
                success,
                statusCode: response.status,
                responseBody: await readResponsePrefix(response, controller.signal),
                durationMs: Date.now() - startedAt,
                error: success ? null : `Webhook delivery failed with HTTP ${response.status}`,
            };
        } catch (error) {
            return {
                success: false,
                statusCode: null,
                durationMs: Date.now() - startedAt,
                error: error instanceof Error ? error.message : 'Webhook delivery failed',
                responseBody: null,
            };
        } finally {
            clearTimeout(timeout);
        }
    }

    /** Return a claimed delivery to the queue without charging an attempt. */
    function defer(log: WebhookDeliveryLog, nextRetryAt: number, reason?: string): Promise<void> {
        return store.updateDeliveryLog(log.id, {
            status: 'pending',
            next_retry_at: nextRetryAt,
            ...(reason ? { error_message: reason } : {}),
        });
    }

    async function processClaimedDelivery(
        log: WebhookDeliveryLog,
        startBefore: number
    ): Promise<void> {
        const retryDeadline = log.created_at + retryWindowMs;
        if ((!canStartWork() || Date.now() >= startBefore) && Date.now() <= retryDeadline) {
            return defer(log, Date.now());
        }

        const webhook = await store.getWebhook(log.webhook_id);
        // Closure atomically removes both the registration and its logs.
        // A pre-closure batch may still hold a claim for a now absent row.
        if (!webhook) return;
        if (
            !webhook.enabled ||
            !canReceiveWebhookPayload(webhook, log.event_type, log.request_payload) ||
            !await webhookHasCurrentAccess(store, webhook)
        ) {
            await store.updateDeliveryLog(log.id, {
                status: 'cancelled',
                next_retry_at: null,
            });
            return;
        }

        const fail = async (error: string | null, result?: DeliveryAttemptResult) => {
            await store.updateDeliveryLog(log.id, {
                status: 'failed',
                error_message: error,
                next_retry_at: null,
                ...(result && {
                    http_status: result.statusCode,
                    response_body: result.responseBody,
                    duration_ms: result.durationMs,
                }),
            });
            await recalculateWebhookHealth(store, webhook.id);
            await emitWebhookFailureNotification(webhook, log.event_type, log.attempt, error);
        };

        if (Date.now() > retryDeadline) return fail(`Webhook ${limit} passed before delivery`);

        const tryAgainAt = unreachableUntil.get(webhook.id) ?? 0;
        if (Date.now() < tryAgainAt) {
            if (tryAgainAt > retryDeadline) return fail(`Receiver unreachable; retry would exceed ${limit}`);
            return defer(log, tryAgainAt, 'Receiver unreachable; delivery deferred');
        }

        const admission = checkWebhookRateLimit(webhook.id, config.rateLimitPerMinute);
        if (!admission.allowed) {
            if (admission.resetAt > retryDeadline) return fail(`Rate limit exceeded; retry would exceed ${limit}`);
            return defer(log, admission.resetAt, 'Rate limit exceeded; delivery deferred');
        }

        let signingSecret: string;
        try {
            signingSecret = decryptSecret(
                webhook.signing_secret_enc,
                config.encryptionKey
            );
        } catch (error) {
            return fail(error instanceof Error ? error.message : 'Webhook secret decrypt failed');
        }

        const result = await deliver(
            webhook,
            log.request_payload,
            signingSecret,
            log.event_type,
            log.event_id,
            retryDeadline
        );

        if (webhook.scope === 'user' && webhook.user_id && isAccountClosed(webhook.user_id)) return;
        if (result.statusCode !== null) unreachableUntil.delete(webhook.id);
        if (result.success) {
            await store.updateDeliveryLog(log.id, {
                status: 'success',
                http_status: result.statusCode,
                error_message: null,
                response_body: result.responseBody,
                duration_ms: result.durationMs,
                next_retry_at: null,
            });
            await recalculateWebhookHealth(store, webhook.id);
            return;
        }

        if (result.statusCode === null) {
            // Work that expired during URL validation or was interrupted by
            // shutdown is no reason to defer other deliveries to this receiver.
            if (Date.now() > retryDeadline) return fail(`Webhook ${limit} passed during delivery`, result);
            if (stopped) return defer(log, Date.now());
            unreachableUntil.set(webhook.id, Date.now() + RETRY_DELAYS[1]);
        }

        const nextAttempt = log.attempt + 1;

        if (nextAttempt <= RETRY_DELAYS.length) {
            const delay =
                RETRY_DELAYS[nextAttempt - 1] ??
                RETRY_DELAYS[RETRY_DELAYS.length - 1]!;
            const nextRetryAt = Date.now() + delay;
            if (nextRetryAt <= retryDeadline) {
                await store.updateDeliveryLog(log.id, {
                    status: 'pending',
                    attempt: nextAttempt,
                    http_status: result.statusCode,
                    error_message: result.error,
                    response_body: result.responseBody,
                    duration_ms: result.durationMs,
                    next_retry_at: nextRetryAt,
                });
                return;
            }
            return fail(`${result.error}; next retry would exceed ${limit}`, result);
        }

        return fail(result.error, result);
    }

    /** Claims one batch and settles every row in it. Returns the number claimed. */
    async function processNextBatch(): Promise<number> {
        // A delivery started later could still be running when its claim goes stale.
        const startBefore = Date.now() + staleClaimMs - deliveryTimeoutMs;
        const claimed = await store.claimPendingDeliveries(workerId, batchSize);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(deliveryConcurrency, claimed.length) }, async () => {
            while (next < claimed.length) {
                const log = claimed[next++]!;
                try {
                    await processClaimedDelivery(log, startBefore);
                } catch (error) {
                    // The row stays claimed and is retried once the claim is stale.
                    console.warn('[webhooks] Delivery could not be processed', { webhookId: log.webhook_id, deliveryId: log.id,
                        error: error instanceof Error ? error.message : String(error) });
                }
            }
        }));
        return claimed.length;
    }

    async function claimAndProcess(): Promise<void> {
        if (processing || !canStartWork()) return;
        processing = true;
        const work = (async () => {
            while (await processNextBatch() === batchSize && canStartWork()) { /* more work may be waiting */ }
        })().finally(() => { processing = false; });
        await (config.trackWork?.(work) ?? work);
    }

    const poll = () => {
        void claimAndProcess().catch(error => console.warn('[webhooks] Delivery poll failed', error));
    };
    const reapStaleClaims = () => store.resetStaleInFlightDeliveries(staleClaimMs)
        .catch(error => console.warn('[webhooks] Reaper failed', error));

    return {
        async enqueue(job) {
            const webhook = await store.getWebhook(job.webhookId);
            if (
                !webhook?.enabled ||
                !canReceiveWebhookPayload(webhook, job.eventType, job.payload) ||
                !await webhookHasCurrentAccess(store, webhook)
            ) return;
            await store.createDeliveryLog({
                webhook_id: job.webhookId,
                event_id: job.eventId,
                event_type: job.eventType,
                attempt: 1,
                status: 'pending',
                claimed_by: null,
                claimed_at: null,
                http_status: null,
                error_message: null,
                request_payload: JSON.stringify(job.payload),
                response_body: null,
                duration_ms: null,
                next_retry_at: Date.now(),
                created_at: Date.now(),
            });
        },

        claimAndProcess,

        async sendTestPing(
            webhook,
            signingSecret,
            payload = buildWebhookTestPingPayload(webhook)
        ) {

            return deliver(
                webhook,
                JSON.stringify(payload),
                signingSecret,
                payload.event,
                payload.event_id
            );
        },

        start() {
            if (processInterval) return;
            processInterval = setInterval(poll, pollIntervalMs);
            reaperInterval = setInterval(() => void reapStaleClaims(), reaperIntervalMs);
            // Recover work left by the previous process without holding up the caller.
            void reapStaleClaims().then(poll);
        },

        stop() {
            stopped = true;
            if (processInterval) {
                clearInterval(processInterval);
                processInterval = null;
            }
            if (reaperInterval) {
                clearInterval(reaperInterval);
                reaperInterval = null;
            }
            void (agent as unknown as { close?: () => Promise<void> }).close?.().catch(error => console.warn('[webhooks] Agent close failed', error));
        },
    };
}
