// Only the native shell knows this pipe. Its first line supplies Keychain
// material. EOF, including after a shell crash, is the lifetime of the server.
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { derive, localCredentials } from './local-server-identity.mjs';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:https';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function requireState(ok) {
    if (!ok) throw Error('Local server unavailable');
}

function privateItem(path, directory, required) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info && !required) return false;
    requireState(info && info.uid === process.getuid() && !(info.mode & 0o077) &&
        (directory ? info.isDirectory() : info.isFile() && info.nlink === 1 && info.size > 0));
    return true;
}

function installation(directory, key) {
    requireState(typeof key === 'string' && /^[0-9a-f]{64}$/.test(key) && isAbsolute(directory));
    privateItem(directory, true, true);
    const manifest = join(directory, 'server.json');
    const seal = (port, initialized) => createHmac('sha256', derive(key, 'manifest'))
        .update(JSON.stringify([1, port, initialized])).digest('hex');
    let port = 0;
    let initialized = false;
    if (privateItem(manifest, false, false)) {
        const state = JSON.parse(readFileSync(manifest, 'utf8'));
        ({ port, initialized } = state);
        requireState(state.version === 1 && Number.isInteger(port) && port > 1023 && port <= 65535 &&
            typeof initialized === 'boolean' && state.mac === seal(port, initialized));
    } else {
        requireState(readdirSync(directory).length === 0);
    }
    for (const name of ['auth.sqlite', 'sync.sqlite', 'secrets.sqlite']) {
        const path = join(directory, name);
        const exists = privateItem(path, false, initialized);
        for (const suffix of ['-wal', '-shm', '-journal']) {
            const sidecar = lstatSync(path + suffix, { throwIfNoEntry: false });
            if (sidecar) requireState(exists && sidecar.isFile() && sidecar.nlink === 1 && sidecar.uid === process.getuid());
        }
    }
    return {
        port, initialized,
        save(number, ready) {
            const state = JSON.stringify({ version: 1, port: number, initialized: ready, mac: seal(number, ready) });
            // Only one process may create the first manifest. Thereafter its
            // exclusive port binding serializes startup, including recovery.
            const path = port ? manifest + '.' + randomBytes(8).toString('hex') : manifest;
            writeFileSync(path, state, { mode: 0o600, flag: 'wx', flush: true });
            if (port) renameSync(path, manifest);
            port = number;
        },
    };
}

function configure(directory, key, initialized) {
    process.chdir(directory);
    for (const name of ['storage', 'admin', 'extensions']) {
        const path = join(directory, name);
        if (!privateItem(path, true, initialized)) mkdirSync(path, { mode: 0o700 });
    }
    const { email, password, adminUsername, adminPassword } = localCredentials(key);
    const environment = {
        PATH: '/usr/bin:/bin', HOME: directory, NODE_ENV: 'production',
        SSR_AUTH_ENABLED: 'true', NUXT_AUTH_BOOTSTRAP_EMAIL: email, OR3_MAC_MANAGED_LOCAL: 'true',
        OR3_BASIC_AUTH_DB_PATH: join(directory, 'auth.sqlite'),
        OR3_BASIC_AUTH_JWT_SECRET: derive(key, 'auth-jwt'),
        OR3_BASIC_AUTH_REFRESH_SECRET: derive(key, 'refresh'),
        OR3_AUTH_INVITE_TOKEN_SECRET: derive(key, 'invite'),
        OR3_SQLITE_DB_PATH: join(directory, 'sync.sqlite'), OR3_SQLITE_DRIVER: 'better-sqlite3',
        OR3_STORAGE_FS_ROOT: join(directory, 'storage'), OR3_STORAGE_FS_TOKEN_SECRET: derive(key, 'storage'),
        OR3_EXTENSIONS_ROOT: join(directory, 'extensions'), OR3_ADMIN_DATA_DIR: join(directory, 'admin'),
        NUXT_ADMIN_AUTH_USERNAME: adminUsername, OR3_ADMIN_USERNAME: adminUsername,
        OR3_ADMIN_PASSWORD: adminPassword, OR3_ADMIN_JWT_SECRET: derive(key, 'admin-jwt'),
        OR3_PLUGIN_MODULE_LOADER_V2_ENABLED: 'true', NUXT_ADMIN_PLUGIN_MODULE_LOADER_V2_ENABLED: 'true',
        OR3_PLUGIN_CONNECTION_SECRET: derive(key, 'plugins'), OR3_LIBRARY_LINK_SECRET: derive(key, 'library'),
        OR3_BACKGROUND_ENCRYPTION_KEY: derive(key, 'jobs'), OR3_WEBHOOKS_ENCRYPTION_KEY: derive(key, 'webhooks'),
        OR3_CONNECT_ENCRYPTION_KEY: derive(key, 'connect'),
        NUXT_SECRETS_PROVIDER: 'embedded', OR3_SECRET_KEY: derive(key, 'embedded-secrets'), OR3_EMBEDDED_SECRETS_PATH: join(directory, 'secrets.sqlite'),
        ...(!initialized && {
            ...(!privateItem(join(directory, 'secrets.sqlite'), false, false) && { OR3_EMBEDDED_SECRETS_INIT: 'true' }),
            OR3_BASIC_AUTH_BOOTSTRAP_EMAIL: email,
            OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD: password,
        }),
    };
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, environment);
    return { email, password };
}

function loopbackTLS() {
    const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    // Apple's system utility reads the ephemeral key from a pipe. Never put
    // the key on disk or install a machine-wide certificate.
    const cert = execFileSync('/usr/bin/openssl', [
        'req', '-new', '-x509', '-key', '/dev/stdin', '-sha256', '-days', '365',
        '-config', fileURLToPath(new URL('./local-server.cnf', import.meta.url)),
    ], { input: privateKey, env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'ignore'] });
    return { key: privateKey, cert };
}

// This request never follows a redirect and trusts only our freshly made
// certificate. A different server on the Mac must never see the password.
function localRequest(origin, cert, permit) {
    return async (path, body, cookie = '') => {
        const req = request(origin + path, {
            method: body ? 'POST' : 'GET', ca: cert, agent: false, signal: AbortSignal.timeout(15_000),
            headers: { origin, cookie, 'content-type': 'application/json', 'x-or3-desktop-intent': 'sign-in',
                'x-or3-mac-setup': permit },
        });
        const pending = once(req, 'response');
        req.end(body && JSON.stringify(body));
        const [response] = await pending;
        let data = '';
        response.setEncoding('utf8');
        for await (const chunk of response) {
            data += chunk;
            requireState(data.length < 1024 * 1024);
        }
        // Existing owners can change their password. Only rejection of the
        // original login can fall back to the provider's normal sign-in page.
        if (path === '/api/basic-auth/sign-in' && response.statusCode === 401) return null;
        requireState(response.statusCode === 200);
        const cookies = (response.headers['set-cookie'] || []).map(line => line.split(';')[0])
            .filter(pair => !pair.endsWith('=')).join('; ');
        return { data: JSON.parse(data), cookies };
    };
}

async function signIn(call, owner, initialized) {
    const login = await call('/api/basic-auth/sign-in', owner);
    if (!login && initialized) return { manualSignIn: true };
    requireState(login);
    const { cookies } = login;
    requireState(cookies);
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const { data: { code } } = await call('/api/desktop/grant', { challenge }, cookies);
    requireState(typeof code === 'string' && /^[\w-]{43}$/.test(code));
    await call('/api/basic-auth/sign-out', {}, cookies);
    return { code, verifier };
}

let server, app, stopping, remote;
async function stop(status) {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 9_000).unref();
    try {
        remote?.close();
        // Drain in-flight writes before the SQLite close hooks. Bound streams
        // so the supervisor finishes before the native shutdown deadline.
        if (server?.listening) {
            const deadline = setTimeout(() => server.closeAllConnections(), 5_000);
            await new Promise(resolve => server.close(resolve));
            clearTimeout(deadline);
        }
        await app?.close();
    } finally {
        process.exit(status);
    }
}

// A restored database can have the same history ID as the copy a phone last saw.
// Rotate it before serving requests. The existing sync engine then quarantines old
// writes and requests a new snapshot. The original folder stays intact for rollback.
async function resetRestoredHistory(directory) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(directory, 'sync.sqlite'));
    try {
        db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
        const id = randomUUID();
        requireState(db.prepare('UPDATE sync_history SET incarnation = ? WHERE id = 1').run(id).changes === 1);
        db.exec('DELETE FROM sync_snapshot_items; DELETE FROM sync_snapshots; DELETE FROM device_cursors');
        const rows = db.prepare('SELECT incarnation FROM sync_history LIMIT 2').all();
        requireState(rows.length === 1 && rows[0].incarnation === id);
        db.exec('COMMIT');
    } finally {
        db.close();
    }
}

async function launch({ directory, key, resume = false }) {
    const state = installation(directory, key);
    requireState(typeof resume === 'boolean' && (!resume || state.initialized));
    const tls = loopbackTLS();
    const permit = randomBytes(32).toString('hex');
    let ready = false;
    server = createServer(tls, (req, res) => {
        if (req.headers.host !== host || !app || (!ready && req.headers['x-or3-mac-setup'] !== permit)) {
            res.writeHead(403).end();
            return;
        }
        delete req.headers['x-or3-mac-setup'];
        app.listener(req, res);
    });
    server.listen(state.port, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const host = '127.0.0.1:' + port;
    const origin = 'https://' + host;
    if (!state.port) state.save(port, false);
    const owner = configure(directory, key, state.initialized);
    app = await import('./local-server/server/index.mjs');
    delete process.env.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD;
    delete process.env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL;
    delete process.env.OR3_EMBEDDED_SECRETS_INIT;
    delete process.env.OR3_SECRET_KEY;
    const call = localRequest(origin, tls.cert, permit);
    const { data } = await call('/api/health?deep=true');
    requireState(data.status === 'ok' && ['auth', 'sync', 'storage', 'secrets'].every(name => data.providers?.[name]?.available));
    if (existsSync(join(directory + '.restore-pending', 'previous'))) await resetRestoredHistory(directory);
    const grant = resume ? {} : await signIn(call, owner, state.initialized);
    if (!state.initialized) state.save(port, true);
    // Never put remote keys or grants in a backup. An explicit removal or restore
    // leaves a durable barrier even across a downgrade to a build without remote access.
    const reset = directory + '.remote-reset';
    const dataDir = directory + '.remote';
    const config = new URL('./remote-origin.txt', import.meta.url);
    const restored = existsSync(join(directory, '.reset-workspace')) || existsSync(directory + '.restore-pending');
    if (restored && existsSync(dataDir) && !existsSync(reset)) writeFileSync(reset, 'reset', { mode: 0o600, flush: true, flag: 'wx' });
    if (existsSync(config)) {
        try {
            requireState(typeof app.serveWorkspace === 'function' && typeof app.configureRemoteAdmin === 'function');
            const { WorkspaceHost } = await import('./connector/dist/remote/workspace-host.js');
            if (!stopping) {
                remote = new WorkspaceHost({
                    directory: readFileSync(config, 'utf8'), dataDir,
                    key: Buffer.from(derive(key, 'workspace-remote'), 'hex'),
                    restored: restored || existsSync(reset),
                    configureRemoteAdmin: app.configureRemoteAdmin,
                    serve: (pipe, access) => app.serveWorkspace(pipe, {
                        ...access, loopbackOrigin: origin, certificate: tls.cert, storageDirectory: directory,
                        ownerEmail: owner.email,
                    }),
                });
                if (existsSync(reset)) unlinkSync(reset);
            }
        } catch {
            // The local server remains usable even if remote state cannot be opened.
            remote?.close();
            remote = undefined;
        }
    }
    ready = true;
    handshake(JSON.stringify({ origin, ...grant, remote: !!remote, certificate: new X509Certificate(tls.cert).raw.toString('base64') }) + '\n');
}

// Management stays on the parent process's private pipes. No HTTP endpoint,
// cookies, or bearer token for managing the host from the browser.
async function command({ id, action, deviceId }) {
    try {
        if (!remote || stopping || typeof id !== 'string') throw Error();
        const result = await remote.request(action, deviceId);
        if (!stopping) handshake(JSON.stringify({ id, result }) + '\n');
    } catch {
        if (!stopping) handshake(JSON.stringify({ id }) + '\n');
    }
}

// Keep the pipe exclusively for the native shell. Nitro and the providers use
// stdout for routine messages, including every initial SQLite migration.
const handshake = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
process.umask(0o077);
process.stdin.setEncoding('utf8');
let line = '';
let started = false;
process.stdin.on('data', chunk => {
    line += chunk;
    if (line.length > 16_384) return void stop(1);
    while (line.includes('\n')) {
        const end = line.indexOf('\n');
        const input = line.slice(0, end);
        line = line.slice(end + 1);
        const handle = started ? command : launch;
        started = true;
        Promise.resolve().then(() => handle(JSON.parse(input))).catch(() => stop(1));
    }
});
process.stdin.on('error', () => stop(1));
process.stdout.on('error', () => stop(1));
process.stdin.on('end', () => stop(0));
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));
