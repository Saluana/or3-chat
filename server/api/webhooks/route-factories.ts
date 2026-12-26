import { createError, defineEventHandler, getQuery, type H3Event } from 'h3';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { z } from 'zod';
import { canReceiveWebhookPayload } from '../../utils/webhooks/payload';
import {
    buildWebhookTestPingPayload,
    recalculateWebhookHealth,
} from '../../utils/webhooks/dispatcher';
import type {
    WebhookDeliveryLog,
    WebhookRegistration,
    WebhookStore,
} from '../../utils/webhooks/store/types';

import { checkWebhookRateLimit, resetWebhookRateLimits } from '../../utils/webhooks/rate-limit';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import {
    createWebhookRouteDispatcher, getWebhookRuntimeSettings, requireWebhookId, requireWebhookSigningSecret,
    resolveWebhookLogSince, serializeWebhook,
} from './_helpers';

interface RouteContext {
    store: WebhookStore;
}

// Each surface supplies its own authorization and ownership lookup. The
// request limits, delivery logging and response redaction are shared.
interface WebhookScope<T extends RouteContext> {
    resolveContext: (event: H3Event, options?: { mutation: true }) => Promise<T>;
    resolveWebhook: (context: T, webhookId: string) => Promise<WebhookRegistration>;
    afterMutation?: () => Promise<void>;
}

const MAX_LISTED_DELIVERIES = 100;

const ToggleBodySchema = z.object({
    enabled: z.boolean().optional(),
});

export function createWebhookToggleHandler<TContext extends RouteContext>(
    scope: WebhookScope<TContext>
) {
    return defineEventHandler(async (event) => {
        const context = await scope.resolveContext(event, { mutation: true });
        const body = ToggleBodySchema.safeParse((await readLimitedJsonBody(event)) ?? {});
        if (!body.success) {
            throw createError({
                statusCode: 400,
                statusMessage: 'Invalid request',
            });
        }

        const webhookId = requireWebhookId(event);
        const existing = await scope.resolveWebhook(context, webhookId);

        const updated = await context.store.updateWebhook(webhookId, {
            enabled: body.data.enabled ?? !existing.enabled,
        });

        await scope.afterMutation?.();

        return {
            webhook: serializeWebhook(updated),
        };
    });
}

export function createWebhookDeleteHandler<TContext extends RouteContext>(
    scope: WebhookScope<TContext>
) {
    return defineEventHandler(async (event) => {
        const context = await scope.resolveContext(event, { mutation: true });
        const webhookId = requireWebhookId(event);

        const webhook = await scope.resolveWebhook(context, webhookId);
        await context.store.cancelDeliveriesByWebhook(webhook.id);
        await context.store.deleteWebhook(webhookId);
        resetWebhookRateLimits(webhookId);
        await scope.afterMutation?.();

        return {
            ok: true,
        };
    });
}

/**
 * Newest first. Stores cannot limit this query, so look back in growing steps
 * instead of loading every payload a busy webhook sent during retention.
 */
async function listRecentDeliveryLogs(
    store: WebhookStore,
    webhook: WebhookRegistration,
    since: number
): Promise<WebhookDeliveryLog[]> {
    for (let lookBackMs = 5 * 60 * 1000; ; lookBackMs *= 6) {
        const from = Math.max(since, Date.now() - lookBackMs);
        const logs = (await store.getDeliveryLogs(webhook.id, from))
            .filter(log => canReceiveWebhookPayload(webhook, log.event_type, log.request_payload));
        if (logs.length >= MAX_LISTED_DELIVERIES || from === since) return logs.slice(0, MAX_LISTED_DELIVERIES);
    }
}

export function createWebhookLogsHandler<TContext extends RouteContext>(
    scope: WebhookScope<TContext>
) {
    return defineEventHandler(async (event) => {
        const context = await scope.resolveContext(event);
        const webhookId = requireWebhookId(event);
        const webhook = await scope.resolveWebhook(context, webhookId);

        return {
            logs: await listRecentDeliveryLogs(
                context.store,
                webhook,
                resolveWebhookLogSince(getQuery(event).since)
            ),
        };
    });
}

export function createWebhookTestHandler<TContext extends RouteContext>(
    scope: WebhookScope<TContext>
) {
    return defineEventHandler(async (event) => {
        const context = await scope.resolveContext(event, { mutation: true });
        const webhookId = requireWebhookId(event);
        const webhook = await scope.resolveWebhook(context, webhookId);
        const signingSecret = requireWebhookSigningSecret(webhook);
        const admission = checkWebhookRateLimit(webhook.id, getWebhookRuntimeSettings().rateLimitPerMinute);
        enforceRateLimit(event, { ...admission, retryAfterMs: admission.resetAt - Date.now() });
        const payload = buildWebhookTestPingPayload(webhook);
        const requestPayload = JSON.stringify(payload);

        const log = await context.store.createDeliveryLog({
            webhook_id: webhook.id,
            event_id: payload.event_id,
            event_type: payload.event,
            attempt: 1,
            status: 'in_flight',
            claimed_by: 'manual:test',
            claimed_at: Date.now(),
            http_status: null,
            error_message: null,
            request_payload: requestPayload,
            response_body: null,
            duration_ms: null,
            next_retry_at: null,
            created_at: Date.now(),
        });

        const dispatcher = createWebhookRouteDispatcher(context.store);

        try {
            const result = await dispatcher.sendTestPing(
                webhook,
                signingSecret,
                payload
            );

            await context.store.updateDeliveryLog(log.id, {
                status: result.success ? 'success' : 'failed',
                http_status: result.statusCode,
                error_message: result.error,
                response_body: result.responseBody,
                duration_ms: result.durationMs,
                next_retry_at: null,
            });
            await recalculateWebhookHealth(context.store, webhook.id);

            return result;
        } finally {
            dispatcher.stop();
        }
    });
}
