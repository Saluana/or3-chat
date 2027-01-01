import * as h3 from 'h3';
import { vi } from 'vitest';
import type { RequestUsage } from '../../../../shared/chat/compaction';
import { clearAllJobs } from '../../../utils/background-jobs/providers/memory';
import { resetJobProvider } from '../../../utils/background-jobs/store';
import { resetJobViewersForTests } from '../../../utils/background-jobs/viewers';

vi.mock('#imports', () => ({
    useRuntimeConfig: () =>
        (globalThis as unknown as { useRuntimeConfig: () => unknown }).useRuntimeConfig(),
}));

export function resetMemoryJobs() {
    resetJobViewersForTests();
    clearAllJobs();
    resetJobProvider();
}

export function installJobRuntime(options: { jobTimeoutMs?: number } = {}) {
    for (const name of [
        'defineEventHandler', 'getRouterParam', 'getQuery', 'setHeader',
        'setResponseStatus', 'sendStream', 'readBody',
    ] as const) vi.stubGlobal(name, h3[name]);
    vi.stubGlobal('useRuntimeConfig', () => ({
        auth: { enabled: true },
        sync: { provider: 'sqlite' },
        security: { proxy: {}, allowedOrigins: [] },
        backgroundJobs: { storageProvider: 'memory', ...options },
    }));
}

export function jobUsage(model: string): RequestUsage {
    return {
        prompt_tokens: 42, completion_tokens: 7, model,
        request_id: 'request-1', iteration: 0, measured_at: 1,
        prefix_message_count: 1, prefix_hash: 'prefix', configuration_hash: 'config',
        input_estimate_tokens: 40,
    };
}

// Load only the requested handlers, after Nuxt globals and each suite's own
// session and membership fixtures are installed. Keep real H3 routing and SSE.
type JobRoute = 'status' | 'stream' | 'abort' | 'admission' | 'admission-abort';

export async function jobRoutes(...routes: JobRoute[]) {
    const router = h3.createRouter();
    for (const route of routes) {
        switch (route) {
            case 'status':
                router.get('/api/jobs/:id/status', (await import('../[id]/status.get')).default);
                break;
            case 'stream':
                router.get('/api/jobs/:id/stream', (await import('../[id]/stream.get')).default);
                break;
            case 'abort':
                router.post('/api/jobs/:id/abort', (await import('../[id]/abort.post')).default);
                break;
            case 'admission':
                router.get('/api/jobs/admission/:admissionId', (await import('../admission/[admissionId].get')).default);
                break;
            case 'admission-abort':
                router.post('/api/jobs/admission-abort', (await import('../admission-abort.post')).default);
                break;
        }
    }
    return h3.toWebHandler(h3.createApp().use(router));
}
