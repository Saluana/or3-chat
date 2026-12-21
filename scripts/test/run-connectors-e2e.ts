import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { startConnectorFixture } from '../../tests/e2e/fixtures/connectors-mcp';
import type { JSONReport } from '@playwright/test/reporter';

const output = process.env.CONNECTORS_OUTPUT ?? 'test-results/connectors-e2e';
const calendarOutput = process.env.CONNECTORS_CALENDAR_OUTPUT ?? 'test-results/connectors-calendar';
const modelOfferOutput = process.env.CONNECTORS_MODEL_OUTPUT ?? 'test-results/connectors-model-offer-2';
const reportPath = resolve(output, 'playwright.json');
const root = resolve('.output/public');
const fixtureKey = 'disposable-connectors-session-key';

function git(...args: string[]) {
    const result = Bun.spawnSync(['git', ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
}

const node = Bun.spawnSync(['node', '--version']).stdout.toString().trim();
const pinnedNode = (await readFile(new URL('../../.node-version', import.meta.url), 'utf8')).trim();
if (node !== `v${pinnedNode}`) throw new Error(`Use Node ${pinnedNode} (nvm use ${pinnedNode}) for connector qualification.`);

const commit = git('rev-parse', 'HEAD');
const dirty = Boolean(git('status', '--porcelain'));
let build: { id: string; builtAt: string; sha256: string } | undefined;
let report: JSONReport | undefined;
let failure: string | undefined;
await mkdir(output, { recursive: true });
await mkdir(calendarOutput, { recursive: true });
await mkdir(modelOfferOutput, { recursive: true });
await rm(reportPath, { force: true });

try {
    const generated = Bun.spawn(['bun', 'run', 'generate:static'], {
        stdout: 'inherit', stderr: 'inherit',
        env: { ...process.env, SSR_AUTH_ENABLED: 'false', OR3_USE_LOCAL_PACKAGES: 'false',
            OR3_SYNC_ENABLED: 'false', OR3_CLOUD_SYNC_ENABLED: 'false',
            OR3_STORAGE_ENABLED: 'false', OR3_CLOUD_STORAGE_ENABLED: 'false',
            OR3_BACKGROUND_STREAMING_ENABLED: 'false', OR3_HOSTED_BILLING_ENABLED: 'false',
            OPENROUTER_API_KEY: '', OR3_OPENROUTER_API_KEY: '', NUXT_OPENROUTER_API_KEY: '',
            OR3_OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1' },
    });
    if (await generated.exited) throw new Error('Static generation failed');

    const shell = Bun.file(resolve(root, 'index.html'));
    const serviceWorker = Bun.file(resolve(root, 'sw.js'));
    const digest = createHash('sha256').update(await shell.bytes());
    if (await serviceWorker.exists()) digest.update(await serviceWorker.bytes());
    const manifest = await Bun.file(resolve(root, '_nuxt/builds/latest.json')).json() as { id: string; timestamp: number };
    build = { id: manifest.id, builtAt: new Date(manifest.timestamp).toISOString(), sha256: digest.digest('hex') };

    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request) {
            if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
            const pathname = decodeURIComponent(new URL(request.url).pathname);
            const filePath = resolve(root, '.' + pathname);
            if (!filePath.startsWith(root + sep) && filePath !== root) return new Response(null, { status: 404 });
            for (const candidate of [Bun.file(filePath), Bun.file(resolve(filePath, 'index.html'))]) {
                if (await candidate.exists()) return new Response(request.method === 'HEAD' ? null : candidate, {
                    headers: { 'Content-Type': candidate.type },
                });
            }
            if (request.headers.get('accept')?.includes('text/html') && !pathname.startsWith('/api/'))
                return new Response(shell);
            return new Response(null, { status: 404 });
        },
    });
    const origin = server.url.origin;
    const fixtures = {
        open: startConnectorFixture({ origin }),
        unlabelled: startConnectorFixture({ origin, mode: 'unlabelled' }),
        'routing-notes': startConnectorFixture({ origin, mode: 'routing-catalog' }),
        'routing-other': startConnectorFixture({ origin, mode: 'unlabelled' }),
        calendar: startConnectorFixture({ origin, mode: 'calendar' }),
        'calendar-recovery': startConnectorFixture({ origin, mode: 'calendar', key: fixtureKey,
            alternateCalendarKey: fixtureKey + '-alternate' }),
        'calendar-privacy': startConnectorFixture({ origin, mode: 'calendar', key: fixtureKey }),
        'calendar-race': startConnectorFixture({ origin, mode: 'calendar' }),
        keyed: startConnectorFixture({ origin, key: fixtureKey }),
        incompatible: startConnectorFixture({ origin, mode: 'incompatible' }),
        outage: startConnectorFixture({ origin, mode: 'outage' }),
        instructions: startConnectorFixture({ origin, mode: 'instructions' }),
    };
    try {
        const urls = Object.fromEntries(Object.entries(fixtures).map(([name, fixture]) => [name, new URL('/mcp', fixture.url).href]));
        const playwright = Bun.spawn(['node', 'node_modules/@playwright/test/cli.js', 'test',
            'tests/e2e/connectors-static.spec.ts', '--workers=1', '--retries=0',
            '--reporter=line,json', '--output=' + output + '/browser', ...Bun.argv.slice(2)], {
            stdout: 'inherit', stderr: 'inherit',
            env: { ...process.env, PW_SKIP_WEB_SERVER: 'true', PW_PORT: String(server.port), OR3_RESTART_E2E: 'false',
                PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath,
                CONNECTORS_CALENDAR_OUTPUT: resolve(calendarOutput),
                CONNECTORS_E2E_FIXTURES: JSON.stringify(urls), CONNECTORS_E2E_KEY: fixtureKey },
        });
        const exit = await playwright.exited;
        report = JSON.parse(await readFile(reportPath, 'utf8')) as JSONReport;
        if (exit !== 0) throw new Error('Connector browser qualification failed');
    } finally {
        await Promise.all([server, ...Object.values(fixtures)].map(instance => instance.stop(true)));
    }
} catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(failure);
    process.exitCode = 1;
} finally {
    const journeys = report?.suites.flatMap(suite => suite.specs).flatMap(spec => spec.tests.map(test => {
        const result = test.results.at(-1);
        const attachment = result?.attachments.find(item => item.name === 'connector-observations');
        return {
            journey: spec.title, status: result?.status ?? 'not run',
            observations: attachment?.body ? JSON.parse(Buffer.from(attachment.body, 'base64').toString()) as unknown : undefined,
            artifacts: result?.attachments.filter(item => item.path).map(({ name, path }) => ({ name, path })),
            error: result?.error?.message?.replace(/\x1b\[[0-9;]*m/g, ''),
        };
    })) ?? [];
    const receipt = {
        command: 'bun run test:e2e:connectors', arguments: Bun.argv.slice(2), commit, dirty, node, build, status: failure ? 'failed' : 'passed',
        failure, journeys, runnerErrors: report?.errors,
    };
    await writeFile(resolve(output, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    await writeFile(resolve(calendarOutput, 'receipt.json'), JSON.stringify({
        ...receipt, journeys: journeys.filter(journey => journey.journey.startsWith('Calendar ·')),
    }, null, 2) + '\n');
    await writeFile(resolve(modelOfferOutput, 'receipt.json'), JSON.stringify({
        ...receipt, journeys: journeys.filter(journey => journey.journey.startsWith('Model offer ·')),
    }, null, 2) + '\n');
}
