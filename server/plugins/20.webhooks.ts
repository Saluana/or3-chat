import { getShutdownRuntime } from '../utils/shutdown/runtime';
import { randomUUID } from 'node:crypto';
import type { NitroApp } from 'nitropack';
import { defineNitroPlugin } from 'nitropack/runtime';
import { useRuntimeConfig } from '#imports';
import { createWebhookDispatcher } from '../utils/webhooks/dispatcher';
import { createWebhookEventBridge } from '../utils/webhooks/event-bridge';
import { isWebhooksEnabled } from '../utils/webhooks/is-webhooks-enabled';
import {
    getActiveWebhookRuntime,
    setActiveWebhookRuntime,
    stopActiveWebhookRuntime,
    type ActiveWebhookRuntime,
} from '../utils/webhooks/runtime';
import { resolveConfiguredWebhookStore } from '../utils/webhooks/store/resolve-store';

const ONE_HOUR_MS = 60 * 60 * 1000;

function resolveEncryptionKey(): string | null {
    const config = useRuntimeConfig();
    const encryptionKey =
        (config.webhooks as { encryptionKey?: unknown } | undefined)?.encryptionKey;

    return typeof encryptionKey === 'string' && encryptionKey.trim().length > 0
        ? encryptionKey
        : null;
}

export function startWebhookRuntime(
    nitroApp: NitroApp
): ActiveWebhookRuntime | null {
    const { controller } = getShutdownRuntime();
    if (controller.validationOnly() || !isWebhooksEnabled()) {
        return null;
    }

    const config = useRuntimeConfig();
    const encryptionKey = resolveEncryptionKey();
    if (!encryptionKey) {
        console.warn(
            '[webhooks] Webhooks enabled but no encryption key is configured; skipping runtime startup'
        );
        return null;
    }

    const store = resolveConfiguredWebhookStore(config);
    if (!store) {
        console.warn(
            '[webhooks] No webhook store is configured for the active sync provider; skipping runtime startup'
        );
        return null;
    }

    const maxRetryHours = Math.max(1, Number(config.webhooks.maxRetryHours));
    const logRetentionHours = Math.max(1, Number(config.webhooks.logRetentionHours));
    if (logRetentionHours < maxRetryHours) {
        console.warn(
            `[webhooks] Log retention (${logRetentionHours}h) limits the configured retry window (${maxRetryHours}h). Deliveries will fail if the next retry would exceed retention.`
        );
    }

    const workerId = randomUUID();
    const dispatcher = createWebhookDispatcher(
        store,
        {
            rateLimitPerMinute: Number(config.webhooks.rateLimitPerMinute),
            deliveryTimeoutMs: Number(config.webhooks.deliveryTimeoutMs),
            blockPrivateIps: config.webhooks.blockPrivateIps !== false,
            requireHttps: Boolean(config.security.forceHttps),
            encryptionKey,
            maxRetryHours,
            logRetentionHours,
            canStartWork: () => controller.canStartWork(),
            trackWork: work => controller.track(work),
        },
        workerId
    );
    const bridge = createWebhookEventBridge(store, dispatcher, nitroApp);

    const hourlyCleanup = setInterval(() => {
        const cutoff = Date.now() - logRetentionHours * ONE_HOUR_MS;
        void store.purgeExpiredLogs(cutoff).catch(error => console.warn('[webhooks] Log cleanup failed', error));
    }, ONE_HOUR_MS);
    hourlyCleanup.unref();

    let stopped = false;
    const runtime: ActiveWebhookRuntime = {
        nitroApp,
        store,
        dispatcher,
        bridge,
        workerId,
        stop() {
            if (stopped) {
                return;
            }

            stopped = true;
            clearInterval(hourlyCleanup);
            bridge.stop();
            dispatcher.stop();

            if (getActiveWebhookRuntime() === runtime) {
                setActiveWebhookRuntime(null);
            }
        },
    };

    bridge.start();
    dispatcher.start();

    return runtime;
}

// Nitro does not wait for async plugins. Events emitted before the runtime is
// active are lost, so start it synchronously and recover old work afterwards.
export default defineNitroPlugin((nitroApp) => {
    stopActiveWebhookRuntime();

    const runtime = startWebhookRuntime(nitroApp);
    if (!runtime) {
        return;
    }

    setActiveWebhookRuntime(runtime);
    nitroApp.hooks.hook('close', () => {
        runtime.stop();
    });
});
