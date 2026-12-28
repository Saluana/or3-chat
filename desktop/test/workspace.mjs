/**
 * The workspace window against pretend OR3 servers on this Mac. Uses a check build, a home of its own and
 * no internet. Usage: node desktop/test/workspace.mjs /path/to/Check.app
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const app = resolve(process.argv[2]);
assert.ok(existsSync(join(app, 'Contents/Resources/check-link.js')), 'Build a check app first');
const root = mkdtempSync('/private/tmp/or3-workspace-');
const data = join(root, 'data');
const servers = [];
let mac;

/** What the server's page tries. It runs with everything a hacked OR3 website would have. */
const PAGE = `<!doctype html><title>OR3</title><a id=out href="https://example.org/">out</a><script>
const mac = window.__OR3_THIS_MAC__, results = {};
addEventListener('message', (event) => (results[event.data.from] = event.data.got));
const frame = (from, src) => { const el = document.createElement('iframe'); el.src = src; document.body.append(el); };
window.checkMac = async (step) => {
    const [name, value] = step.split(' ');
    if (name === 'bridge') return JSON.stringify({ desktop: typeof window.__OR3_DESKTOP__, owner: typeof window.webkit?.messageHandlers?.or3,
        tauri: typeof window.__TAURI_INTERNALS__, mac: mac && Object.keys(mac).sort().join(), agent: navigator.userAgent.includes('OR3Mac') });
    if (name === 'path') return location.pathname + location.search;
    if (name === 'take') return JSON.stringify(await mac.takeSignIn());
    if (name === 'frames') {
        if (!document.querySelector('iframe')) { frame('own', '/frame?own'); frame('other', value + '/frame?other'); }
        return results.own && results.other && JSON.stringify(results);
    }
    if (name === 'keep') { localStorage.setItem('kept', value); sessionStorage.setItem('trip', value); document.cookie = 'kept=' + value + '; path=/'; return 'ok'; }
    if (name === 'kept') return JSON.stringify([localStorage.getItem('kept'), sessionStorage.getItem('trip'), document.cookie]);
    if (name === 'go') { setTimeout(() => location.assign(value)); return 'ok'; }
    if (name === 'click') { document.querySelector('#out').click(); return 'ok'; }
    if (name === 'agents') { mac.showAgents(); return 'ok'; }
    if (name === 'sign') { mac.signIn(); return 'ok'; }
    if (name === 'refuse') {
        const send = (message) => webkit.messageHandlers.or3mac.postMessage(message).then(() => 'taken', () => 'refused');
        return (await Promise.all([{ cmd: 'request', id: 1, method: 'GET', path: '/api/state' }, { cmd: 'settings', change: {} }, { cmd: 'server', action: 'forget' },
            { cmd: 'data', id: 99, data: 'AA==' }, { cmd: 'execute' }, 'open', null].map(send))).join();
    }
    if (name === 'pipe') return new Promise((done) => {
        // Nonsense in, and the connector ends the pipe instead of falling over.
        const pipe = mac.openPipe({ message() {}, ended: (reason) => done('ended ' + reason) });
        void pipe.send('/w==');
    });
    return 'failed';
};
</script>`;
const FRAME = `<!doctype html><script>(async () => {
    const got = { mac: typeof window.__OR3_THIS_MAC__, desktop: typeof window.__OR3_DESKTOP__, sent: 'none' };
    const port = window.webkit?.messageHandlers?.or3mac;
    if (port) got.sent = await Promise.race([port.postMessage({ cmd: 'takeSignIn' }).then(() => 'taken', () => 'refused'), new Promise((r) => setTimeout(r, 3000, 'silent'))]);
    parent.postMessage({ from: location.search.slice(1), got }, '*');
})()</script>`;

async function listen(server, port = 0) {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
    return server.address().port;
}
function stop(server) {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
}
function pretend(info, extra = {}) {
    const posted = [];
    const server = createServer(async (request, response) => {
        const path = request.url.split('?')[0];
        const json = (body) => response.setHeader('content-type', 'application/json').end(JSON.stringify(body));
        if (extra[path]) return extra[path](request, response);
        if (path === '/api/server-info' && info) return json(info);
        if (path === '/api/agents/link-offers') {
            let body = '';
            for await (const chunk of request) body += chunk;
            posted.push({ body, intent: request.headers['x-or3-agents-intent'], cookie: request.headers.cookie, origin: request.headers.origin });
            return json({ expiresAt: 1 });
        }
        if (path.startsWith('/api/')) return void response.writeHead(404).end();
        response.setHeader('content-type', 'text/html').end(path === '/frame' ? FRAME : PAGE);
    });
    return { server, posted };
}

const file = (name) => join(data, name);
function put(name, text) {
    writeFileSync(file(name + '.new'), text);
    renameSync(file(name + '.new'), file(name));
}
async function until(check, label, seconds = 20) {
    for (let i = 0; i < seconds * 10; i++) {
        const result = await check();
        if (result) return result;
        await delay(100);
    }
    throw Error('Timed out waiting for ' + label);
}
async function take(name) {
    await until(() => {
        assert.equal(mac.exitCode, null, 'The app exited early');
        return existsSync(file(name));
    }, name);
    const text = readFileSync(file(name), 'utf8');
    rmSync(file(name));
    return text;
}
async function step(name) {
    return until(async () => {
        put('step', name);
        const result = await take('result');
        return result === 'pending' || result === 'failed' ? null : result;
    }, name);
}
/** A step with no answer. */
async function act(name) {
    put('step', name);
    await until(() => !existsSync(file('step')), name);
}
const page = (name) => step('page ' + name);
const ask = async (request) => JSON.parse(await step('server ' + JSON.stringify(request)));
const see = (name, value) => until(async () => (await step(name)) === value, `${name} to be ${value}`);
const where = (wanted) => until(async () => (await step('where')).startsWith(wanted), 'window ' + wanted);

async function start(args = []) {
    mac = spawn(join(app, 'Contents/MacOS/OR3'), args, {
        env: { HOME: root, OR3_AGENT_DATA_DIR: data, OR3_CHECK_OFF_SCREEN: process.env.OR3_CHECK_OFF_SCREEN ?? '', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/sh', OR3_CHECK_LINK: '1', OR3_CHECK_SITE: '1' },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    mac.log = '';
    mac.stderr.on('data', (chunk) => (mac.log += chunk));
    await until(() => existsSync(file('desktop.sock')), 'the connector', 60);
}
async function quit() {
    const ended = once(mac, 'exit');
    put('step', 'quit');
    assert.equal((await ended)[0], 0);
}

let number = 0;
async function test(name, run) {
    const from = performance.now();
    await run();
    console.log(`ok ${++number} ${name} (${Math.round(performance.now() - from)} ms)`);
}
const old = { '/api/health': (_, response) => response.setHeader('content-type', 'application/json').end('{"status":"ok","timestamp":"2026-01-01T00:00:00.000Z","uptime":1}') };
try {
    const other = pretend(null, { '/pay': (request, response) => response.writeHead(302, { location: new URL(request.url, 'http://x').searchParams.get('back') + '?paid=1' }).end() });
    const otherOrigin = 'http://localhost:' + (await listen(other.server));
    const main = pretend({ or3: true, name: 'Team OR3', version: '1', accounts: true, appSignIn: true, agentLink: [1], agents: true, relayUrl: 'http://127.0.0.1:9/' }, {
        '/bounce': (_, response) => response.writeHead(302, { location: `${otherOrigin}/pay?back=${origin}/back` }).end(),
    });
    const port = await listen(main.server);
    const origin = 'http://127.0.0.1:' + port;
    const second = pretend({ or3: true, name: 'Second', version: '1', accounts: false, appSignIn: false, agentLink: [1], agents: false });
    const secondOrigin = 'http://127.0.0.1:' + (await listen(second.server));

    execFileSync('mkdir', ['-p', data]);
    execFileSync('chmod', ['700', data]);
    await start(['-siteOrigin', origin, '-workspaceAgents', 'YES']);

    await test('the app opens on signing in', async () => {
        await see('screen', 'Sign in');
        assert.match(await step('where'), /^agents\|OR3\|/);
        const status = await ask({ action: 'status' });
        assert.deepEqual([status.origin, status.inUse], [origin, false]);
        // The View menu offers the server only once it is used, and Reload only for its page.
        assert.deepEqual([await step(`view 127.0.0.1:${port}`), await step('view Reload')], ['off', 'off']);
        assert.equal(JSON.parse(await step('get /api/link')).available, true, 'the relay came from the server');
    });

    await test('OpenRouter comes back through a port on this Mac, once and only with the right state', async () => {
        const challenge = 'h'.repeat(43), state = 'a'.repeat(32);
        for (const wrong of [`short ${state}`, `${challenge} nope`]) {
            await step('connect ' + wrong);
            await see('signed-in', 'refused');
        }
        await step(`connect ${challenge} ${state}`);
        const url = new URL(await take('sign-in'));
        assert.equal(url.origin + url.pathname, 'https://openrouter.ai/auth');
        assert.deepEqual([url.searchParams.get('code_challenge'), url.searchParams.get('code_challenge_method'), url.searchParams.get('state')], [challenge, 'S256', state]);
        const back = new URL(url.searchParams.get('callback_url'));
        assert.deepEqual([back.protocol, back.hostname, back.pathname], ['http:', 'localhost', '/openrouter']);
        // A browser may open a connection and say nothing on it.
        const quiet = connect(Number(back.port), '127.0.0.1');
        const visit = (path) => fetch(new URL(path, back), { redirect: 'manual' });
        assert.equal((await visit('/favicon.ico')).status, 404);
        for (const wrong of ['/openrouter', `/openrouter?code=good&state=${'b'.repeat(32)}`, `/openrouter?code=a%0d%0ab&state=${state}`]) assert.equal((await visit(wrong)).status, 200, wrong);
        const good = await visit(`/openrouter?code=good-code&state=${state}`);
        assert.deepEqual([good.status, good.headers.get('location')], [302, `or3-mac://openrouter?code=good-code&state=${state}`]);
        quiet.destroy();
        put('signed-in', good.headers.get('location'));
        await see('signed-in', 'code good-code');
        await until(() => visit('/openrouter').then(() => false, () => true), 'the port to close');
    });

    await test('each wrong address gets its own answer', async () => {
        const problem = async (address) => (await ask({ action: 'check', address })).problem;
        const html = 'http://127.0.0.1:' + (await listen(createServer((_, response) => response.setHeader('content-type', 'text/html').end('<h1>Shop</h1>'))));
        const huge = 'http://127.0.0.1:' + (await listen(createServer((_, response) => response.setHeader('content-type', 'application/json').end('{"or3":true,"x":"' + 'x'.repeat(200_000) + '"}'))));
        const moved = 'http://127.0.0.1:' + (await listen(createServer((_, response) => response.writeHead(301, { location: origin + '/api/server-info' }).end())));
        const before = 'http://127.0.0.1:' + (await listen(pretend(null, old).server));
        for (const wrong of ['', '   ', 'not an address', 'https://user:secret@example.org', 'ftp://example.org', 'file:///etc', '?', 'https://']) assert.equal(await problem(wrong), 'address', wrong);
        assert.equal(await problem('http://example.org'), 'insecure');
        assert.equal(await problem('127.0.0.1:1'), 'unreachable');
        assert.equal(await problem(html), 'not_or3');
        assert.equal(await problem(huge), 'not_or3');
        const gone = await ask({ action: 'check', address: moved });
        assert.deepEqual([gone.problem, gone.movedTo], ['moved', origin]);
        const earlier = await ask({ action: 'check', address: before });
        assert.deepEqual([earlier.problem, earlier.old], [undefined, true]);
        // A look-alike name shows what it really is. Nothing is there, which is all we need.
        assert.equal((await ask({ action: 'check', address: 'https://οr3.invalid' })).origin, new URL('https://οr3.invalid').origin);
        const clean = await ask({ action: 'check', address: `  127.0.0.1:${port}/some/path?x#y ` });
        assert.deepEqual([clean.origin, clean.name, clean.problem], [origin, 'Team OR3', undefined]);
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', join(root, 'key'), '-out', join(root, 'cert')], { stdio: 'ignore' });
        const bad = createSecureServer({ key: readFileSync(join(root, 'key')), cert: readFileSync(join(root, 'cert')) }, (_, response) => response.end('{}'));
        assert.equal(await problem('https://localhost:' + (await listen(bad))), 'insecure');
        assert.equal((await ask({ action: 'status' })).inUse, false, 'looking changes nothing');
    });

    let challenge;
    await test('signing in brings back a code that only this app can use', async () => {
        await step('sign-in ');
        const url = new URL(await take('sign-in'));
        assert.deepEqual([url.origin, url.pathname], [origin, '/desktop/sign-in']);
        challenge = url.searchParams.get('challenge');
        const code = 'c'.repeat(43);
        // Another page guessing the way back has the wrong state.
        put('signed-in', `or3-mac://signed-in?code=${code}&state=${'x'.repeat(43)}`);
        assert.equal(JSON.parse(await step('signed-in')).problem, 'sign_in');
        assert.match(await step('where'), /^agents/);
        await step('sign-in ');
        const again = new URL(await take('sign-in'));
        challenge = again.searchParams.get('challenge');
        assert.notEqual(challenge, url.searchParams.get('challenge'));
        put('signed-in', `or3-mac://signed-in?code=${code}&state=${again.searchParams.get('state')}`);
        await where(`workspace|OR3 · 127.0.0.1:${port}|`);
        assert.equal(await page('path'), '/desktop/finish');
        const handed = JSON.parse(await page('take'));
        assert.equal(handed.code, code);
        assert.equal(createHash('sha256').update(handed.verifier).digest('base64url'), challenge);
        assert.equal(await page('take'), 'null', 'given once');
        assert.equal(await step('view Agents on this Mac'), 'ok');
        await where('panel');
        assert.equal(await step(`view 127.0.0.1:${port}`), 'ok');
        await where('workspace');
        assert.equal(await step('view Reload'), 'ok');
        await see('page path', '/desktop/finish');
    });

    await test('the server’s page has the pipe and nothing else', async () => {
        assert.deepEqual(JSON.parse(await page('bridge')),
            { desktop: 'undefined', owner: 'undefined', tauri: 'undefined', mac: 'openPipe,showAgents,signIn,takeSignIn,version', agent: true });
        assert.equal(await page('refuse'), Array(7).fill('refused').join());
        assert.match(await page('pipe'), /^ended /);
        const frames = JSON.parse(await page('frames ' + otherOrigin));
        for (const from of ['own', 'other']) {
            assert.equal(frames[from].mac, 'undefined', from);
            assert.equal(frames[from].desktop, 'undefined', from);
            assert.notEqual(frames[from].sent, 'taken', from);
        }
    });

    await test('links leave, and trips come back to the same page', async () => {
        await page('click');
        await until(() => mac.log.includes('CHECK outside example.org'), 'the browser');
        await page('keep first');
        await page('go ' + otherOrigin + '/pay?back=' + origin + '/back');
        await see('page path', '/back?paid=1');
        assert.deepEqual(JSON.parse(await page('kept')), ['first', 'first', 'kept=first']);
        assert.ok(!mac.log.includes('CHECK trip'), 'a trip with nothing to see shows nothing');
        await page('go /bounce');
        await see('page path', '/back?paid=1');
        await page('go ' + otherOrigin + '/form');
        await until(() => mac.log.includes('CHECK trip ' + new URL(otherOrigin).host), 'the small window');
        assert.equal(await page('path'), '/back?paid=1', 'the workspace never left');
    });

    await test('a signed-in workspace posts the link offer itself', async () => {
        await page('agents');
        await where(`panel|OR3 · 127.0.0.1:${port}|link`);
        await see('screen', 'Agents');
        // Over the workspace, which a click beside it brings back.
        assert.equal(await step('picture'), 'ok');
        await act('beside');
        await where('workspace');
        await page('agents');
        await where('panel');
        // The devices are below the agents, on the same page.
        await act('menu');
        await see('screen', 'Agents');
        await until(async () => (await step('link')) === 'ok', 'the button');
        // No relay answers at that address, so the offer itself is made up.
        const offer = { offerId: 'made-up', route: { provider: 'iroh', version: 1, data: 'made-up' }, endsAt: 1 };
        await step('open-offer ' + JSON.stringify({ origin, offer }));
        await until(() => main.posted.length, 'the offer');
        // The server refuses any other field, and calls the end time something else.
        assert.deepEqual(JSON.parse(main.posted[0].body), { offerId: offer.offerId, route: offer.route, expiresAt: offer.endsAt });
        assert.deepEqual([main.posted[0].intent, main.posted[0].cookie], ['link', 'kept=first']);
    });

    await test('a server that stops answering shows our screen, never an empty workspace', async () => {
        await act('show');
        await where('workspace');
        await stop(main.server);
        await page('go /');
        await where('agents');
        await see('screen', `Can’t reach 127.0.0.1:${port}`);
        await step('press [data-try-server]');
        assert.equal((await ask({ action: 'status' })).problem, 'unreachable');
        await listen(main.server, port);
        await step('press [data-try-server]');
        await where('workspace');
        assert.equal(JSON.parse(await page('kept'))[0], 'first', 'still the same person');
    });

    await test('another server starts empty, and takes the relay with it', async () => {
        await page('agents');
        await step('sign-in ' + secondOrigin);
        await where(`workspace|OR3 · ${new URL(secondOrigin).host}|`);
        assert.equal(JSON.parse(await page('kept'))[0], null);
        await page('keep second');
        await until(async () => { await page('agents'); return !JSON.parse(await step('get /api/link')).available; }, 'no relay');
        await until(async () => !(await step('where')).endsWith('link'), 'Link your device to go from the menu');
        await step('sign-in ' + origin);
        const url = new URL(await take('sign-in'));
        put('signed-in', `or3-mac://signed-in?code=${'d'.repeat(43)}&state=${url.searchParams.get('state')}`);
        await where(`workspace|OR3 · 127.0.0.1:${port}|`);
        assert.equal(JSON.parse(await page('kept'))[0], 'first');
    });

    await test('the page can start signing in again, and removing the server deletes what it kept', async () => {
        await page('sign');
        const url = new URL(await take('sign-in'));
        assert.equal(url.origin, origin);
        put('signed-in', 'or3-mac://signed-in?error=1');
        await where('agents');
        await see('screen', 'Signing in didn’t finish');
        await ask({ action: 'forget' });
        const status = await ask({ action: 'status' });
        assert.deepEqual([status.inUse, status.origin], [false, 'https://or3.chat']);
        await step('sign-in ' + origin);
        const back = new URL(await take('sign-in'));
        put('signed-in', `or3-mac://signed-in?code=${'e'.repeat(43)}&state=${back.searchParams.get('state')}`);
        await where('workspace');
        assert.deepEqual(JSON.parse(await page('kept')), [null, null, '']);
    });

    await test('a sign-in that was given up changes nothing when the server answers after all', async () => {
        let answer;
        const slow = pretend(null, { '/api/server-info': (_, response) => {
            answer = () => response.setHeader('content-type', 'application/json').end(JSON.stringify({ or3: true, name: 'Slow', version: '1', accounts: false, appSignIn: false, agentLink: [1], agents: false }));
        } });
        // The app only signs in from its own screens while they are open.
        await page('agents');
        await where('panel');
        await step('sign-in http://127.0.0.1:' + (await listen(slow.server)));
        await until(() => answer, 'the question');
        await ask({ action: 'cancel' });
        answer();
        await delay(700);
        assert.equal((await ask({ action: 'status' })).origin, origin);
        await where(`panel|OR3 · 127.0.0.1:${port}|`);
    });
    await quit();
    assert.ok(!mac.log.includes('CHECK forced stop'));

    await test('without the experiment the page can’t reach the agents, and a second start remembers the server', async () => {
        await start(['-siteOrigin', origin, '-workspace', origin]);
        await where('workspace');
        assert.match(JSON.parse(await page('bridge')).mac, /^showAgents,(signIn,)?takeSignIn,version$/);
        assert.equal(await page('refuse'), Array(7).fill('refused').join());
    });

    // macOS puts real dialogs in the middle of the screen.
    if (process.env.OR3_CHECK_OFF_SCREEN !== '1') await test('a dialog holds nothing up, waits its turn and can be taken back', async () => {
        put('step', 'dialogs');
        assert.equal(await take('result'), 'three no,one,one no,two,two no');
    });

    await test('logging out waits for an answer, and then for the connector', async () => {
        const kept = () => mac.log.split('CHECK quit to log out').length - 1;
        await act('log out working');
        await until(() => kept() === 1 && mac.log.includes('CHECK dialog restart'), 'the question');
        await delay(500);
        // The check build answers "Keep working".
        await where('workspace');
        const ended = once(mac, 'exit');
        await act('log out');
        assert.equal((await ended)[0], 0);
        assert.equal(kept(), 2);
        assert.ok(mac.log.includes('CHECK connector exit 0'));
    });
} catch (error) {
    console.error(mac?.log.split('\n').filter((line) => line.includes('CHECK')).slice(-20).join('\n'));
    throw error;
} finally {
    if (mac?.exitCode === null) mac.kill('SIGTERM');
    for (const server of servers) { server.closeAllConnections?.(); server.close(); }
    await delay(1500);
    rmSync(root, { recursive: true, force: true });
    // The app keeps settings for this folder under its hash, in macOS's own place for them.
    const settings = 'net.or3.check.' + createHash('sha256').update(data).digest('hex').slice(0, 12);
    try { execFileSync('defaults', ['delete', settings], { stdio: 'ignore' }); } catch { /* Never written. */ }
    rmSync(join(homedir(), 'Library/Preferences', settings + '.plist'), { force: true });
}
