// Opt in with OR3_TEST_PLUGIN_ROOT=/path/to/trusted/checkouts bun run vitest run --config vitest.first-party.config.ts
import { resolve } from 'node:path';
import config, { appSetup } from './vitest.config.ts';

const root = process.env.OR3_TEST_PLUGIN_ROOT;
if (!root) throw new Error('Set OR3_TEST_PLUGIN_ROOT to a trusted first-party checkout directory.');
const plugins = ['tasks', 'tactics', 'workflows', 'external-agents'];
if (process.env.OR3_TEST_WORKFLOWS_PROJECTS === '1') plugins.push('workflows-projects');

export default {
    ...config,
    resolve: {
        ...config.resolve,
        dedupe: [...(config.resolve?.dedupe ?? []), 'or3-scroll', '@vueuse/core'],
    },
    server: {
        fs: {
            allow: [process.cwd(), ...plugins.map((name) => resolve(root, 'or3-plugin-' + name))],
        },
    },
    test: {
        ...config.test,
        setupFiles: appSetup,
        maxWorkers: 1,
        projects: [
            {
                extends: true,
                test: {
                    name: 'first-party-plugins',
                    environment: 'jsdom',
                    include: [
                        'tests/unit/plugin-v1-runtime.test.ts',
                        'tests/plugin-runtime/first-party/*.test.ts',
                    ],
                },
            },
        ],
    },
};
