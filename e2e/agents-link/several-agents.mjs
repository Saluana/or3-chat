/**
 * Several agents from one real OpenClaw, through the real plugin, connector and web app. OpenClaw gets a
 * home, settings and port of its own, and its model is a pretend one on this computer.
 *
 * node e2e/agents-link/several-agents.mjs /path/to/openclaw.mjs output
 * Port 3000 must be free, since the connector only answers its own page there.
 */
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { env, launch, siteStack, stopAll, until } from './stack.mjs';

process.umask(0o077);
const [, , openclaw, output] = process.argv;
assert.ok(output, 'Usage: see the top of this file');
const out = resolve(output);
mkdirSync(out, { recursive: true });
const root = resolve(import.meta.dirname, '../..');
const dir = mkdtempSync('/private/tmp/or3-several-');
const home = join(dir, 'home');
const state = join(home, '.openclaw');
const bin = join(dir, 'bin');
const servers = [];
let browser;
const began = performance.now();
const pass = (name) => console.log(`ok ${name} (${Math.round(performance.now() - began)} ms)`);

async function listen(handler) {
    const server = createServer(handler).listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
    return server.address().port;
}
/** Answers with the name of the model it was asked for, and each agent has its own. */
async function model(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method === 'GET') return void response.end('{"data":[]}');
    const asked = JSON.parse(Buffer.concat(chunks));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => response.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk',
        created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    send({ role: 'assistant', content: 'Hello from ' + asked.model });
    send({}, 'stop');
    response.end('data: [DONE]\n\n');
}

const NAMES = { main: 'Fern', research: 'Research', kitchen: 'Kitchen helper', writer: 'Writer' };
const agents = (names) => Object.entries(names).map(([id, name]) => {
    const workspace = join(state, 'workspace-' + id);
    mkdirSync(workspace, { recursive: true });
    if (id === 'research') writeFileSync(join(workspace, 'face.png'), readFileSync(join(root, 'public/logos/app-icon-192.png')));
    return { id, workspace, model: 'fake/' + id, identity: { name, ...(id === 'research' && { avatar: 'face.png' }) } };
});

try {
    mkdirSync(state, { recursive: true });
    mkdirSync(bin);
    const modelPort = await listen(model);
    const gatewayPort = await listen(() => {});
    await new Promise((done) => servers.pop().close(done));
    const config = join(state, 'openclaw.json');
    const settings = (names) => writeFileSync(config, JSON.stringify({
        gateway: { mode: 'local', port: gatewayPort, bind: 'loopback', auth: { mode: 'token', token: randomUUID() } },
        models: { providers: { fake: { baseUrl: `http://127.0.0.1:${modelPort}/v1`, api: 'openai-completions', apiKey: 'fake',
            models: [...Object.keys(NAMES), 'late'].map((id) => ({ id, name: id, input: ['text'], contextWindow: 128000, maxTokens: 4000 })) } } },
        agents: { defaults: { model: { primary: 'fake/main' }, skipBootstrap: true }, list: agents(names) },
        plugins: { allow: ['or3-runs'], load: { paths: [join(root, 'packages/openclaw-or3')] }, entries: { 'or3-runs': { enabled: true } } },
        channels: { or3: { enabled: true } },
        update: { checkOnStart: false },
    }));
    settings(NAMES);
    writeFileSync(join(bin, 'openclaw'), `#!/bin/sh\nexec "${process.execPath}" "${resolve(openclaw)}" "$@"\n`);
    chmodSync(join(bin, 'openclaw'), 0o700);
    const own = { ...env(home), TMPDIR: dir, OPENCLAW_DISABLE_BONJOUR: '1', OPENCLAW_NO_RESPAWN: '1' };
    own.PATH = bin + ':' + own.PATH;
    const startGateway = async () => {
        rmSync(join(state, 'or3-channel/peer.json'), { force: true });
        const gateway = launch(process.execPath, [resolve(openclaw), 'gateway', 'run', '--port', String(gatewayPort)], own, join(dir, 'gateway.log'));
        await until(() => {
            assert.equal(gateway.exitCode, null, readFileSync(join(dir, 'gateway.log'), 'utf8').slice(-2000));
            return existsSync(join(state, 'or3-channel/peer.json'));
        }, 'OpenClaw', 90000);
        return gateway;
    };
    await siteStack(dir, undefined, { relay: false, own: true });
    pass('site');
    let gateway = await startGateway();
    pass('OpenClaw is running with four agents');

    const log = join(dir, 'connector.log');
    const start = async () => {
        writeFileSync(log, '');
        const child = launch(process.execPath, ['--experimental-strip-types', join(root, 'packages/agent-connector/src/cli.ts'), 'start', '--print-url'], own, log);
        const url = await until(() => {
            assert.equal(child.exitCode, null, readFileSync(log, 'utf8'));
            return /http:\/\/127\.0\.0\.1:3000\S+/.exec(readFileSync(log, 'utf8'))?.[0];
        }, 'the connector');
        return { child, url };
    };
    let connector = await start();
    browser = await chromium.launch({ env: env(dir) });
    const tab = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    tab.setDefaultTimeout(20000);
    const faults = [];
    tab.on('pageerror', (error) => faults.push(error.message));
    const shot = (name) => tab.waitForTimeout(400).then(() => tab.screenshot({ path: join(out, name + '.png') }));
    // Someone who has already switched the experiment on. The app moves this into its own settings.
    await tab.addInitScript(() => localStorage.setItem('or3.ai.settings.v1', JSON.stringify({ experimentalAgents: true })));
    const visit = async (url) => {
        await tab.goto(url, { timeout: 180000 });
        const welcome = tab.getByRole('dialog').filter({ hasText: 'Welcome to OR3' });
        await welcome.waitFor({ timeout: 8000 }).then(() => tab.keyboard.press('Escape'), () => {});
    };
    await visit(connector.url);
    const dialog = tab.getByRole('dialog');
    const claw = dialog.locator('[data-product=openclaw]');
    async function openDialog() {
        const add = tab.getByRole('button', { name: 'Add agent' }).first();
        await expect(async () => {
            if (await claw.first().isVisible()) return;
            if (!await add.isVisible()) await tab.getByRole('button', { name: /^Agents/ }).first().click({ timeout: 2000 });
            await add.click({ timeout: 2000 });
            await claw.first().waitFor({ timeout: 5000 });
        }).toPass({ timeout: 60000 });
    }
    await openDialog();
    const optIn = dialog.getByRole('switch', { name: /Turn on Agents/ });
    if (await optIn.isVisible()) await optIn.click();
    await expect(claw).toContainText('4 agents');
    await shot('1-found');
    pass('one row for four agents');

    await claw.locator('[data-open-list]').click();
    await expect(claw.locator('[data-pick]')).toHaveCount(4);
    for (const name of Object.values(NAMES)) await expect(claw.locator('[data-pick]').filter({ hasText: name })).toBeVisible();
    await expect(claw.locator('[data-pick="openclaw:default/research"] img, [data-pick$="research"] img')).toHaveCount(1);
    await claw.locator('[data-select-multiple]').click();
    await claw.locator('[data-tick-all]').click();
    await claw.locator('[data-pick]').filter({ hasText: 'Writer' }).locator('input').uncheck();
    await shot('2-choosing');
    await tab.setViewportSize({ width: 320, height: 510 });
    await shot('2-choosing-320');
    const collapse = await claw.locator('[data-open-list]').boundingBox();
    const title = await claw.locator('h3').first().boundingBox();
    assert.ok(collapse && title && collapse.y <= title.y + title.height, 'Collapse stays beside the product name');
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await tab.setViewportSize({ width: 1280, height: 800 });
    await tab.waitForTimeout(500);
    const adding = performance.now();
    await claw.locator('[data-add-agents]').click();
    await expect(dialog.locator('[data-cancel-list]')).toHaveCount(0);
    console.log('three agents added in', Math.round(performance.now() - adding), 'ms');
    await expect(claw).toHaveCount(4);
    await expect(claw.last()).toContainText('1 more in OpenClaw');
    await shot('3-added');
    pass('three added, the unticked one still on offer');

    // The gateway goes away: the last one can't be added, and says so.
    await gateway.stop();
    await claw.last().locator('[data-open-list]').click();
    await dialog.getByRole('button', { name: 'Connect Writer' }).click();
    await expect(dialog.locator('.connect-group__error')).toBeVisible();
    console.log('failure says:', await dialog.locator('.connect-group__error').innerText());
    await shot('4-failed');
    gateway = await startGateway();
    await expect(async () => {
        if (await dialog.locator('[data-add-agents]').isVisible()) await dialog.locator('[data-add-agents]').click({ timeout: 1000 });
        await expect(dialog.locator('[data-cancel-list]')).toHaveCount(0, { timeout: 3000 });
    }).toPass({ timeout: 40000 });
    pass('a failed one was added on Try again');

    // One agent added alone opens its chat; the others open from their rows.
    async function ask(name, id) {
        if (!await dialog.isVisible()) await openDialog();
        const row = dialog.locator('article[data-product=openclaw]').filter({ has: tab.getByRole('heading', { name, exact: true }) });
        await row.getByRole('button', { name: /Open chat/ }).click();
        await dialog.waitFor({ state: 'hidden' });
        const box = tab.locator('.chat-container-root:visible .agent-composer .tiptap.ProseMirror').first();
        await box.click();
        await tab.keyboard.type('Who are you?');
        await tab.keyboard.press('Enter');
        await tab.getByText('Hello from ' + id).filter({ visible: true }).first().waitFor({ timeout: 60000 });
    }
    for (const [id, name] of Object.entries(NAMES)) await ask(name, id);
    await shot('5-chatted');
    pass('each agent answered in its own chat');

    settings({ ...NAMES, late: 'Latecomer' });
    await gateway.stop();
    gateway = await startGateway();
    await openDialog();
    await expect(claw.last()).toContainText('1 more in OpenClaw', { timeout: 30000 });
    await shot('6-later');
    pass('an agent made later is offered, not added');

    await connector.child.stop();
    connector = await start();
    await tab.goto('about:blank');
    await visit(connector.url);
    await openDialog();
    for (const name of Object.values(NAMES)) await expect(dialog.getByRole('heading', { name, exact: true })).toBeVisible();
    await shot('7-restarted');
    pass('names are kept after a restart');
    // The development server's own reload socket is off, and a blank page has no storage.
    assert.deepEqual(faults.filter((text) => !/WebSocket closed|Access is denied for this document/.test(text)), []);
} catch (error) {
    const last = browser?.contexts()[0]?.pages()[0];
    await last?.screenshot({ path: join(out, 'failed.png') }).catch(() => {});
    for (const name of ['gateway.log', 'connector.log']) if (existsSync(join(dir, name))) console.error(name, readFileSync(join(dir, name), 'utf8').slice(-1500));
    throw error;
} finally {
    await browser?.close();
    await stopAll();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
