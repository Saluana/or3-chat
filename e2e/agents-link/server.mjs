/**
 * One OR3 server from nothing to agents on two devices: an admin sets up a relay in the browser, the Mac app
 * signs in through that browser, uses its agents in the server's own pages and links a second browser.
 *
 * node e2e/agents-link/server.mjs /path/to/iroh-relay output [/path/to/Check.app /path/to/provider/dist/module.mjs]
 * The last two are for the Mac part. The provider is an or3-provider-basic-auth build with app sign-in.
 */
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { JournalStore } from '../../packages/agent-connector/src/storage/index.ts';
import { account, setupPin } from './journey.mjs';
import { env, forgetMac, launch, siteStack, stopAll, until } from './stack.mjs';

process.umask(0o077);
const [, , binary, output, bundle, provider] = process.argv;
assert.ok(output && !!bundle === !!provider, 'Usage: see the top of this file');
const out = resolve(output);
mkdirSync(out, { recursive: true });
const dir = mkdtempSync('/private/tmp/or3-server-');
const home = join(dir, 'home');
const data = join(home, 'data');
let browser, boss, mac;
const began = performance.now();
const pass = (name) => console.log(`ok ${name} (${Math.round(performance.now() - began)} ms)`);

/** The relay from the downloaded folder's own settings, on a port of this Mac and without Docker. */
function startRelay(url, or3, token) {
    const config = join(dir, 'relay-from-folder.toml');
    writeFileSync(config, [
        `http_bind_addr = "${new URL(url).host}"`,
        'enable_quic_addr_discovery = false',
        'enable_metrics = false',
        `access.http.url = "${or3}/api/agents/relay/admit"`,
        `access.http.bearer_token = "${token}"`,
    ].join('\n'));
    return launch(resolve(binary), ['--dev', '--config-path', config], env(dir), join(dir, 'relay.log'));
}

const file = (name) => join(data, name);
function put(name, text) {
    writeFileSync(file(name + '.new'), text);
    renameSync(file(name + '.new'), file(name));
}
async function take(name) {
    await until(() => {
        assert.equal(mac.exitCode, null, 'The Mac app exited early');
        return existsSync(file(name));
    }, 'Mac ' + name, 60000);
    const text = readFileSync(file(name), 'utf8');
    rmSync(file(name));
    return text;
}
const step = (name, ms = 30000) => until(async () => {
    put('step', name);
    const result = await take('result');
    return result === 'pending' || result === 'failed' ? null : result;
}, 'Mac ' + name, ms);
const page = (name, ms) => step('page ' + name, ms);
async function act(name) {
    put('step', name);
    await until(() => !existsSync(file('step')), 'Mac ' + name);
}
/** The whole window, with whatever is over the page. */
async function wholeWindow(name) {
    await new Promise((done) => setTimeout(done, 700));
    assert.equal(await step('picture'), 'ok');
    writeFileSync(join(out, name + '.png'), readFileSync(file('window.png')));
}
async function picture(name) {
    await new Promise((done) => setTimeout(done, 500));
    await act('snapshot');
    await until(() => existsSync(file('screen.png')), 'Mac picture');
    writeFileSync(join(out, name + '.png'), readFileSync(file('screen.png')));
    rmSync(file('screen.png'));
}

try {
    mkdirSync(home);
    const admin = { username: 'keeper', password: randomBytes(12).toString('hex') + 'X!2' };
    const site = await siteStack(dir, binary, { relay: false, extra: {
        OR3_ADMIN_USERNAME: admin.username, OR3_ADMIN_PASSWORD: admin.password,
        ...(provider && { OR3_LOCAL_PROVIDERS: 'true', OR3_DEV_PROVIDER_MODULES: JSON.stringify({ 'or3-provider-basic-auth/nuxt': resolve(provider) }) }),
    } });
    const { origin, relayUrl } = site;
    const info = async () => (await fetch(origin + '/api/server-info')).json();
    browser = await chromium.launch({ env: env(dir) });
    const signedIn = account(browser, origin, { email: randomUUID() + '@example.test', password: randomUUID() + 'X!2' });
    const a = await signedIn(true);
    pass('site is up');

    const before = await info();
    assert.deepEqual([before.or3, before.accounts, before.agents, before.relayUrl], [true, true, true, undefined]);
    await a.goto('/chat', { timeout: 180000 });
    await a.getByText('Start a chat', { exact: true }).first().waitFor({ timeout: 90000 });
    await expect(a.getByText('Link your device')).toHaveCount(0);
    pass('without a relay nothing offers to link');

    // The admin's part.
    boss = await (await browser.newContext({ baseURL: origin, viewport: { width: 1280, height: 900 }, acceptDownloads: true })).newPage();
    boss.setDefaultTimeout(30000);
    await boss.goto('/admin/login', { timeout: 180000 });
    await boss.waitForLoadState('networkidle');
    await boss.fill('#admin-username', admin.username);
    await boss.fill('#admin-password', admin.password);
    await boss.getByRole('button', { name: 'Sign In' }).click();
    await boss.waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 120000 });
    await boss.goto('/admin/features', { timeout: 180000 });
    const card = boss.locator('[data-agent-relay-setting]');
    const press = (name) => card.locator(`[data-${name}]`).click();
    async function prepare(address) {
        await card.locator('input').first().fill(address);
        await card.locator('input[type=email]').fill('owner@example.test');
        const [download] = await Promise.all([boss.waitForEvent('download'), press('download')]);
        const files = unzipSync(readFileSync(await download.path()));
        const read = (name) => strFromU8(files['or3-relay/' + name]);
        assert.match(read('.env'), new RegExp('^OR3_URL=' + origin + '$', 'm'));
        return /OR3_AGENT_RELAY_TOKEN=([0-9a-f]{64})/.exec(read('.env'))[1];
    }
    async function check(says) {
        await press('check');
        await expect(card.getByRole('alert')).toContainText(says, { timeout: 60000 });
    }
    await card.locator('[data-set-up]').waitFor({ timeout: 60000 });
    await boss.screenshot({ path: join(out, '01-not-set-up.png') });
    await press('set-up');
    const lost = await prepare('relay.or3-test.invalid');
    await check('doesn’t lead anywhere yet');
    await boss.screenshot({ path: join(out, '02-steps.png') });
    pass('a name that leads nowhere');
    // Change the address the way a person would: later, then set up again.
    await boss.evaluate(() => fetch('/api/admin/agents-relay', { method: 'POST', headers: { 'content-type': 'application/json', 'x-or3-admin-intent': 'admin' }, body: '{"action":"cancel"}' }));
    await boss.reload();
    await press('set-up');
    const token = await prepare(relayUrl);
    assert.notEqual(token, lost);
    await check('doesn’t answer securely yet');
    pass('a relay that isn’t running');
    let relay = startRelay(relayUrl, origin, lost);
    await until(() => fetch(relayUrl).catch(() => null), 'the relay');
    await check('running an older folder');
    pass('a relay with an old secret');
    await relay.stop();
    relay = startRelay(relayUrl, 'http://127.0.0.1:1', token);
    await until(() => fetch(relayUrl).catch(() => null), 'the relay');
    await check('can’t reach OR3');
    pass('a relay that can’t reach OR3');
    assert.equal((await info()).relayUrl, undefined, 'nothing is on until a check passes');
    await relay.stop();
    relay = startRelay(relayUrl, origin, token);
    await until(() => fetch(relayUrl).catch(() => null), 'the relay');
    await press('check');
    await expect(card.locator('[data-reach=yes]')).toBeVisible({ timeout: 60000 });
    await boss.screenshot({ path: join(out, '03-working.png') });
    assert.equal((await info()).relayUrl, relayUrl);
    pass('the relay works and is on, without a restart');

    if (bundle) {
        new JournalStore({ dataDir: data, hostName: 'Practice Mac' }).close();
        mac = launch(join(resolve(bundle), 'Contents/MacOS/OR3'), ['-workspaceAgents', 'YES'], {
            ...env(home), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/sh', OR3_AGENT_DATA_DIR: data, OR3_CHECK_LINK: '1', OR3_CHECK_SITE: '1', OR3_CHECK_ALLOW_DEVICE: '1',
            OR3_CHECK_OFF_SCREEN: process.env.OR3_CHECK_OFF_SCREEN ?? '',
        }, join(dir, 'mac.log'));
        await until(() => existsSync(file('desktop.sock')), 'the connector', 60000);
        await until(async () => (await step('screen')) === 'Sign in', 'the login page', 60000);
        await picture('10-first');
        await step('press [data-own-server]');
        await until(async () => (await step('screen')) === 'Use your own server', 'the address');
        await picture('11-own-server');
        await step('practice', 60000);
        await step('sign-in ' + new URL(origin).host);
        const link = new URL(await take('sign-in'));
        assert.equal(link.origin, origin);
        // The browser is already signed in. It still asks.
        const cdp = await a.context().newCDPSession(a);
        await cdp.send('Page.enable');
        const back = new Promise((done) => cdp.on('Page.frameRequestedNavigation', ({ url }) => url.startsWith('or3-mac:') && done(url)));
        await a.goto(link.href, { timeout: 120000 });
        await a.getByRole('button', { name: 'Open OR3 on this Mac' }).waitFor({ timeout: 60000 });
        await a.screenshot({ path: join(out, '12-browser.png') });
        await a.waitForTimeout(1500);
        await a.getByRole('button', { name: 'Open OR3 on this Mac' }).click();
        put('signed-in', await back);
        await until(async () => (await step('where')).startsWith('workspace|OR3 · ' + new URL(origin).host), 'the workspace', 60000);
        await until(async () => (await page('path', 60000)) !== '/desktop/finish', 'the end of signing in', 90000);
        await page('text Start a chat', 90000);
        await picture('13-workspace');
        pass('the Mac app is signed in with its own session');

        await page('press Dismiss welcome', 3000).catch(() => {});
        // The practice agent is never in the chooser, so its chat is made here and opened by the chooser's command.
        const threadId = await step('thread', 60000);
        const open = () => step('server ' + JSON.stringify({ action: 'open', threadId }), 90000);
        const inPanel = async () => {
            await until(async () => (await step('where')).startsWith('panel|OR3 · ' + new URL(origin).host), 'the panel');
            await until(async () => (await step('screen')) === 'Agents', 'the agents');
        };
        const inWorkspace = () => until(async () => (await step('where')).startsWith('workspace'), 'the page again');
        const devicesNow = async () => JSON.parse(await step('get /api/devices')).devices;
        /** A reload or another page would take the mark with it. */
        const samePage = async () => assert.equal(await page('mark later'), 'first', 'the workspace page was replaced');
        assert.equal(await page('mark first'), 'first');

        const documentBody = '[aria-label="Document body"][contenteditable=true]';
        const note = 'Keep this note when opening practice chat';
        const checkNote = () => until(async () => (await page('dom ' + documentBody)).trim() === note,
            'the original document contents');
        await page('press Documents');
        await page('press New document');
        await page('writeDocument ' + note, 60000);
        await checkNote();
        await page('press Home');

        // First use: nothing is linked, so Agents is the app's own list, and looking at it allows nothing.
        await page('press Agents', 60000);
        await inPanel();
        assert.equal((await devicesNow()).length, 0);
        assert.ok(!existsSync(file('allow_site')), 'permission was asked before a chat was chosen');
        await wholeWindow('14-chooser');
        // Choosing a chat is what asks.
        await open();
        await inWorkspace();
        assert.ok(existsSync(file('allow_site')), 'opening the first chat did not ask permission');
        rmSync(file('allow_site'));
        await samePage();
        await page('tap .linked-lock__over .linked-unlock__button', 60000);
        await page('gone .linked-lock__over', 30000);
        assert.match(await take('unlock'), /^unlock your agents for localhost:/);
        await page('gone ' + documentBody);
        await page('write Hello from the workspace');
        await page('press Send message');
        await page('count watch it arrive|1', 30000);
        await picture('16-chat');
        const devices = await devicesNow();
        assert.equal(devices.length, 1);
        assert.equal(devices[0].thisMac, true);
        pass('asked on opening a chat, unlocked by macOS, sent and answered inside the server’s page');

        // The app's own agents, over the page. Opening the same chat again keeps what was being written.
        const composer = '.agent-composer .tiptap.ProseMirror';
        const draft = 'A draft that stays';
        await page('write ' + draft);
        await page('press Agents');
        for (const button of ['Manage agents', 'Add agent']) {
            await page('press ' + button);
            await inPanel();
            await wholeWindow(button === 'Add agent' ? '18-panel' : '18-panel-first');
            await open();
            await inWorkspace();
            await samePage();
            assert.equal((await page('dom ' + composer)).trim(), draft);
            await page('count watch it arrive|1', 30000);
        }
        assert.ok(!existsSync(file('allow_site')), 'reopening asked permission again');
        assert.deepEqual((await devicesNow()).map((device) => device.deviceId), [devices[0].deviceId]);
        await page('press Send message');
        await page('count watch it arrive|2', 30000);
        await page('tap button.workspace-tab-new[aria-label="New chat"]');
        await page('gone .agent-composer');

        // Return through the sidebar so an old editor hidden behind the chat cannot satisfy the check.
        await page('press Home');
        await page('press Documents');
        await page('tap .unified-sb-item button[aria-label="Open Untitled"]');
        await checkNote();
        await samePage();
        pass('the workspace document reopens with its contents after using practice chat');

        assert.equal(await step('view Agents on this Mac'), 'ok');
        await inPanel();
        await open();
        await inWorkspace();
        await samePage();
        await page('count watch it arrive|2', 30000);
        assert.ok(!existsSync(file('allow_site')), 'reopening asked permission again');
        await wholeWindow('19-opened');
        pass('the agents open over the page, and their chats in it, without asking again');

        // Another device, through the relay the admin set up.
        const b = await signedIn(false);
        await b.goto('/chat', { timeout: 180000 });
        await b.getByText('Start a chat', { exact: true }).first().waitFor({ timeout: 90000 });
        await b.getByRole('button', { name: 'Dismiss welcome' }).click({ timeout: 1800 }).catch(() => {});
        await act('menu');
        await until(async () => (await step('link')) === 'ok', 'Link your device');
        await step('offer');
        await b.getByText('A computer is ready to link', { exact: true }).first().waitFor({ timeout: 45000 });
        assert.ok(!existsSync(file('handoff')), 'no browser was needed');
        await b.getByRole('button', { name: 'Link your device', exact: true }).first().click();
        const code = (await b.locator('.linked-linking__code').innerText({ timeout: 30000 })).replace(/\D/g, '');
        assert.equal(await step('code'), code);
        put('allow', code);
        await b.locator('.linked-setup').first().waitFor();
        await setupPin(b);
        await b.locator('.agent-open').first().waitFor();
        await b.locator('.agent-open').first().click();
        await b.getByText('Hello from the workspace', { exact: true }).last().waitFor();
        await b.screenshot({ path: join(out, '18-second-device.png') });
        pass('a second device linked through the relay, and no browser on the Mac');

        // A stranger’s ID is refused by the relay, because OR3 never heard of it.
        const refused = await fetch(origin + '/api/agents/relay/admit', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-iroh-endpoint-id': 'a'.repeat(64) } });
        assert.equal(refused.status, 403);

        // Signing out of the browser leaves the app alone, and the other way round.
        assert.ok((await a.request.post('/api/basic-auth/sign-out', { headers: { origin, 'x-or3-cloud-intent': 'mutation' } })).ok());
        await act('show');
        await page('write Still here');
        await page('press Send message');
        await page('count watch it arrive|3', 30000);
        pass('signing out in the browser leaves the app signed in');
        const ended = mac.done;
        put('step', 'quit');
        assert.equal(await ended, 0);
        mac = undefined;
    }

    await press('off');
    await press('confirm-off');
    await card.locator('[data-continue]').waitFor();
    assert.equal((await info()).relayUrl, undefined);
    pass('turned off');
    // It is still set up, so a check is all it takes.
    await press('continue');
    await press('check');
    await expect(card.locator('[data-reach=yes]')).toBeVisible({ timeout: 60000 });
    assert.equal((await info()).relayUrl, relayUrl);
    pass('and on again, with the same folder');
} catch (error) {
    console.error(error.stack);
    for (const [name, path] of [['mac', join(dir, 'mac.log')], ['relay', join(dir, 'relay.log')]])
        if (existsSync(path)) console.error(name, readFileSync(path, 'utf8').split('\n').slice(-15).join('\n'));
    await boss?.screenshot({ path: join(out, 'failed-admin.png') }).catch(() => {});
    if (mac) await picture('failed').catch(() => {});
    process.exitCode = 1;
} finally {
    await browser?.close().catch(() => {});
    await stopAll();
    rmSync(dir, { recursive: true, force: true });
    forgetMac(data);
}
