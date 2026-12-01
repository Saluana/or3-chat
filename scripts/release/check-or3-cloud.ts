/**
 * OR3 Cloud release gate.
 *
 * Runs the reproducible code-level checks for the host and every supported
 * cloud provider package. Environment-specific staging checks remain in the
 * operations checklist because they require deployed credentials and data.
 */

import { resolve } from 'node:path';

type Gate = {
    label: string;
    cwd: string;
    script: string;
};

const root = resolve(import.meta.dir, '../..');
const workspace = resolve(root, '..');
const quick = process.argv.includes('--quick');

const providers = [
    'or3-provider-basic-auth',
    'or3-provider-sqlite',
    'or3-provider-fs',
    'or3-provider-s3',
    'or3-provider-clerk',
    'or3-provider-convex',
];

function gate(label: string, script: string, cwd = root): Gate {
    return { label, script, cwd };
}

const gates = [
    gate('Provider version manifest drift', 'provider-versions:check'),
    gate('Generated provider host contracts', 'provider-host-contracts:check'),
    gate('Provider compatibility matrix', 'test:cloud:provider-compatibility'),
    gate('Host type-check', 'type-check'),
    gate('Host tests', 'test'),
    gate('Cloud browser harnesses', 'test:e2e:cloud'),
    gate('Deterministic chat tool lifecycle', 'test:e2e:chat-tools'),
    gate('Authenticated Cloud chat tools', 'test:e2e:chat-tools:cloud'),
    gate('Populated workspace performance', 'performance:workspace:check'),
    gate('OR3 Cloud CLI bundle', 'or3-cloud:build'),
];

for (const provider of providers) {
    const cwd = resolve(workspace, provider);
    gates.push(
        gate(`${provider} package build`, 'build', cwd),
        gate(`${provider} type-check`, 'type-check', cwd),
        gate(`${provider} standalone type-check`, 'type-check:standalone', cwd),
        gate(`${provider} tests`, 'test', cwd),
    );
}

if (!quick) {
    gates.push(
        gate('SSR production build', 'build'),
        gate('SSR production asset budgets', 'performance:production-build:check'),
        gate('Static production build', 'generate:static'),
        gate('Static production asset budgets', 'performance:production-build:check'),
    );
}

const startedAt = Date.now();

for (const [index, gate] of gates.entries()) {
    const prefix = `[${index + 1}/${gates.length}]`;
    console.log(`\n${prefix} ${gate.label}`);

    const child = Bun.spawn(['bun', 'run', gate.script], {
        cwd: gate.cwd,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        env: process.env,
    });
    const exitCode = await child.exited;
    if (exitCode !== 0) {
        console.error(
            `\nRelease gate failed: ${gate.label} (exit ${exitCode}).`
        );
        process.exit(exitCode || 1);
    }
}

const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(
    `\nOR3 Cloud code release gate passed: ${gates.length}/${gates.length} checks in ${elapsedSeconds}s.`
);
if (quick) {
    console.log(
        'Quick mode skipped SSR and static production builds. Run without --quick before promotion.'
    );
}
