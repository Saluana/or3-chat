import { vi } from 'vitest';
import { testRuntimeConfig } from './setup';

// Only load Nuxt's test imports in suites that actually use them.
vi.mock('#imports', async (importOriginal) => ({
    ...await importOriginal<typeof import('#imports')>(),
    useRuntimeConfig: vi.fn(() => testRuntimeConfig.value),
}));
