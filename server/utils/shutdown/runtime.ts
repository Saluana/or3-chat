import { randomUUID } from 'node:crypto';
import { createShutdownController } from './controller';

function createRuntime() {
    const controller = createShutdownController({
        validationOnly: process.env.OR3_CLOUD_UPDATE_VALIDATION === 'true',
        shutdownTimeoutMs: Math.min(15_000, Math.max(1_000, Number(process.env.OR3_SHUTDOWN_TIMEOUT_MS ?? (typeof useRuntimeConfig === 'function' ? useRuntimeConfig().shutdownTimeoutMs : undefined)) || 15_000)),
        async getBackgroundJobCount() {
            if (controller.validationOnly()) return 0;
            const store = await import('../background-jobs/store');
            if (!store.isBackgroundStreamingEnabled()) return 0;
            const provider = await store.getJobProvider();
            if (!provider.getShutdownBlockerCount) throw new Error('Background execution cannot be drained safely');
            // The controller tracks in-flight workers and recovery scans. Saved
            // delegation evidence can stay pending in a supporting durable store.
            return await provider.getShutdownBlockerCount({ allowPersistedDelegation: true });
        },
    });
    return { bootId: randomUUID(), controller };
}

const key = Symbol.for('or3.shutdown.runtime.v1');
const registry = globalThis as typeof globalThis & { [key]?: ReturnType<typeof createRuntime> };
/** Process/worker-owned state survives module reload without changing boot identity. */
export function getShutdownRuntime() { return registry[key] ??= createRuntime(); }
