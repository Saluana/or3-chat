import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createVitest, parseCLI } from 'vitest/node';
import { changedFiles, planChanges, relativeFile, resolveSelection, separateChecks, vitestArgs } from './test-selection.mjs';

const root = process.cwd();
const args = process.argv.slice(2);
if (args[0] === '--') args.shift();
const list = args.includes('--list');
if (list) args.splice(args.indexOf('--list'), 1);
const filesIndex = args.indexOf('--files');
let inputs;
if (filesIndex >= 0) {
    inputs = [];
    args.splice(filesIndex, 1);
    while (args[filesIndex] && !args[filesIndex].startsWith('-')) inputs.push(...args.splice(filesIndex, 1));
    if (!list || !inputs.length) throw new Error('Use --list --files <path...> to simulate changes.');
}

const { filter, options } = parseCLI(['vitest', list ? 'list' : 'run', ...args]);
if (options.help) {
    console.log('Use --list to preview changed tests, or --list --files <path...> to simulate changes.');
    process.exit(0);
}
if (inputs && (filter.length || options.changed !== undefined)) {
    throw new Error('Simulated changes cannot be combined with Vitest file filters or --changed.');
}
// Consume the optional base once. Forwarding --changed into a full fallback
// would let Vitest discard the very tests that prompted the fallback.
const since = typeof options.changed === 'string' ? options.changed : undefined;
const baseIndex = args.findIndex(arg => arg === '--changed' || arg.startsWith('--changed='));
if (baseIndex >= 0) args.splice(baseIndex, args[baseIndex] === '--changed' && since ? 2 : 1);

async function select(plan) {
    if (plan.mode !== 'direct' && plan.mode !== 'related') return plan;
    // Vitest's VCS provider exposes the dependencies for all non-live
    // projects together. Reuse its transforms for the related-test lookup
    // instead of starting a separate graph walk for every changed source.
    const dependencies = new Set();
    const vcsProvider = {
        async findChangedFiles({ resolver }) {
            for (const { file } of await resolver.getDependencies()) {
                dependencies.add(relativeFile(root, file));
            }
            return plan.sources.every(file => dependencies.has(file)) ? plan.sources : [];
        },
    };
    const ctx = await createVitest({
        run: true,
        watch: false,
        maxWorkers: 1,
        project: ['!live'],
        changed: plan.mode === 'related',
        experimental: { vcsProvider, recordDependencies: false },
    });
    try {
        const paths = specs => specs.map(spec => relativeFile(root, spec.moduleId));
        const discovered = paths(await ctx.globTestSpecifications());
        const related = plan.mode === 'related' ? paths(await ctx.getRelevantTestSpecifications()) : [];
        return resolveSelection(plan, discovered, related, dependencies);
    } finally {
        await ctx.close();
    }
}

const files = inputs ? inputs.map(file => relativeFile(root, file)) : changedFiles(root, since);
for (const check of separateChecks(files)) console.error(`[test:changed] Outside host Vitest: ${check}`);
const filtered = filter.length > 0;
const plan = await select(planChanges(files));
console.error(`[test:changed] ${files.length} input(s), ${plan.mode}: ${plan.reason}` +
    (filtered ? ' (within user filters)' : ''));
if (plan.mode === 'none') process.exit(0);

// Keep Vitest in charge of option validation, user filters, sharding,
// reporters, watch lifecycle and the process exit status.
const cli = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
const { passWithNoTests } = options;
const cliArgs = vitestArgs(plan, { list, args, filtered, since, passWithNoTests });
const result = spawnSync(process.execPath, [cli, ...cliArgs], {
    stdio: list ? ['inherit', 'pipe', 'inherit'] : 'inherit',
    encoding: 'utf8',
});
if (result.error) throw result.error;
if (list) {
    process.stdout.write(result.stdout);
    const output = result.status === 0 && typeof options.json === 'string'
        ? readFileSync(resolve(options.root ?? root, options.json), 'utf8') : result.stdout;
    if (result.status === 0 && (!output.trim() || /^\s*\[\s*\]\s*$/.test(output))) {
        console.error('[test:changed] No non-live tests matched the selection and filters.');
        if (!passWithNoTests) process.exitCode = 1;
    }
}
if (result.signal) console.error(`[test:changed] Vitest terminated by ${result.signal}`);
if (result.status !== 0) process.exitCode = result.status ?? 1;
