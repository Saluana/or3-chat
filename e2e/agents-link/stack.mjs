import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, openSync, closeSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { JournalStore } from '../../packages/agent-connector/src/storage/index.ts';

const node = process.execPath;
const root = resolve(import.meta.dirname, '../..');
const cli = join(root, 'packages/agent-connector/src/cli.ts');
const secret = () => randomBytes(32).toString('hex');
export const env = (home) => ({
    PATH: dirname(node) + ':/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: home,
    LANG: 'en_US.UTF-8',
    TMPDIR: process.env.TMPDIR || '/tmp',
});

async function port() {
    for (;;) {
        const n = randomInt(20000, 30000);
        const server = createServer().listen(n, '127.0.0.1');
        try {
            await once(server, 'listening');
            await new Promise((done) => server.close(done));
            return n;
        } catch (error) {
            if (error.code !== 'EADDRINUSE') throw error;
        }
    }
}

const children = new Set();
export function launch(command, args, environment, log) {
    const fd = log && openSync(log, 'a', 0o600);
    const child = spawn(command, args, {
        cwd: root,
        env: environment,
        detached: true,
        stdio: fd ? ['ignore', fd, fd] : ['pipe', 'pipe', 'pipe'],
    });
    if (fd) closeSync(fd);
    children.add(child);
    child.done = new Promise((done) => {
        child.once('error', () => done(-1));
        child.once('exit', (code) => done(code));
    });
    child.done.then(() => children.delete(child));
    child.stop = async () => {
        if (!children.delete(child) || !child.pid) return;
        const signal = (name) => {
            try {
                process.kill(-child.pid, name);
                return true;
            } catch (e) {
                if (e.code !== 'ESRCH') throw e;
                return false;
            }
        };
        if (child.exitCode !== null || child.signalCode || !signal('SIGTERM')) return;
        const timer = setTimeout(() => signal('SIGKILL'), 5000);
        try {
            await child.done;
        } finally {
            clearTimeout(timer);
        }
    };
    return child;
}

export async function stopAll() {
    await Promise.all([...children].map((child) => child.stop()));
}

export async function until(check, label, ms = 15000) {
    const deadline = Date.now() + ms;
    do {
        const result = await check();
        if (result) return result;
        await wait(100);
    } while (Date.now() < deadline);
    throw Error('Timed out waiting for ' + label);
}

/** macOS keeps a check app's settings outside its pretend home, under a name made from its data folder. */
export function forgetMac(data) {
    const settings = 'net.or3.check.' + createHash('sha256').update(data).digest('hex').slice(0, 12);
    try { execFileSync('defaults', ['delete', settings], { stdio: 'ignore' }); } catch { /* Never written. */ }
    rmSync(join(homedir(), 'Library/Preferences', settings + '.plist'), { force: true });
}

/**
 * The relay as we would run it: `deploy/agent-relay` in Docker, with its gate asking this site about every ID.
 * Only the certificate is left out, because this runs on one computer.
 */
async function dockerRelay(site, relayPort, sitePort, token) {
    const compose = [
        'compose', '-p', 'or3-relay-e2e-' + relayPort, '-f', join(root, 'deploy/agent-relay/compose.yaml'),
    ];
    const environment = {
        ...process.env,
        OR3_URL: 'http://host.docker.internal:' + sitePort,
        OR3_AGENT_RELAY_TOKEN: token,
        RELAY_CONFIG: './relay.local.toml',
        RELAY_LOG_DRIVER: 'json-file',
        RELAY_HTTP_BIND: '127.0.0.1:' + relayPort,
        RELAY_HTTPS_BIND: '127.0.0.1:' + (await port()),
    };
    const run = (args, stdio) => execFileSync('docker', [...compose, ...args], { env: environment, stdio });
    const relay = {
        /** What the relay is told about an ID, through the gate: the status OR3 answered with. */
        asks(id, secret = token) {
            const script = 'wget -q -S -O /dev/null --post-data "" --header "X-Iroh-Endpoint-Id: $1" --header "Authorization: Bearer $2" ' +
                'http://127.0.0.1:8081/admit 2>&1 | grep -m 1 HTTP/';
            const said = execFileSync('docker', [...compose, 'exec', '-T', 'gate', 'sh', '-c', script, '-', id, secret],
                { env: environment, encoding: 'utf8' });
            return Number(/HTTP\/\S+ (\d+)/.exec(said)?.[1]);
        },
        async stop() {
            if (!children.delete(relay)) return;
            const log = openSync(join(site, 'relay.log'), 'a', 0o600);
            try {
                run(['logs', '--no-color'], ['ignore', log, log]);
            } finally {
                closeSync(log);
                run(['down', '-v', '--timeout', '3'], 'ignore');
            }
        },
    };
    children.add(relay);
    run(['up', '-d', '--wait'], 'inherit');
    return relay;
}

/** `relay: false` starts a site that has none yet. `own` is the page on this computer, without accounts. `extra` adds settings.
 *  With `docker` as the relay binary, the relay runs as in `deploy/agent-relay`. */
export async function siteStack(dir, relayBinary, { relay: withRelay = true, own = false, extra = {} } = {}) {
    const site = join(dir, 'site');
    const docker = withRelay && relayBinary === 'docker';
    for (const folder of ['admin', 'home', 'files', 'agents']) mkdirSync(join(site, folder), { recursive: true });
    const config = join(dir, 'relay.toml');
    const relayPort = await port();
    const relayUrl = 'http://127.0.0.1:' + relayPort + '/';
    writeFileSync(
        config,
        [
            'http_bind_addr = "127.0.0.1:' + relayPort + '"',
            'enable_quic_addr_discovery = false',
            'enable_metrics = false',
        ].join('\n'),
    );
    // The connector only answers its own page at this address.
    const sitePort = own ? 3000 : await port();
    const host = own ? '127.0.0.1' : 'localhost';
    const origin = 'http://' + host + ':' + sitePort;
    const token = secret();
    let dockerised;
    if (docker) dockerised = await dockerRelay(site, relayPort, sitePort, token);
    else if (withRelay) {
        const relay = launch(
            resolve(relayBinary),
            ['--dev', '--config-path', config],
            { ...env(dir), RUST_LOG: 'info' },
            join(site, 'relay.log'),
        );
        await until(async () => {
            assert.equal(relay.exitCode, null, 'Relay failed to start');
            return fetch(relayUrl).catch(() => null);
        }, 'local relay');
    }
    writeFileSync(
        join(site, 'admin/agents-policy.json'),
        JSON.stringify({
            version: 1,
            experimentalAgentsEnabled: true,
            policyGeneration: 0,
        }),
    );
    const dotenv = join(site, 'empty.env');
    writeFileSync(dotenv, '');
    // A dev-only socket would otherwise force a full browser reload on site shutdown.
    // The relay in Docker knows this computer by another name, which the dev server would refuse.
    const layer = join(dir, 'no-hmr');
    mkdirSync(layer);
    writeFileSync(join(layer, 'nuxt.config.ts'), 'export default { vite: { server: { hmr: false, ws: false, allowedHosts: ["host.docker.internal"] } } };');
    const environment = {
        NUXI_DISABLE_VITE_HMR: '1',
        ...env(join(site, 'home')),
        NODE_ENV: 'development',
        NODE_OPTIONS: '--max-old-space-size=6144',
        NUXT_TELEMETRY_DISABLED: '1',
        OR3_WORKSPACE_CHAT_HOME_E2E: 'true',
        OR3_AGENT_DATA_DIR: join(site, 'agents'),
        OR3_ADMIN_DATA_DIR: join(site, 'admin'),
        OR3_ADMIN_JWT_SECRET: secret(),
        SSR_AUTH_ENABLED: 'true',
        AUTH_PROVIDER: 'basic-auth',
        OR3_AUTH_PROVIDER: 'basic-auth',
        OR3_AUTH_REGISTRATION_MODE: 'open',
        OR3_AUTH_AUTO_PROVISION: 'true',
        OR3_GUEST_ACCESS_ENABLED: 'false',
        OR3_LOCAL_PROVIDERS: 'false',
        OR3_USE_LOCAL_PACKAGES: 'false',
        NUXT_SECRETS_PROVIDER: '',
        OR3_BASIC_AUTH_DB_PATH: join(site, 'accounts.sqlite'),
        OR3_BASIC_AUTH_JWT_SECRET: secret(),
        OR3_BASIC_AUTH_REFRESH_SECRET: secret(),
        OR3_AUTH_INVITE_TOKEN_SECRET: secret(),
        OR3_SYNC_ENABLED: 'true',
        OR3_CLOUD_SYNC_ENABLED: 'true',
        OR3_SYNC_PROVIDER: 'sqlite',
        OR3_SQLITE_DB_PATH: join(site, 'chats.sqlite'),
        OR3_SQLITE_DRIVER: 'better-sqlite3',
        OR3_STORAGE_ENABLED: 'true',
        OR3_STORAGE_PROVIDER: 'fs',
        NUXT_PUBLIC_STORAGE_PROVIDER: 'fs',
        OR3_STORAGE_FS_ROOT: join(site, 'files'),
        OR3_STORAGE_FS_TOKEN_SECRET: secret(),
        ...(withRelay && { NUXT_PUBLIC_AGENT_RELAY_URL: relayUrl }),
        ...(docker && { NUXT_AGENT_RELAY_TOKEN: token }),
        ...(own && { SSR_AUTH_ENABLED: 'false', OR3_SYNC_ENABLED: 'false', OR3_CLOUD_SYNC_ENABLED: 'false', OR3_STORAGE_ENABLED: 'false' }),
        ...extra,
    };
    async function start() {
        const server = launch(
            node,
            [
                'node_modules/nuxt/bin/nuxt.mjs',
                'dev',
                '--host',
                host,
                '--port',
                String(sitePort),
                '--strictPort',
                '--no-tui',
                '--extends',
                layer,
                '--dotenv',
                dotenv,
            ],
            environment,
            join(site, 'server.log'),
        );
        await until(
            async () => {
                assert.equal(server.exitCode, null, 'Nuxt exited early');
                const response = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(5000) }).catch(
                    () => null,
                );
                return response && response.status !== 503;
            },
            'OR3 site',
            300000,
        );
        return server;
    }
    const server = await start();
    return { origin, relayUrl, server, start, relay: dockerised };
}

export async function computer(home, relayUrl, names) {
    const dataDir = join(home, 'connector');
    mkdirSync(home, { recursive: true });
    new JournalStore({ dataDir, hostName: names.computer }).close();
    const environment = { ...env(home), OR3_AGENT_DATA_DIR: dataDir, OR3_AGENT_RELAY_URL: relayUrl };
    const listen = await port();
    const origin = 'http://127.0.0.1:' + listen;
    let processHandle,
        headers,
        prompts = 0;
    async function api(method, path, body) {
        const response = await fetch(origin + '/api/' + path, {
            method,
            headers,
            body: body && JSON.stringify(body),
            signal: AbortSignal.timeout(30000),
        });
        assert.ok(response.ok, method + ' ' + path + ' ' + response.status);
        return response.json();
    }
    async function start() {
        processHandle = launch(
            node,
            [
                '--import',
                join(import.meta.dirname, 'short-lock.mjs'),
                cli,
                'start',
                '--print-url',
                '--port',
                String(listen),
            ],
            environment,
        );
        let ready = false;
        processHandle.stdout.on('data', (chunk) => {
            if (chunk.includes('running locally')) ready = true;
            if (chunk.includes('needs your OK')) prompts++;
        });
        await until(() => {
            assert.equal(processHandle.exitCode, null, 'Connector start failed');
            return ready;
        }, 'connector start');
        const open = launch(node, [cli, 'open', '--print-url'], environment);
        let output = '';
        open.stdout.on('data', (chunk) => (output += chunk));
        assert.equal(await open.done, 0, 'Connector open failed');
        const nonce = output.split('#or3-agent=' + listen + '.')[1]?.trim();
        assert.ok(nonce, 'Missing launch fragment');
        headers = { origin, 'content-type': 'application/json' };
        const response = await fetch(origin + '/api/local/session/exchange', {
            method: 'POST',
            headers,
            body: JSON.stringify({ nonce }),
        });
        assert.ok(response.ok, 'Connector exchange failed');
        const { sessionSecret, csrfToken } = await response.json();
        headers.cookie = response.headers.get('set-cookie').split(';')[0];
        headers['x-or3-session'] = sessionSecret;
        headers['x-or3-csrf'] = csrfToken;
    }
    async function allow(code) {
        await until(() => prompts > 0, 'computer prompt');
        prompts--;
        // The real CLI accepts an answer only in an interactive terminal.
        const child = launch(
            '/usr/bin/expect',
            [
                '-c',
                `
            set timeout 15
            spawn -noecho $env(NODE) $env(CLI) allow
            expect {
                "Return to refuse:" { gets stdin answer; send -- "$answer\\r" }
                timeout { exit 1 }
                eof { exit 1 }
            }
            expect eof
        `,
            ],
            { ...environment, NODE: node, CLI: cli },
        );
        let text = '';
        child.stdout.on('data', (chunk) => (text += chunk));
        await until(() => {
            assert.equal(child.exitCode, null, 'No prompt');
            return text.includes('Return to refuse:');
        }, 'terminal question');
        if (code) {
            assert.match(code, /^\d{6}$/);
            assert.ok(text.replaceAll(' ', '').includes(code), 'The numbers did not match');
        }
        const answered = performance.now();
        child.stdin.write((code || 'yes') + '\n');
        await until(() => text.includes('Allowed.'), 'terminal confirmation');
        return answered;
    }
    await start();
    await api('PATCH', 'host/toggles', { userEnabled: true, instanceEnabled: true });
    const { binding } = await api('POST', 'bindings', { agentKey: 'simulated' });
    await api('PATCH', 'bindings/' + binding.id, { displayName: names.agent });
    const { thread } = await api('POST', 'threads', { bindingId: binding.id, title: names.title });
    return { api, allow, start, stop: () => processHandle.stop(), thread: 'threads/' + thread.id };
}
