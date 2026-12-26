// macOS only. Use a signed shell-check bundle, never the normal app.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JournalStore } from '../../packages/agent-connector/src/storage/index.ts';
import { account, pin, setupPin } from './journey.mjs';
import { env, forgetMac, launch, siteStack, stopAll, until } from './stack.mjs';

process.umask(0o077);
const [, , bundle, binary, output] = process.argv;
assert.ok(output, 'Usage: node e2e/agents-link/mac.mjs /path/to/Check.app /path/to/iroh-relay output');
assert.ok(existsSync(join(bundle, 'Contents/Resources/check-link.js')), 'Build a current check app first');
const out = resolve(output);
mkdirSync(out, { recursive: true });
const dir = mkdtempSync('/private/tmp/or3-mac-link-');
const home = join(dir, 'home');
const data = join(home, 'data');
const file = (name) => join(data, name);
const log = join(dir, 'mac.log');
const report = { ms: {}, ok: false };
const timed = (label, start) =>
    console.log(label, (report.ms[label] = Math.round(performance.now() - start)), 'ms');
let browser, b, mac, closing;

function put(name, text) {
    writeFileSync(file(name + '.new'), text);
    renameSync(file(name + '.new'), file(name));
}
async function take(name) {
    await until(() => {
        assert.equal(mac.exitCode, null, 'Mac check app exited early');
        return existsSync(file(name));
    }, 'Mac ' + name);
    const result = readFileSync(file(name), 'utf8');
    rmSync(file(name));
    return result;
}
async function step(name) {
    return until(
        async () => {
            put('step', name);
            const result = await take('result');
            assert.ok(result !== 'failed', 'Mac step failed: ' + name);
            return result === 'pending' ? null : result;
        },
        'Mac ' + name,
        20000,
    );
}
async function start({ origin, relayUrl }, allow) {
    const vars = {
        ...env(home),
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        SHELL: '/bin/sh',
        OR3_AGENT_DATA_DIR: data,
        OR3_AGENT_RELAY_URL: relayUrl,
        OR3_CHECK_LINK: '1',
        OR3_CHECK_ALLOW_DEVICE: allow ? '1' : '0',
    };
    writeFileSync(log, '');
    mac = launch(
        '/usr/bin/open',
        [
            '-n',
            '-W',
            '--stderr',
            log,
            ...Object.entries(vars).flatMap(([key, value]) => ['--env', key + '=' + value]),
            resolve(bundle),
            '--args',
            '-siteOrigin',
            origin,
        ],
        env(home),
        join(dir, 'open.log'),
    );
    assert.equal(await step('site'), origin, 'The app ignored -siteOrigin');
}
async function quit() {
    if (!mac) return;
    put('step', 'quit');
    await until(() => mac.exitCode !== null, 'Quit OR3', 20000);
    assert.equal(await mac.done, 0);
    mac = null;
    assert.ok(!existsSync(file('desktop.sock')), 'Connector socket survived Quit');
    const lines = readFileSync(log, 'utf8');
    assert.deepEqual(lines.match(/CHECK connector exit \d+/g), ['CHECK connector exit 0']);
    assert.ok(!lines.includes('CHECK forced stop'));
}
async function shot(name) {
    await delay(250);
    await Promise.all([
        b.screenshot({ path: join(out, name + '-browser.png') }),
        (async () => {
            if (!mac) return;
            put('step', 'snapshot');
            await until(() => existsSync(file('screen.png')), 'Mac snapshot');
            copyFileSync(file('screen.png'), join(out, name + '-mac.png'));
            rmSync(file('screen.png'));
        })(),
    ]);
}
async function linkMenu() {
    put('step', 'menu');
    await until(() => !existsSync(file('step')), 'menu action');
}
async function openChat() {
    await step('chats');
    await step('agents');
    await step('manage');
    await step('chats');
    await step('open');
}
function cleanup() {
    return (closing ??= (async () => {
        await quit().catch(() => {});
        await browser?.close().catch(() => {});
        await stopAll();
        rmSync(dir, { recursive: true, force: true });
        forgetMac(data);
    })());
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.once(signal, () => void cleanup().finally(() => process.exit(130)));

const began = performance.now();
try {
    mkdirSync(home);
    new JournalStore({ dataDir: data, hostName: 'Practice Mac' }).close();
    const site = await siteStack(dir, binary);
    browser = await chromium.launch({ env: env(dir) });
    const signedIn = account(browser, site.origin, {
        email: randomUUID() + '@example.test',
        password: randomUUID() + 'X!2',
    });
    const a = await signedIn(true);
    b = await signedIn(false);
    await b.goto('/chat', { timeout: 180000 });
    await b.getByText('Start a chat', { exact: true }).first().waitFor({ timeout: 90000 });
    await b
        .getByRole('button', { name: 'Dismiss welcome' })
        .click({ timeout: 1800 })
        .catch(() => {});
    await expect(b.getByRole('button', { name: 'Agents', exact: true })).toHaveCount(0);
    timed('siteAndBrowsers', began);

    const boot = performance.now();
    await start(site, true);
    await step('practice');
    timed('launch', boot);
    await shot('01-start');
    await linkMenu();
    await step('link');
    await shot('02-link');
    const linking = performance.now();
    await step('offer');
    const handoff = URL.parse(await take('handoff'));
    assert.ok(handoff, 'Invalid link page');
    assert.equal(handoff.origin, site.origin);
    assert.ok(handoff.pathname === '/agents/link', 'Unexpected link page');
    assert.ok(!handoff.search && handoff.hash.startsWith('#offer='));
    const offer = JSON.parse(Buffer.from(handoff.hash.slice(7), 'base64url').toString());
    assert.equal(offer.route.provider, 'iroh');
    assert.equal(JSON.parse(offer.route.data).relay, site.relayUrl);
    await a.goto(handoff.href, { timeout: 120000 });
    const press = a.getByRole('button', { name: 'Link your device' });
    await press.waitFor({ timeout: 60000 });
    await a.screenshot({ path: join(out, '02-ask-owner.png') });
    await press.click();
    await a.getByText(/This computer is ready to link/).waitFor({ timeout: 60000 });
    await a.screenshot({ path: join(out, '03-offer-owner.png') });
    await b.getByText('A computer is ready to link', { exact: true }).first().waitFor({ timeout: 32000 });
    timed('offerToNotice', linking);
    await shot('03-notice');
    const tap = performance.now();
    await b.getByRole('button', { name: 'Link your device', exact: true }).first().click();
    const code = (await b.locator('.linked-linking__code').innerText({ timeout: 30000 })).replace(/\D/g, '');
    assert.ok(/^\d{6}$/.test(code) && code === (await step('code')), 'The numbers did not match');
    timed('matchingCodes', tap);
    await shot('04-code');
    const allow = performance.now();
    put('allow', code);
    await b.locator('.linked-setup').first().waitFor();
    assert.ok(readFileSync(log, 'utf8').includes('CHECK dialog allow_device'), 'No shell prompt');
    assert.ok(!existsSync(file('allow')));
    await step('linked');
    timed('allowed', allow);
    await shot('05-setup');
    await until(
        async () => {
            const response = await a.request.get('/api/agents/link-offers');
            return response.ok() && (await response.json()).offers.length === 0;
        },
        'consumed offer removal',
        5000,
    );
    await setupPin(b);
    await b.locator('.linked-setup').first().waitFor({ state: 'hidden' });
    const agent = b.locator('.agent-open').filter({ hasText: 'Practice agent' });
    await agent.waitFor();
    await shot('06-linked');
    await agent.click();
    const chat = b.locator('.chat-container-root:visible');
    const editor = chat.locator('.agent-composer .tiptap.ProseMirror');
    await editor.waitFor();
    await shot('07-chat');
    await editor.fill('Hello from the browser');
    const sent = performance.now();
    await editor.press('Enter');
    const replies = chat.getByText(/watch it arrive/);
    await expect(replies).toHaveCount(1, { timeout: 15000 });
    timed('browserReply', sent);
    await openChat();
    await step('received');
    timed('macRead', sent);
    await shot('08-received');
    await step('type');
    const fromMac = performance.now();
    await step('send');
    await chat.getByText('Hello from the Mac', { exact: true }).waitFor();
    timed('macToBrowser', fromMac);
    await expect(replies).toHaveCount(2, { timeout: 15000 });
    await step('sent');
    await shot('09-sent');

    // Practice sessions live in memory. Hold the first turn of a fresh chat across Quit.
    await b.locator('.agent-row .new-thread').click();
    await chat.getByText('Message Practice agent', { exact: true }).waitFor();
    await editor.fill('One waiting message');
    await shot('10-before-quit');
    const stopping = performance.now();
    await quit();
    const hold = chat.getByRole('button', { name: 'Send when it’s back' });
    await hold.waitFor({ timeout: 30000 });
    await expect(chat.locator('[data-problem]')).toContainText(
        /Reconnecting to Practice Mac|Can.t reach Practice Mac/,
    );
    timed('away', stopping);
    await shot('11-away');
    await hold.click();
    await chat.locator('[data-held]').waitFor();
    await shot('12-held');
    const restart = performance.now();
    await start(site, false);
    const unlock = chat.locator('.linked-lock__over input');
    await unlock.waitFor({ timeout: 45000 });
    timed('reconnected', restart);
    await shot('13-unlock');
    const unlocked = performance.now();
    await unlock.fill(pin);
    await chat.locator('[data-held]').waitFor({ state: 'hidden' });
    await expect(chat.getByText('One waiting message', { exact: true })).toHaveCount(1);
    await expect(replies).toHaveCount(1, { timeout: 15000 });
    timed('heldReply', unlocked);
    await openChat();
    await step('delivered');
    await shot('14-once');
    await linkMenu();
    await step('linked');
    await shot('15-devices');
    await step('remove');
    await shot('16-confirm');
    const removing = performance.now();
    await step('confirm');
    await b.getByText('This device was removed').filter({ visible: true }).first().waitFor({ timeout: 20000 });
    await step('removed');
    await expect(b.locator('body')).not.toContainText('One waiting message');
    timed('removed', removing);
    await shot('17-removed');
    await step('settings');
    await shot('18-settings');
    await quit();
    report.ok = true;
} catch (error) {
    process.exitCode = 1;
    report.error = error.message
        .split('#')[0]
        .slice(0, 250)
        .replace(/\d{3}\s?\d{3}/g, '[digits]');
    console.error(
        report.error,
        error.stack.split('\n').find((line) => line.includes('mac.mjs:')),
    );
    if (b) await shot('failure').catch(() => {});
} finally {
    await cleanup();
    timed('total', began);
    writeFileSync(join(out, 'mac-results.json'), JSON.stringify(report, null, 2));
}
