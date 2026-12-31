// A green run cannot report a file that no runner discovered. Inspect the
// assignments without importing tests, installing optional packages or running scripts.
import { globSync, readFileSync } from 'node:fs';
import { matchesGlob, relative, sep } from 'node:path';
import { createVitest } from 'vitest/node';

const root = process.cwd();
const posix = file => file.split(sep).join('/');
const owners = new Map();
const failures = [];
function assign(file, name) {
    const projects = owners.get(file) ?? [];
    projects.push(name);
    owners.set(file, projects);
}

// Billing has its own config. Discovery needs neither Stripe nor the test setup.
for (const config of ['vitest.config.ts', 'packages/hosted-billing/vitest.config.ts']) {
    const vitest = await createVitest({ config, watch: false, maxWorkers: 1 });
    try {
        const specs = await vitest.globTestSpecifications();
        for (const { moduleId, project } of specs) {
            assign(posix(relative(root, moduleId)), project.name);
        }
        for (const project of vitest.projects) {
            if (!specs.some(spec => spec.project === project)) failures.push(`${project.name}: no tests`);
        }
    } finally {
        await vitest.close();
    }
}

const exclude = ['**/node_modules/**', '**/dist/**'];
const hostRoute = 'iroh-web/test/host-route.mjs';
const packages = globSync([
    'packages/**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
    'packages/agent-link/' + hostRoute,
], { exclude }).map(posix);

// Match the explicit Node selectors and the directories searched by Bun.
// Check manifests as data only. Never invoke package scripts during discovery.
function scripts(dir) {
    return JSON.parse(readFileSync(`packages/${dir}/package.json`, 'utf8')).scripts;
}
function nodeSelector(command, pattern) {
    const args = command?.split(/\s+/) ?? [];
    return args.includes('node') && args.includes('--test') && args.includes(pattern);
}
function suite(dir, pattern, configured) {
    const selector = `packages/${dir}/${pattern}`;
    const files = packages.filter(file => matchesGlob(file, selector));
    if (!configured) failures.push(`${selector}: check the package test command`);
    if (!files.length) failures.push(`${selector}: no tests`);
    for (const file of files) assign(file, dir);
}

const connector = scripts('agent-connector');
for (const group of ['core', 'runtime', 'acp', 'channel', 'install']) {
    const pattern = `test/${group}/*.test.ts`;
    suite('agent-connector', pattern, connector.test.split(/\s*&&\s*/).includes(`npm run test:${group}`) &&
        nodeSelector(connector[`test:${group}`], pattern));
}
const link = scripts('agent-link');
suite('agent-link', 'test/*.test.ts', nodeSelector(link.test, 'test/*.test.ts'));
const iroh = 'iroh-web/test/*.test.mjs';
suite('agent-link', iroh, nodeSelector(link.test, iroh));
suite('agent-link', hostRoute, link.test.endsWith('&& node --experimental-test-module-mocks --test ' + hostRoute));
suite('create-or3-chat', 'test/*.test.mjs', nodeSelector(scripts('create-or3-chat').check, 'test/*.test.mjs'));
suite('openclaw-or3', 'test/**/*.test.js', scripts('openclaw-or3').test === 'node --test');
suite('marketplace-cli', 'test/**/*.test.{mjs,ts}', /^bun test .* \.\/test$/.test(scripts('marketplace-cli').test));
const cloud = scripts('or3-cloud');
suite('or3-cloud', 'test/**/*.test.ts', cloud.test === 'bun run build && bun run test:prepared' &&
    /^bun test( --[^ ]+)*$/.test(cloud['test:prepared']));
suite('or3-skills', 'tests/**/*.test.ts', scripts('or3-skills').test === 'bun test tests');
for (const template of ['minimal-v2', 'portable-v1']) {
    const dir = `plugin-sdk/templates/${template}`;
    suite(dir, '*.test.mjs', scripts(dir).test === 'bun test');
}

// Independent of Vitest's include rules. Playwright owns e2e, trusted builds
// opt in, and the WAL diagnostics require bun:sqlite.
const files = globSync('{app,server,shared,scripts,tests}/**/*.{test,spec}.ts', {
    exclude: [...exclude, 'tests/e2e/**', 'tests/plugin-runtime/first-party/**',
        'scripts/test/sqlite-wal-diagnostics.test.ts'],
}).map(posix);

for (const file of new Set([...files, ...packages, ...owners.keys()])) {
    const projects = owners.get(file) ?? [];
    const billing = file.startsWith('packages/hosted-billing/tests/');
    const expected = file.endsWith('.client.test.ts') ? 'billing-client' : 'billing-server';
    if (projects.length !== 1 || file.endsWith('.live.test.ts') !== (projects[0] === 'live') ||
        (billing && projects[0] !== expected)) {
        failures.push(`${file}: ${projects.join(', ') || 'no project'}`);
    }
}
if (!files.length || failures.length) {
    throw new Error('Expected one runner per test and exclusive live ownership.\n' +
        failures.sort().join('\n'));
}
console.log(`Verified unique test ownership for ${owners.size} files (${packages.length} in packages).`);
