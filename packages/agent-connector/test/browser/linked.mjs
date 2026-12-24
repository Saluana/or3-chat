// A real browser, linked to a real connector with the practice agent, over iroh and a relay on this computer.
//   iroh-relay --dev --config-path ../agent-link/iroh-web/test/relay.toml &
//   node test/browser/linked.mjs [chromium|webkit|firefox ...]
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import * as playwright from 'playwright';
import { build } from 'vite';
import { AgentApi, ConnectorRuntime, createRemoteHost, JournalStore } from '../../src/index.ts';

const relayPort = 24687;
/** Both ends reach the relay through here, so its traffic can be spoiled. */
const relayUrl = 'http://127.0.0.1:24691/';
const spoilers = {
    'changed bytes': (bytes) => { bytes[bytes.length >> 1] ^= 0xff; return [bytes]; },
    'lost bytes': () => [],
    'repeated bytes': (bytes) => [bytes, bytes],
    'cut connections': () => null,
};
let spoil;
const spoiler = createTcpServer((near) => {
    const far = connect(relayPort, '127.0.0.1');
    const end = () => (near.destroy(), far.destroy());
    for (const [from, to] of [[near, far], [far, near]]) {
        from.on('data', (bytes) => {
            const parts = spoil ? spoil(bytes) : [bytes];
            if (!parts) return end();
            for (const part of parts) to.write(part);
        }).on('error', end).on('close', end);
    }
});
const engines = process.argv.length > 2 ? process.argv.slice(2) : ['chromium', 'webkit'];
const temporary = mkdtempSync(join(tmpdir(), 'or3-linked-'));
const site = join(temporary, 'site');
const repo = resolve(import.meta.dirname, '../../../..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };

async function until(ready, what, ms = 20_000) {
    for (const end = Date.now() + ms; ;) {
        const value = await ready();
        if (value) return value;
        if (Date.now() > end) throw Error('Waited too long: ' + what);
        await new Promise((done) => setTimeout(done, 50));
    }
}

async function journey(engine, origin) {
    const took = Date.now();
    let passed = 0;
    const dataDir = mkdtempSync(join(temporary, engine + '-'));
    const store = new JournalStore({ dataDir, hostName: 'Test Computer', now: () => Date.now() + passed });
    let api, remote, prompts;
    let decide = () => true;
    async function open() {
        prompts = [];
        remote = createRemoteHost({ relayUrl });
        const runtime = new ConnectorRuntime({
            store, detection: { homeDir: dataDir, env: {}, pathOverride: '' }, simulated: { delayMs: 5 },
        });
        api = new AgentApi({ store, runtime, link: remote.link });
        await api.start({ recoverBindings: true });
        // Stands in for the Mac app: the only thing that can say yes.
        api.connect({ kind: 'owner', from: 'shell' }).subscribe({
            send(item) {
                if (item.what !== 'prompts') return;
                for (const prompt of api.prompts.list()) {
                    if (prompts.some(({ id }) => id === prompt.id)) continue;
                    prompts.push(prompt);
                    void Promise.resolve(decide(prompt)).then((allow) => api.prompts.answer(prompt.id, allow));
                }
            },
            end() {},
        });
        await remote.start();
    }
    async function close() {
        api.beginClose();
        await remote.stop();
        await api.close();
    }
    const owner = async (method, path, body) => {
        const answer = await api.connect({ kind: 'owner', from: 'window' }).request({ method, path, body });
        assert.equal(answer.status, 200, path + JSON.stringify(answer.body));
        return answer.body;
    };
    await open();
    const browser = await playwright[engine].launch();
    const note = (text) => console.log(`${engine}: ${text}`);
    try {
        await owner('PATCH', '/api/host/toggles', { userEnabled: true });
        await owner('POST', '/api/catalog/detect', {});
        const { binding } = await owner('POST', '/api/bindings', { agentKey: 'simulated' });
        const { thread } = await owner('POST', '/api/threads', { bindingId: binding.id });
        const messages = `/api/threads/${thread.id}/messages`;
        const context = await browser.newContext();
        const page = await context.newPage();
        page.on('pageerror', (error) => console.error(engine, error));
        const visit = async () => {
            await page.goto(`${origin}/?relay=${encodeURIComponent(relayUrl)}`);
            await page.waitForFunction(() => document.title === 'ready');
        };
        await visit();
        const passkey = engine === 'chromium';
        if (passkey) {
            const cdp = await context.newCDPSession(page);
            await cdp.send('WebAuthn.enable');
            await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
                protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
                automaticPresenceSimulation: true,
            } });
        }
        const pin = passkey ? undefined : '802417';
        const inPage = (name, ...args) => page.evaluate(([name, args]) => window.linked[name](...args), [name, args]);
        const generations = () => ({
            hostGeneration: store.getHostState().hostGeneration, bindingGeneration: store.getBinding('local-owner', binding.id).bindingGeneration,
        });
        const say = (text) => inPage('ask', 'POST', messages, { text, idempotencyKey: randomUUID(), ...generations() });
        const chat = async (text) => {
            assert.equal((await say(text)).status, undefined, text);
            await until(async () => {
                const { value } = await inPage('ask', 'GET', messages);
                const at = value.messages.findIndex((message) => JSON.stringify(message).includes(text));
                return at >= 0 && value.messages.slice(at + 1).some((message) => /short answer/.test(JSON.stringify(message)));
            }, 'an answer to ' + text);
        };

        // Link, refused first and then allowed.
        for (const allow of [false, true]) {
            let release;
            decide = () => new Promise((done) => (release = done));
            const { link } = await owner('POST', '/api/link');
            const code = await inPage('start', link.offer);
            await until(() => release, 'the dialog');
            assert.match(code, /^\d{3} \d{3}$/);
            assert.ok(prompts.at(-1).message.startsWith(code));
            assert.ok(prompts.at(-1).title.includes(await page.evaluate(() => window.linked.name)));
            release(allow);
            assert.equal((await inPage('outcome')).allowed, allow);
        }
        decide = () => true;
        const { algorithm, copied } = await inPage('keys');
        assert.deepEqual(copied, [false, false]);
        note(`linked, sending key ${algorithm}, neither key can be copied out`);

        assert.equal((await say('Too early')).code, 'setup_required');
        assert.deepEqual(await inPage('setUp', pin), { ok: true });
        await inPage('listen');
        await chat('Hello from ' + engine);
        await until(async () => (await inPage('events')).length, 'live events');
        note(`${passkey ? 'passkey' : 'PIN'} set up, sent, answered`);

        await visit();
        await chat('After a reload');
        passed += 15 * 60_000;
        assert.equal((await say('Too late')).code, 'locked');
        assert.deepEqual(await inPage('unlock', pin), { ok: true });
        // Only this test's clock jumps. A new connection reads the computer's time again, and stays unlocked.
        await visit();
        await chat('Unlocked');
        assert.ok(!(await owner('GET', messages)).messages.some((message) => /Too (late|early)/.test(JSON.stringify(message))));
        note('locked after 15 minutes, unlocked, sent');

        // The relay misbehaves while a message is on its way. It arrives once or not at all, and the device can find out which.
        for (const [name, work] of Object.entries(spoilers)) for (const wait of [0, 15]) {
            const body = { text: `${name}, ${wait} ms in`, idempotencyKey: randomUUID(), ...generations() };
            const count = async () => (await owner('GET', messages)).messages.filter((message) => message.content === body.text).length;
            const sending = inPage('ask', 'POST', messages, body);
            await new Promise((done) => setTimeout(done, wait));
            spoil = work;
            await new Promise((done) => setTimeout(done, 300));
            spoil = undefined;
            const heard = await sending;
            const { value } = await until(async () => {
                const asked = await inPage('ask', 'GET', `/api/threads/${thread.id}/sends/${body.idempotencyKey}`);
                return asked.value && asked;
            }, 'the way back after ' + name, 60_000);
            assert.equal(value.outcome === 'none', await count() === 0, name);
            if (heard.value) assert.notEqual(value.outcome, 'none', name);
            await until(async () => (await inPage('ask', 'POST', messages, body)).value, 'sending again after ' + name, 60_000);
            assert.equal(await count(), 1, name);
        }
        note('a relay that spoils, loses, repeats and cuts: every message once');

        const { devices: [device] } = await owner('GET', '/api/devices');
        if (passkey) {
            await owner('PATCH', `/api/devices/${device.deviceId}`, { approvals: true });
            await visit();
            await say('[sim:unanswered_permission] Please');
            const approval = await until(async () => (await inPage('ask', 'GET', messages)).value.approvals
                .find(({ status }) => status === 'pending'), 'an approval');
            assert.equal((await say('yes')).code, 'passkey_required');
            const { action, target, approvalId, options } = approval;
            const body = { ...generations(), optionId: options.find(({ kind }) => kind === 'allow_once').id, action, target };
            const agreed = await inPage('ask', 'POST', `/api/approvals/${approvalId}/resolve`, body);
            assert.equal(agreed.value?.approval.status, 'allowed_once', JSON.stringify(agreed));
            await until(async () => /Allowed once/.test(JSON.stringify(await inPage('ask', 'GET', messages))), 'the agent carrying on');
            note('approved with a passkey');
        } else {
            passed += 15 * 60_000;
            const tries = [];
            for (let at = 0; at < 5; at++) tries.push((await inPage('unlock', '55512' + at)).reason);
            assert.deepEqual(tries, ['wrong_pin', 'wrong_pin', 'wrong_pin', 'wrong_pin', 'blocked']);
            assert.deepEqual(await inPage('unlock', pin), { ok: false, reason: 'blocked' });
            assert.equal((await say('Blocked')).code, 'locked');
            await owner('POST', `/api/devices/${device.deviceId}/allow-again`, {});
            await visit();
            assert.deepEqual(await inPage('setUp', '918273'), { ok: true });
            await chat('Allowed again');
            note('blocked after 5 wrong PINs, allowed again, sent');
        }

        await close();
        await until(async () => (await inPage('state')).connection === 'closed', 'the closing');
        await open();
        const lock = await until(async () => {
            await inPage('ask', 'GET', '/api/state');
            return (await inPage('state')).lock;
        }, 'the way back');
        assert.equal(lock.state, 'locked');
        note('found the connector again after a restart, locked');

        await inPage('ask', 'GET', '/api/state');
        await owner('DELETE', `/api/devices/${device.deviceId}`);
        await until(async () => (await inPage('state')).saved === null, 'the removal');
        assert.equal(await inPage('saved'), undefined);
        note(`removed. ${browser.version()}, ${Date.now() - took} ms`);
    } finally {
        await browser.close();
        await close();
        store.close();
    }
}

let server;
try {
    await build({
        root: import.meta.dirname, configFile: false, logLevel: 'error', base: './',
        resolve: { alias: { '~~': repo, '~': join(repo, 'app') } },
        define: { 'import.meta.dev': 'false' },
        build: { outDir: site, target: 'es2023', emptyOutDir: true },
    });
    server = createServer((request, response) => {
        const path = new URL(request.url, 'http://localhost').pathname;
        try {
            const file = readFileSync(join(site, path === '/' ? 'index.html' : path));
            response.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'text/html' }).end(file);
        } catch {
            response.writeHead(404).end();
        }
    });
    await new Promise((done) => server.listen(24690, '127.0.0.1', done));
    await new Promise((done) => spoiler.listen(24691, '127.0.0.1', done));
    for (const engine of engines) await journey(engine, 'http://localhost:24690');
} finally {
    server?.close();
    spoiler.close();
    rmSync(temporary, { recursive: true, force: true });
}
