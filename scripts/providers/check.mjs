// Typecheck the sibling provider together with the host, using the same Nuxt
// declarations, aliases and compiler as each of Chat's three projects.
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

const host = resolve(import.meta.dirname, '../..');
const provider = process.cwd();
const projects = {
    server: ['src/runtime/server/**/*.ts', 'test/**/*.ts'],
    node: ['src/module.ts'],
    app: ['src/runtime/components/**/*', 'src/runtime/plugins/**/*.ts'],
};
for (const [project, sources] of Object.entries(projects)) {
    const base = resolve(host, '.nuxt', 'tsconfig.' + project + '.json');
    const { compilerOptions: { paths }, include } = JSON.parse(readFileSync(base, 'utf8'));
    const config = resolve(host, '.nuxt', 'provider-' + randomUUID() + '.json');
    writeFileSync(config, JSON.stringify({
        extends: base,
        compilerOptions: {
            paths: {
                ...paths,
                'nitropack/runtime/*': ['../node_modules/nitropack/dist/runtime/*.d.ts'],
                '@nuxt/kit': ['../node_modules/@nuxt/kit/dist/index.d.mts'],
                vitest: ['../node_modules/vitest/dist/index.d.ts'],
                vue: ['../node_modules/vue'],
            },
            tsBuildInfoFile: './cache/typecheck/provider-' + project + '.tsbuildinfo',
        },
        include: [...include, ...sources.map(file => resolve(provider, file))],
    }));
    try {
        const cli = project === 'app' ? 'vue-tsc/bin/vue-tsc.js' : 'tsc7/bin/tsc';
        const result = spawnSync(process.execPath, [resolve(host, 'node_modules', cli), '--noEmit', '-p', config], {
            stdio: 'inherit', cwd: host, env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=6144' },
        });
        if (result.status !== 0) process.exitCode = 1;
    } finally {
        unlinkSync(config);
    }
}
