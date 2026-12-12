import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAuth } from '../src/auth.mjs';
import { locked } from '../src/credential-store.mjs';

const pair = (value) => ({
    token_type: 'Bearer', access_token: 'or3_at_' + value, refresh_token: 'or3_rt_' + value, expires_in: 900,
});
const sha = (value) => createHash('sha256').update(value);
const expired = { accessToken: 'or3_at_before', refreshToken: 'or3_rt_before', expiresAt: 1 };
const run = async (testBody) => {
    const home = await mkdtemp(join(tmpdir(), 'or3-auth-'));
    const previous = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = home;
    const directory = join(home, 'or3-marketplace');
    const progress = [];
    const calls = [];
    const mock = { respond: () => ({ status: 500, body: {} }) };
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const data = Buffer.concat(chunks).toString();
        const params = req.url.endsWith('/token') ? Object.fromEntries(new URLSearchParams(data)) : JSON.parse(data);
        calls.push({ path: req.url, params });
        const { status = 200, body, headers } = await mock.respond(req.url.slice('/api/v1/oauth/'.length), params);
        res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    });
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const origin = 'http://127.0.0.1:' + server.address().port;
        const path = join(directory, 'session-' + sha(origin).digest('hex').slice(0, 16) + '.json');
        const auth = (args = {}, options = {}) => createAuth({
            origin, noBrowser: true, nonInteractive: true, credentialStore: 'file',
            progress: line => progress.push(line), ...args,
        }, options);
        await mkdir(directory, { mode: 0o700 });
        await testBody({ origin, path, directory, calls, progress, auth, mock });
    } finally {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = previous;
        await rm(home, { recursive: true, force: true });
    }
};

function authorize(mock, deny = false) {
    let challenge;
    const callbacks = [];
    const statuses = [];
    mock.respond = (endpoint, params) => {
        if (endpoint === 'authorize') {
            challenge = params;
            callbacks.push((async () => {
                const url = new URL(params.redirect_uri);
                url.searchParams.set('code', 'or3_ac_fake');
                url.searchParams.set('state', 'wrong');
                statuses.push((await fetch(url)).status);
                url.searchParams.set('state', params.state);
                url.searchParams.append('state', 'other');
                statuses.push((await fetch(url)).status);
                url.searchParams.set('state', params.state);
                if (deny) {
                    url.searchParams.delete('code');
                    url.searchParams.set('error', 'access_denied');
                }
                statuses.push((await fetch(url)).status);
            })());
            return { body: { id: 'coa_fake' } };
        }
        if (endpoint === 'revoke') return { body: { revoked: true } };
        return { body: pair('new') };
    };
    return async () => {
        await Promise.all(callbacks);
        assert.deepEqual(statuses, [400, 400, 200]);
        return challenge;
    };
}

test('PKCE checks exact state, persists a private session, reuses it and revokes on logout', () => run(async context => {
    const { auth, mock, path, directory, progress, calls } = context;
    const challenge = authorize(mock);
    const client = auth();
    await client.login();
    const params = await challenge();
    assert.equal(params.code_challenge_method, 'S256');
    assert.equal(params.code_challenge, sha(calls[1].params.code_verifier).digest('base64url'));
    assert.equal(params.redirect_uri, calls[1].params.redirect_uri);
    assert.equal(calls[1].params.grant_type, 'authorization_code');
    assert.equal(calls[1].params.code, 'or3_ac_fake');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    await auth().login();
    assert.equal(await client.authorization(), 'Bearer or3_at_new');
    assert.equal(calls.length, 2);
    assert.doesNotMatch(progress.join('\n'), /or3_(at|ac|rt)_/);
    await client.logout();
    assert.equal(calls.at(-1).params.refresh_token, 'or3_rt_new');
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { store: 'file' });
    assert.match(progress.at(-1), /--credential-store system --switch/);
    await assert.rejects(client.authorization(), { code: 'login-required' });
}));

test('cancelling browser sign-in exits immediately without replacing a healthy session', () => run(async ({ auth, mock, path, calls }) => {
    await writeFile(path, JSON.stringify({ ...expired, expiresAt: Date.now() + 60_000 }), { mode: 0o600 });
    const challenge = authorize(mock, true);
    const client = auth();
    await assert.rejects(client.login({ force: true }), { code: 'login-cancelled' });
    await challenge();
    assert.equal(await client.authorization(), 'Bearer or3_at_before');
    assert.equal(calls.length, 1);
}));

test('an explicit device login prints the local verification URL and expiry without disclosing the device secret', () => run(async context => {
    const { auth, origin, mock, progress } = context;
    mock.respond = (endpoint) => endpoint === 'device/code' ? {
        body: { device_code: 'or3_dc_secret', user_code: 'ABCDEFGH-IJKLMNOP', verification_uri: origin + '/device',
            verification_uri_complete: 'https://other.invalid/?secret', expires_in: 60, interval: 1 },
    } : { body: pair('device') };
    const client = auth({ device: true, noBrowser: false });
    await client.login();
    assert.equal(await client.authorization(), 'Bearer or3_at_device');
    assert.match(progress[0], /\/device\?code=ABCDEFGH-IJKLMNOP/);
    assert.match(progress[1], /60 seconds/);
    assert.doesNotMatch(progress.join('\n'), /other\.invalid|secret|or3_(at|rt|dc)_/);
}));

test('noninteractive missing sessions return a safe action without network or browser calls', () => run(async ({ auth, calls, progress }) => {
    const client = auth({ noBrowser: false });
    await assert.rejects(client.login(), err => err.code === 'login-required' && /login --device/.test(err.nextCommand));
    await assert.rejects(client.authorization(), { code: 'login-required' });
    assert.equal(calls.length, 0);
    assert.deepEqual(progress, []);
    assert.throws(() => client.openBrowser('https://other.invalid'), { code: 'invalid-response' });
    assert.throws(() => auth({ origin: 'http://remote.invalid' }), { code: 'invalid-origin' });
}));

function child(origin) {
    const script = [
        'import { createAuth } from ' + JSON.stringify(new URL('../src/auth.mjs', import.meta.url).href),
        'const auth = createAuth({origin: ' + JSON.stringify(origin) + ', credentialStore: "file"})',
        'if (await auth.authorization() !== "Bearer or3_at_rotated") process.exitCode = 1',
    ].join(';\n');
    return new Promise((resolve, reject) => {
        const processChild = spawn('bun', ['-e', script], { stdio: 'ignore' });
        processChild.on('error', reject);
        processChild.on('close', code => code === 0 ? resolve() : reject(new Error('Refresh subprocess failed ' + code)));
    });
}

test('concurrent CLI processes rotate once, then reread the new credential under lock', () => run(async ({ mock, path, calls, origin }) => {
    await writeFile(path, JSON.stringify(expired), { mode: 0o600 });
    mock.respond = async () => {
        await new Promise(resolve => setTimeout(resolve, 175));
        return { body: pair('rotated') };
    };
    await Promise.all([child(origin), child(origin)]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params.grant_type, 'refresh_token');
    assert.equal(calls[0].params.refresh_token, 'or3_rt_before');
    assert.equal(JSON.parse(await readFile(path, 'utf8')).refreshToken, 'or3_rt_rotated');
}));

test('a sign-in switch cannot redirect an in-flight operation to another account', () => run(async ({ auth, path }) => {
    const client = auth();
    await writeFile(path, JSON.stringify({ ...expired, expiresAt: Date.now() + 60_000 }), { mode: 0o600 });
    assert.equal(await client.authorization(), 'Bearer or3_at_before');
    await writeFile(path, JSON.stringify({ ...expired, refreshToken: 'or3_rt_other' }), { mode: 0o600 });
    await assert.rejects(client.authorization(), { code: 'login-changed' });
}));

test('system credentials are per origin and never copied to disk or printed', () => run(async ({ auth, mock, directory, origin, progress }) => {
    const items = new Map();
    const secrets = {
        get: async ({ name }) => items.get(name) ?? null,
        set: async ({ name, value }) => items.set(name, value),
        delete: async ({ name }) => items.delete(name),
    };
    const challenge = authorize(mock);
    const client = auth({ credentialStore: 'system' }, { secrets });
    await client.login();
    await challenge();
    assert.deepEqual(await readdir(directory), []);
    assert.match(items.get(origin), /or3_rt_new/);
    assert.equal(await client.authorization(), 'Bearer or3_at_new');
    await assert.rejects(auth({ origin: 'https://other.invalid', credentialStore: 'system' }, { secrets }).authorization(), { code: 'login-required' });
    await client.logout();
    assert.equal(items.size, 0);
    const locked = auth({ credentialStore: 'system' }, { secrets: { get: async () => { throw new Error('or3_rt_secret'); } } });
    await assert.rejects(locked.login(), err => err.code === 'credential-store-unavailable' && !err.message.includes('secret'));
    assert.doesNotMatch(progress.join('\n'), /or3_(at|rt|ac)_/);
}));

test('invalid grants clear the session, transient errors preserve it, and redirects never forward refresh credentials', () => run(async context => {
    const { auth, mock, path, calls } = context;
    await writeFile(path, JSON.stringify(expired), { mode: 0o600 });
    mock.respond = () => ({ status: 307, headers: { location: '/unexpected' } });
    await assert.rejects(auth().authorization(), { code: 'login-unavailable' });
    assert.equal(calls.length, 1);
    mock.respond = () => ({ status: 500, body: { message: 'or3_rt_before' } });
    await assert.rejects(auth().authorization(), err => err.code === 'login-unavailable' && !err.message.includes('or3_rt_before'));
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), expired);
    mock.respond = () => ({ status: 400, body: { data: { error: { code: 'invalid_grant' } } } });
    await assert.rejects(auth().authorization(), { code: 'login-required' });
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { store: 'file' });
}));

test('rejects public and redirected credential paths', () => run(async ({ auth, directory, path }) => {
    await writeFile(path, JSON.stringify(expired), { mode: 0o600 });
    await chmod(path, 0o644);
    await assert.rejects(auth().authorization(), { code: 'credential-store-unsafe' });
    await rm(path);
    await symlink(join(directory, 'other'), path);
    await assert.rejects(auth().authorization(), { code: 'credential-store-unsafe' });
    await symlink(directory, path + '.lock');
    await assert.rejects(auth().authorization(), { code: 'credential-store-unsafe' });
}));

test('logout clears local credentials even when remote revocation fails', () => run(async ({ auth, path, mock }) => {
    await writeFile(path, JSON.stringify(expired), { mode: 0o600 });
    mock.respond = () => ({ status: 503, body: { message: 'or3_rt_before' } });
    await assert.rejects(auth().logout(), err => err.code === 'logout-unconfirmed' && !err.message.includes('or3_rt_before'));
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { store: 'file' });
}));

test('credentials are not sent to a provider-specified device link', () => run(async ({ auth, mock, progress, calls }) => {
    mock.respond = () => ({ body: { device_code: 'or3_dc_private', user_code: 'ABCDEFGH-IJKLMNOP',
        verification_uri: 'https://wrong.invalid/device', expires_in: 60, interval: 1 } });
    await assert.rejects(auth({ device: true }).login(), { code: 'invalid-response' });
    assert.equal(calls.length, 1);
    assert.deepEqual(progress, []);
}));

test('an invalid local session can be replaced through login without manual deletion', () => run(async ({ auth, mock, path }) => {
    await writeFile(path, '{"refreshToken":"broken', { mode: 0o600 });
    await assert.rejects(auth().authorization(), { code: 'login-required' });
    const challenge = authorize(mock);
    await auth().login();
    await challenge();
    assert.equal(await auth().authorization(), 'Bearer or3_at_new');
}));

for (const reason of ['logout', 'invalid_grant']) {
    test(reason + ' cannot silently reveal a previous system account', () => run(async ({ auth, path, mock, calls }) => {
        const previous = { CI: process.env.CI, store: process.env.OR3_MARKETPLACE_CREDENTIAL_STORE };
        delete process.env.CI;
        delete process.env.OR3_MARKETPLACE_CREDENTIAL_STORE;
        let system = JSON.stringify({ accessToken: 'or3_at_hidden', refreshToken: 'or3_rt_hidden', expiresAt: Date.now() + 90_000 });
        let reads = 0;
        const secrets = {
            get: async () => { reads++; return system; },
            set: async ({ value }) => { system = value; },
            delete: async () => { system = null; },
        };
        try {
            await writeFile(path, JSON.stringify(expired), { mode: 0o600 });
            const inFile = auth({ credentialStore: 'file' }, { secrets });
            const defaultClient = () => auth({ credentialStore: undefined }, { secrets });
            const inSystem = () => auth({ credentialStore: 'system' }, { secrets });
            await assert.rejects(inSystem().authorization(), { code: 'credential-store-mismatch' });
            if (reason === 'logout') {
                mock.respond = () => ({ body: { revoked: true } });
                await inFile.logout();
            } else {
                mock.respond = () => ({ status: 400, body: { error: 'invalid_grant' } });
                await assert.rejects(inFile.authorization(), { code: 'login-required' });
            }
            await assert.rejects(defaultClient().authorization(), { code: 'login-required' });
            await defaultClient().logout();
            assert.equal(reads, 0);
            assert.equal(calls.length, 1);
            assert.equal(calls[0].params.refresh_token, 'or3_rt_before');
            await assert.rejects(inSystem().authorization(),
                err => err.code === 'credential-store-mismatch' && err.nextCommand.includes('--credential-store system --switch'));
            const challenge = authorize(mock);
            await inSystem().login({ force: true });
            await challenge();
            assert.equal(calls.at(-1).params.refresh_token, 'or3_rt_hidden');
            assert.equal(await defaultClient().authorization(), 'Bearer or3_at_new');
            await assert.rejects(stat(path), { code: 'ENOENT' });
        } finally {
            if (previous.CI === undefined) delete process.env.CI;
            else process.env.CI = previous.CI;
            if (previous.store === undefined) delete process.env.OR3_MARKETPLACE_CREDENTIAL_STORE;
            else process.env.OR3_MARKETPLACE_CREDENTIAL_STORE = previous.store;
        }
    }));
}

test('a previous owner with this recycled PID cannot block a new login', () => run(async ({ path }) => {
    const lock = path + '.lock';
    const marker = join(lock, process.pid + '-' + 'a'.repeat(24));
    await mkdir(lock, { mode: 0o700 });
    await writeFile(marker, '', { mode: 0o600 });
    await utimes(marker, new Date(0), new Date(0));
    assert.equal(await locked(lock, async () => 'owned'), 'owned');
    await assert.rejects(stat(lock), { code: 'ENOENT' });
}));

test('active lock owners keep exclusive access under same-process contention', () => run(async ({ path }) => {
    const order = [];
    let second;
    await locked(path + '.lock', async () => {
        order.push('first');
        const [owner] = await readdir(path + '.lock');
        await utimes(join(path + '.lock', owner), new Date(0), new Date(0));
        second = locked(path + '.lock', async () => order.push('second'));
        await new Promise(resolve => setTimeout(resolve, 120));
        order.push('release');
    });
    await second;
    assert.deepEqual(order, ['first', 'release', 'second']);
}));
