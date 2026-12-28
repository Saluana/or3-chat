// Scope the shorter idle interval to this test's connector process.
import { registerHooks } from 'node:module';

registerHooks({
    load(url, context, next) {
        const result = next(url, context);
        if (!url.endsWith('/agent-link/src/contract/limits.ts')) return result;
        return {
            ...result,
            source: result.source.toString().replace('UNLOCK_MS = UNLOCK_MINUTES[0] * 60_000', 'UNLOCK_MS = 12_000'),
        };
    },
});
