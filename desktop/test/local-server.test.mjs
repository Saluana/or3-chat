import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const randomKey = () => randomBytes(32).toString('hex');
function privateDir(t) {
    const directory = mkdtempSync(join(tmpdir(), 'or3-mac-test-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
}

async function run(t, resources, input, expectFailure = false) {
    const binary = join(resources, 'bin/node');
    const child = spawn(existsSync(binary) ? binary : process.execPath, [join(resources, 'local-server.mjs')], {
        cwd: resources, stdio: 'pipe', timeout: 40_000, killSignal: 'SIGKILL',
        env: { PATH: '/usr/bin:/bin', OR3_MANAGED_VAULT_CONFIG: 'invalid', NUXT_SECRETS_PROVIDER: 'invalid' },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const closed = once(child, 'close');
    const stop = async () => {
        child.stdin.end();
        const [code] = await closed;
        assert.equal(code, expectFailure ? 1 : 0);
        assert.ok(!stdout.includes(input.key) && !stderr.includes(input.key));
        assert.equal(stdout.split('\n').length, expectFailure ? 1 : 2);
    };
    const crash = async () => {
        assert.ok(child.kill('SIGKILL'));
        const [, signal] = await closed;
        assert.equal(signal, 'SIGKILL');
    };
    t.after(() => { if (child.exitCode == null && !child.signalCode) child.kill('SIGKILL'); });
    const firstLine = new Promise(resolve => child.stdout.on('data', () => {
        if (stdout.includes('\n')) resolve(JSON.parse(stdout));
    }));
    child.stdin.write(JSON.stringify(input) + '\n');
    if (expectFailure) return stop();
    const result = await Promise.race([firstLine, closed.then(() => null)]);
    assert.ok(result, 'server closed before the handoff');
    assert.match(result.origin, /^https:\/\/127\.0\.0\.1:\d+$/);
    return { ...result, stop, crash, logged: value => stdout.includes(value) || stderr.includes(value) };
}

test('a fresh installation requires private, empty storage, Keychain material and an explicit start', async t => {
    const directory = privateDir(t);
    const key = randomKey();
    await run(t, desktop, { key, directory, resume: true }, true);
    await run(t, desktop, { key: 'malformed', directory }, true);
    chmodSync(directory, 0o755);
    await run(t, desktop, { key, directory }, true);
    chmodSync(directory, 0o700);
    assert.deepEqual(readdirSync(directory), []);
    writeFileSync(join(directory, 'auth.sqlite'), 'existing');
    await run(t, desktop, { key, directory }, true);
    assert.deepEqual(readdirSync(directory), ['auth.sqlite']);
});

async function call({ origin, certificate }, route, body, headers = {}) {
    const ca = new X509Certificate(Buffer.from(certificate, 'base64')).toString();
    const req = request(origin + route, {
        ca, agent: false, method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(10_000),
        headers: { origin, 'x-or3-desktop-intent': 'sign-in', 'content-type': 'application/json', ...headers },
    });
    const pending = once(req, 'response');
    req.end(body && JSON.stringify(body));
    const [response] = await pending;
    let data = '';
    for await (const chunk of response) data += chunk;
    return { status: response.statusCode, cookies: response.headers['set-cookie'] || [], data };
}

async function exchange(server) {
    const { code, verifier } = server;
    const session = await call(server, '/api/desktop/session', { code, verifier });
    assert.equal(session.status, 200);
    assert.ok(session.cookies.some(line => /Secure/i.test(line)));
    const cookie = session.cookies.map(line => line.split(';')[0]).join('; ');
    const response = await call(server, '/api/auth/session', undefined, { cookie });
    assert.equal(response.status, 200);
    const account = JSON.parse(response.data);
    assert.equal(account.appAccessAllowed, true);
    assert.equal(account.secretStoreEnabled, true);
    assert.ok(account.session.workspace.id);
    return { cookie, id: account.session.workspace.id, account: JSON.stringify([account.session.provider, account.session.user.id]) };
}

// OR3_MAC_SERVER_RESOURCES=desktop/stage/Resources node --test desktop/test/local-server.test.mjs
const bundle = process.env.OR3_MAC_SERVER_RESOURCES;
test('packaged Mac server starts offline, signs in, resumes and refuses lost state', { skip: !bundle }, async t => {
    // Isolate the staged build from the repository's node_modules and any local .env.
    const resources = privateDir(t);
    for (const name of ['local-server.mjs', 'local-server-identity.mjs', 'local-server-access.mjs', 'local-server-backup.mjs', 'local-server.cnf', 'local-server', 'bin/node']) {
        const path = resolve(bundle, name);
        if (name === 'bin/node' && !existsSync(path)) continue;
        cpSync(path, join(resources, name), { recursive: true, verbatimSymlinks: true });
    }
    const directory = privateDir(t);
    const input = { directory, key: randomKey() };
    const server = await run(t, resources, input);
    const { id, cookie, account } = await exchange(server);
    const binary = join(resources, 'bin/node');
    const readAccess = action => JSON.parse(execFileSync(existsSync(binary) ? binary : process.execPath, [join(resources, 'local-server-access.mjs')], {
        input: JSON.stringify({ key: input.key, action }) + '\n', encoding: 'utf8',
    }));
    const { email, password, ...admin } = readAccess('credentials');
    assert.deepEqual(readAccess('admin'), admin);
    assert.equal((await call(server, '/api/basic-auth/sign-in', { email, password })).status, 200);
    assert.equal((await call(server, '/api/admin/auth/session', undefined, { cookie })).status, 401);
    const login = await call(server, '/api/admin/auth/login', { username: admin.adminUsername, password: admin.adminPassword }, { 'x-or3-admin-intent': 'admin' });
    assert.equal(login.status, 200);
    const session = login.cookies.find(line => line.startsWith('__Host-or3_admin='));
    assert.ok(session && /HttpOnly/i.test(session) && /Path=\/(;|$)/i.test(session));
    const headers = { cookie: session.split(';')[0] };
    for (const path of ['/admin', '/api/admin/auth/session', '/api/admin/workspaces'])
        assert.equal((await call(server, path, undefined, headers)).status, 200, path);
    const remotePlugins = async () => {
        const page = await call(server, '/api/admin/plugins-page', undefined, headers);
        assert.equal(page.status, 200);
        return JSON.parse(page.data).remotePlugins;
    };
    assert.deepEqual(await remotePlugins(), { mode: 'owner', selected: [], users: [] });
    const savedPolicy = await call(server, '/api/admin/plugins/remote-access',
        { mode: 'disabled', selected: [] }, { ...headers, 'x-or3-admin-intent': 'admin' });
    assert.equal(savedPolicy.status, 200);
    assert.equal((await remotePlugins()).mode, 'disabled');
    const policy = await call(server, '/api/admin/agents-policy', undefined, headers);
    assert.equal(policy.status, 200);
    assert.equal(JSON.parse(policy.data).experimentalAgentsEnabled, true);
    const publicPolicy = await call(server, '/api/agents/policy');
    assert.equal(publicPolicy.status, 200);
    assert.equal(JSON.parse(publicPolicy.data).instanceEnabled, true);
    assert.ok(!server.logged(password) && !server.logged(admin.adminPassword));
    const key = 'sk-or-v1-' + randomKey();
    const credentials = (target, body) => call(target, '/api/openrouter/credentials', body, {
        cookie, 'x-or3-cloud-intent': 'mutation', 'x-or3-account': account,
    });
    const saved = await credentials(server, { operation: 'save', key });
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(saved.data), { connected: true, persisted: true });
    assert.equal((await call(server, '/api/server-info', undefined, { host: '127.0.0.1:1' })).status, 403);
    assert.equal((await call(server, '/api/server-info')).status, 200);
    await run(t, resources, input, true);
    await server.stop();
    assert.ok(!server.logged(key));
    for (const file of ['auth.sqlite', 'sync.sqlite', 'secrets.sqlite', 'server.json'])
        assert.ok(!readFileSync(join(directory, file)).includes(key));
    assert.ok(!readFileSync(join(directory, 'server.json'), 'utf8').includes(input.key));
    await run(t, resources, { ...input, key: randomKey() }, true);
    const resumed = await run(t, resources, { ...input, resume: true });
    assert.equal(resumed.origin, server.origin);
    assert.notEqual(resumed.certificate, server.certificate);
    assert.ok(!resumed.code && !resumed.verifier);
    const response = await call(resumed, '/api/auth/session', undefined, { cookie });
    assert.equal(JSON.parse(response.data).session.workspace.id, id);
    const status = await credentials(resumed, { operation: 'status' });
    assert.deepEqual(JSON.parse(status.data), { connected: true, persisted: true });
    // An unexpected exit must preserve the workspace without a fresh sign-in.
    await resumed.crash();
    const recovered = await run(t, resources, { ...input, resume: true });
    assert.equal(recovered.origin, server.origin);
    assert.ok(!recovered.code && !recovered.verifier);
    const recoveredSession = await call(recovered, '/api/auth/session', undefined, { cookie });
    assert.equal(JSON.parse(recoveredSession.data).session.workspace.id, id);
    assert.equal(JSON.parse((await credentials(recovered, { operation: 'status' })).data).persisted, true);
    await recovered.stop();
    const signedIn = await run(t, resources, input);
    const owner = await exchange(signedIn);
    assert.equal(owner.id, id);
    const newPassword = randomKey();
    assert.equal((await call(signedIn, '/api/basic-auth/change-password', {
        currentPassword: password, newPassword, confirmNewPassword: newPassword,
    }, { cookie: owner.cookie })).status, 200);
    await signedIn.stop();
    const manual = await run(t, resources, input);
    assert.equal(manual.origin, server.origin);
    assert.equal(manual.manualSignIn, true);
    assert.ok(!manual.code && !manual.verifier);
    const loginWithPassword = await call(manual, '/api/basic-auth/sign-in', { email, password: newPassword });
    assert.equal(loginWithPassword.status, 200);
    const manualCookie = loginWithPassword.cookies.map(line => line.split(';')[0]).join('; ');
    const sessionAfterChange = await call(manual, '/api/auth/session', undefined, { cookie: manualCookie });
    assert.equal(JSON.parse(sessionAfterChange.data).session.workspace.id, id);
    await manual.stop();
    const path = join(privateDir(t), 'changed-password.or3backup');
    const archive = action => execFileSync(existsSync(binary) ? binary : process.execPath, [join(resources, 'local-server-backup.mjs')], {
        input: JSON.stringify({ ...input, action, path }) + '\n', timeout: 15_000,
    });
    const { DatabaseSync } = await import('node:sqlite');
    function history() {
        const db = new DatabaseSync(join(directory, 'sync.sqlite'), { readOnly: true });
        try { return db.prepare('SELECT incarnation FROM sync_history WHERE id = 1').get().incarnation; }
        finally { db.close(); }
    }
    const originalHistory = history();
    archive('backup');
    const secrets = join(directory, 'secrets.sqlite');
    renameSync(secrets, secrets + '.backup');
    await run(t, resources, input, true);
    assert.equal(existsSync(secrets), false);
    archive('restore');
    const restored = await run(t, resources, input);
    assert.equal(restored.manualSignIn, true);
    assert.equal(restored.origin, server.origin);
    assert.notEqual(history(), originalHistory);
    archive('commit');
    assert.equal(readFileSync(join(directory, '.reset-workspace'), 'utf8'), server.origin);
    assert.equal((await call(restored, '/api/basic-auth/sign-in', { email, password: newPassword })).status, 200);
    await restored.stop();
});
