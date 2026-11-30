import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startConnectorFixture } from '../../tests/e2e/fixtures/connectors-mcp';
const origin = process.env.CONNECTORS_APP_ORIGIN ?? 'http://127.0.0.1:3215';
const cli = process.env.PLAYWRIGHT_CLI ?? 'playwright-cli';
const args = [cli, '-s=or3-connectors-core-smoke'];
const cwd = resolve(process.env.CONNECTORS_RECEIPTS ?? 'test-results/connectors-core-smoke');
await mkdir(cwd, { recursive: true });
const requests: unknown[] = [];
const paths: string[] = [];
const fixtureModel = { id: 'fixture/proxy-credit', canonical_slug: 'fixture/proxy-credit', name: 'Credit fixture',
    created: 0, context_length: 100_000, default_parameters: null, per_request_limits: null,
    supported_voices: null, endpoints: ['/api/v1/chat/completions'], links: { details: 'https://example.test/' }, pricing: { prompt: '0.000001', completion: '0.000001' },
    architecture: { input_modalities: ['text'], output_modalities: ['text'], modality: 'text->text' },
    top_provider: { context_length: 100_000, max_completion_tokens: 4096, is_moderated: false }, supported_parameters: ['tools'] };
const provider = Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.CONNECTORS_PROVIDER_PORT ?? 3217), async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/requests') return Response.json({ requests, paths });
    paths.push(path);
    if (path === '/api/v1/models') return Response.json({ data: [fixtureModel], total_count: 1, links: { next: null } });
    if (path !== '/api/v1/chat/completions') return new Response(null, { status: 404 });
    const body = await request.json() as { max_tokens?: number };
    requests.push(body);
    if (body.max_tokens === 4096) return Response.json({ error: { code: 402, message:
        'This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford 2048.' } }, { status: 402 });
    return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
} });
const fixtures = {
    normal: startConnectorFixture({ origin }),
    auth: startConnectorFixture({ origin, mode: 'call-key', key: 'fixture~+section/part=' }),
};
async function run(...command: string[]) {
    const process = Bun.spawn([...args, ...command], { cwd, stdout: 'inherit', stderr: 'inherit' });
    if (await process.exited) throw new Error('Playwright failed: ' + command[0]);
}
try {
    const urls = Object.fromEntries(Object.entries(fixtures).map(([mode, fixture]) => [mode, new URL('/mcp', fixture.url).href]));
    await run('open', 'about:blank');
    const file = cwd + '/browser-run.generated.js';
    const source = await Bun.file(import.meta.dir + '/fixtures/connectors-core-browser.js').text();
    await Bun.write(file, 'async page => (' + source.trim() + ')(page, ' + JSON.stringify({ origin, urls, provider: provider.url.origin }) + ')');
    const browser = Bun.spawn([...args, 'run-code', '--filename=' + file], {
        cwd, stdout: 'pipe', stderr: 'inherit',
    });
    const output = await new Response(browser.stdout).text();
    console.log(output);
    const receipt = /^### Result\n(.*)/m.exec(output)?.[1];
    if (receipt) await Bun.write(cwd + '/browser.json', receipt + '\n');
    await Bun.write(cwd + '/provider.json', JSON.stringify({ requests, paths }, null, 2) + '\n');
    if (await browser.exited || !receipt || JSON.parse(receipt).status !== 'passed')
        throw new Error('Chromium regression check failed');
} finally {
    await run('close').catch(() => {});
    await Bun.file(cwd + '/browser-run.generated.js').delete().catch(() => {});
    await Promise.all([provider, ...Object.values(fixtures)].map(fixture => fixture.stop(true)));
}
