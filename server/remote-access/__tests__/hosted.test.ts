// The existing relay tests cannot exercise tenant isolation, a paid Mac's lease or guest socket cuts.
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineEventHandler, toWebHandler } from 'h3';
import { appContentPolicy } from '../../../shared/security/content-policy';
import { admittedOrigin } from '../../../shared/remote-access/hosted';
import portableFrame from '../../routes/or3/portable-frame.get';
import { PORTABLE_FRAME_CSP } from '../../../shared/plugins/isolation/containment-policy';
import { guardTenant } from '../origin';
import { installRemoteDirectory } from '../runtime';
import handler from '../../api/remote-access/[...action]';

import { makeRoute } from '../../../packages/agent-link/src/providers/iroh/route';
import { digest, RemoteDirectory, secret } from '../directory';
import { guestLimits, SharedGateway } from '../gateway';

vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({
        public: { agentRelayUrl: 'https://relay.test/' },
        agentRelayToken: 'test'.repeat(8),
        security: { proxy: { trustProxy: true }, allowedOrigins: [] },
    }),
}));
vi.mock('../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => true }));
vi.mock('../../auth/session', () => ({
    resolveSessionContext: async () => ({
        authenticated: true, user: { id: 'alice' }, role: 'viewer', workspace: { id: 'ws' },
    }),
}));
vi.mock('../../utils/rate-limit/store', async () => {
    const { memoryRateLimitProvider } = await import('../../utils/rate-limit/providers/memory');
    return { getRateLimitProvider: () => memoryRateLimitProvider };
});
const origin = 'https://or3.test';
const relay = 'https://relay.test/';
const now = Date.now();
const connections: Database.Database[] = [];
afterEach(() => { for (const db of connections.splice(0)) db.close(); });
function fixture(shared = false, cloud = origin, site = '') {
    const db = new Database(':memory:');
    connections.push(db);
    const paid = new Set(['alice', 'bob']);
    const restart = () => new RemoteDirectory(db, cloud, shared, id => paid.has(id) ? now + 86400000 : 0, undefined, site);
    const directory = restart();
    function enroll(owner: string) {
        const verifier = secret();
        const input = { installationId: randomUUID(), hostKey: secret(), verifierHash: digest(verifier) };
        const { requestId } = directory.start(input, now);
        directory.approve(requestId, owner, now);
        const result = directory.exchange(requestId, verifier, null, now);
        if (!result.binding) throw Error('Expected Mac');
        const { revision, slug } = result.binding;
        const auth = { credential: result.credential, revision, sharingGeneration: 1 };
        const endpoint = owner === 'alice' ? 'a'.repeat(64) : 'b'.repeat(64);
        const route = makeRoute(endpoint, relay);
        const renew = (mode: 'shared' | 'private', sharingGeneration = 1, customOrigin = true, splitSite = false) =>
            directory.renew(directory.host(auth.credential, revision, now), { mode, sharingGeneration, revision, route }, relay, now, customOrigin, splitSite);
        return { auth, endpoint, renew, slug, requestId, verifier, input };
    }
    return { db, directory, paid, enroll, restart };
}

describe('hosted remote access', () => {
    it('reserves one paid address before pairing and never transfers an old link to another account', () => {
        const { directory, paid, enroll } = fixture(true);
        const set = (owner: string, name = 'my-mac', enabled = true) => directory.setAddress(owner, name, enabled, now);
        expect(() => set('unpaid')).toThrow();
        for (const name of ['relay', 'accounts', 'vps', 'webmail', 'verify', 'sso', 'official', 'payments', 'm-000000000000', 'xn--foo', 'a.b', 'foo-', 'a'.repeat(33)])
            expect(() => set('alice', name)).toThrow();
        directory.nameAvailable('bob', 'my-mac', now);
        expect(set('alice')).toMatchObject({ origin: null, address: { name: 'my-mac', enabled: true } });
        expect(directory.addressTarget('my-mac', now)).toBeUndefined();
        expect(() => set('bob')).toThrow();
        expect(() => set('alice', 'second')).toThrow();
        const mac = enroll('alice');
        const target = directory.origin(mac.slug);
        expect(mac.renew('shared')).toMatchObject({ origin: target, addressName: 'my-mac' });
        expect(directory.addressTarget('my-mac', now + 600_000)?.slug).toBe(mac.slug);
        set('alice', 'my-mac', false);
        expect(mac.renew('private', 2).addressName).toBeUndefined();
        expect(directory.addressTarget('my-mac', now)).toBeUndefined();
        expect(() => set('bob')).toThrow();
        set('alice');
        paid.delete('alice');
        expect(directory.addressTarget('my-mac', now)).toBeUndefined();
        expect(() => set('alice')).toThrow();
        paid.add('alice');
        expect(directory.addressTarget('my-mac', now)).toBeUndefined();
        directory.withdraw(directory.byOwner('alice')!, true);
        expect(() => set('bob')).toThrow();
    });

    it('keeps the last Mac routing capability across restarts and upgrades existing registrations', () => {
        const { directory, enroll, restart, db } = fixture();
        const mac = enroll('alice');
        directory.setAddress('alice', 'my-mac', true, now);
        mac.renew('private');
        const host = 'my-mac.or3.test';
        expect(restart().resolveHost(host, now)).toMatchObject({ slug: mac.slug, legacy: false });

        mac.renew('private', 1, false);
        expect(restart().resolveHost(host, now)?.legacy).toBe(true);

        // Simulate a populated directory from before the capability was persisted.
        db.exec('ALTER TABLE remote_mac_bindings DROP COLUMN customOrigin');
        expect(restart().resolveHost(host, now)).toMatchObject({ slug: mac.slug, legacy: true });
        mac.renew('private');
        expect(restart().resolveHost(host, now)?.legacy).toBe(false);
    });

    it('publishes both aliases and generated links only on sites supported by the Mac', () => {
        const cloud = 'https://staging.or3.chat';
        const site = 'https://staging.or3.net';
        const { directory, enroll, restart } = fixture(true, cloud, site);
        const mac = enroll('alice');
        const alias = 'studio';
        directory.setAddress('alice', alias, true, now);
        const binding = directory.origin(mac.slug);
        const link = directory.origin(alias, site);
        mac.renew('shared');
        expect(directory.resolveHost(new URL(link).host, now)).toBeUndefined();
        expect(directory.settings('alice', now).origin).toBe(binding);
        expect(mac.renew('shared', 1, true, true)).toMatchObject({ origin: binding, workspaceSite: site });
        expect(restart().settings('alice', now).origin).toBe(directory.origin(mac.slug, site));
        expect(admittedOrigin(binding, directory.origin(mac.slug, site))).toBe(directory.origin(mac.slug, site));
        expect(admittedOrigin(binding, 'https://m-111111111111.staging.or3.net')).toBeUndefined();
        expect(admittedOrigin(binding, 'https://studio.or3.net')).toBeUndefined();
        const gateway = new SharedGateway(directory);
        expect(gateway.target(new URL('/remote-access/guest', link), link)).toMatchObject({ slug: mac.slug, alias, site });
        expect(admittedOrigin(binding, link)).toBe(link);
        expect(restart().resolveHost(new URL(link).host, now)?.slug).toBe(mac.slug);
    });

    it('keeps legacy names that overlap .net infrastructure only on .chat', () => {
        const { directory, enroll, db } = fixture(false, 'https://or3.chat', 'https://or3.net');
        const mac = enroll('alice');
        db.prepare('INSERT INTO remote_mac_addresses (name, slug, enabled) VALUES (?, ?, 1)').run('vps', mac.slug);
        expect(mac.renew('private', 1, true, true).workspaceSite).toBeUndefined();
        expect(directory.resolveHost('vps.or3.net', now)).toBeUndefined();
        expect(directory.resolveHost('vps.or3.chat', now)?.slug).toBe(mac.slug);
        expect(directory.setAddress('alice', 'vps', false, now).address?.enabled).toBe(false);
    });

    it('requires paid approval, binds each grant to its verifier and origin and withdraws on lost entitlement', () => {
        const { enroll, directory, paid } = fixture();
        expect(() => enroll('unpaid')).toThrow();
        const mac = enroll('alice');
        expect(() => directory.exchange(mac.requestId, mac.verifier, null, now)).toThrow();
        const competing = directory.start(mac.input, now);
        directory.approve(competing.requestId, 'bob', now);
        expect(() => directory.exchange(competing.requestId, mac.verifier, null, now)).toThrow();
        expect(() => mac.renew('shared')).toThrow();
        mac.renew('private');
        expect(directory.admits(mac.endpoint, now)).toBe(true);
        const verifier = secret();
        const { requestId } = directory.start({ verifierHash: digest(verifier), slug: mac.slug }, now);
        expect(() => directory.approve(requestId, 'bob', now)).toThrow();
        const { returnUrl } = directory.approve(requestId, 'alice', now);
        const finish = (time = now) => directory.exchange(requestId, verifier, mac.slug, time, undefined, undefined,
            new URLSearchParams(new URL(returnUrl!).hash.slice(1)).get('approval')!);
        expect(() => directory.exchange(requestId, verifier, mac.slug, now)).toThrow();
        expect(() => finish(now + 86400000)).toThrow();
        expect(() => directory.exchange(requestId, secret(), mac.slug, now)).toThrow();
        expect(() => directory.exchange(requestId, verifier, 'other', now)).toThrow();
        const { cookie } = finish();
        expect(() => finish()).toThrow();
        if (!cookie) throw Error('Missing cookie');
        const { row } = directory.device(cookie, mac.slug, now);
        expect(() => directory.device(cookie, 'other', now)).toThrow();
        const device = 'c'.repeat(64);
        directory.admit(row, device, 'device', now, cookie);
        expect(directory.admits(device, now)).toBe(true);
        expect(directory.admits(device, row.expiresAt)).toBe(false);
        paid.clear();
        expect(directory.admits(mac.endpoint, now)).toBe(false);
        expect(() => mac.renew('private')).toThrow();
        paid.add('alice');
        expect(() => mac.renew('private')).toThrow();
        const replacement = enroll('alice');
        expect(replacement.slug).toBe(mac.slug);
        replacement.renew('private');
        expect(() => directory.device(cookie, mac.slug, now)).toThrow();
    });

    it('pairs only a matching Mac and cuts both ends on private mode, lease expiry or missing confirmation', () => {
        const { enroll, directory } = fixture(true);
        const gateway = new SharedGateway(directory, { ...guestLimits, loginMs: 100, loginBytes: 16, pendingPerHostSource: 2 });
        const alice = enroll('alice');
        const bob = enroll('bob');
        const { expiresAt } = alice.renew('shared');
        bob.renew('shared');
        const tenant = directory.origin(alice.slug);
        const url = new URL('/remote-access/guest', tenant);
        expect(gateway.target(url, origin)).toBeUndefined();
        expect(gateway.target(new URL('/remote-access/control', origin), tenant)).toBeUndefined();
        function connect(kind: string, auth?: object) {
            const peer = new Socket();
            const entry = kind === 'guest' ? gateway.target(url, tenant) :
                gateway.target(new URL('/remote-access/' + kind, origin), null);
            gateway.open(peer, entry, 'test', now);
            if (auth) gateway.message(peer, Buffer.from(JSON.stringify(auth)), now);
            return peer;
        }
        const control = connect('control', alice.auth);
        const guest = connect('guest');
        const handle = control.handle();
        directory.setAddress('alice', 'my-mac', true, now);
        const custom = new URL('/remote-access/guest', 'https://my-mac.or3.test');
        expect(gateway.target(custom, tenant)).toBeUndefined();
        const second = new Socket();
        gateway.open(second, gateway.target(custom, custom.origin), 'test', now);
        expect(JSON.parse(String(control.sent.at(-1))).origin).toBe(custom.origin);
        directory.setAddress('alice', 'my-mac', false, now);
        expect(second.closed).toBe(true);
        expect(guest.closed).toBe(false);
        const frame = Buffer.from('opaque');
        gateway.message(guest, frame, now);
        expect(connect('data', { ...bob.auth, handle }).closed).toBe(true);
        const data = connect('data', { ...alice.auth, handle });
        expect(data.sent).toEqual([frame]);
        gateway.message(data, frame, now);
        expect(guest.sent).toEqual([frame]);
        expect(connect('data', { ...alice.auth, handle }).closed).toBe(true);
        const unconfirmed = connect('guest');
        const unconfirmedData = connect('data', { ...alice.auth, handle: control.handle() });
        expect(connect('guest').closed).toBe(true);
        gateway.message(control, Buffer.from(JSON.stringify({
            type: 'authenticated', revision: alice.auth.revision, sharingGeneration: 1, handle,
        })), now);
        const oversized = connect('guest');
        gateway.message(oversized, Buffer.alloc(17), now);
        expect(oversized.closed).toBe(true);
        gateway.expire(now + 101);
        expect([guest.closed, data.closed, unconfirmed.closed, unconfirmedData.closed]).toEqual([false, false, true, true]);
        alice.renew('private', 2);
        expect([guest.closed, data.closed, control.closed]).toEqual([true, true, true]);
        expect(() => alice.renew('shared', 1)).toThrow();
        const silent = connect('control', bob.auth);
        gateway.pulse();
        expect(silent.closed).toBe(false);
        gateway.pulse();
        expect(silent.closed).toBe(true);
        const other = connect('control', bob.auth);
        gateway.expire(expiresAt);
        expect(other.closed).toBe(true);
    });
});

class Socket {
    websocket = { bufferedAmount: 0, ping() {}, once() {} };
    sent: (string | Uint8Array)[] = [];
    closed = false;
    terminate() { this.closed = true; }
    send(data: string | Uint8Array) { this.sent.push(data); }
    handle() { return JSON.parse(String(this.sent.at(-1))).handle as string; }
}

it('serves a credential-free shell and exchanges a tenant-only approval via real HTTP handlers', async ({ onTestFinished }) => {
    const origin = 'https://staging.or3.chat';
    const site = 'https://staging.or3.net';
    const { directory, enroll } = fixture(false, origin, site);
    onTestFinished(installRemoteDirectory(directory));
    const mac = enroll('alice');
    mac.renew('private');
    const tenant = directory.origin(mac.slug);
    const handle = toWebHandler(createApp().use(guardTenant(origin, site)).use(defineEventHandler(event => {
        if (event.path.split('?')[0] === '/or3/portable-frame') return portableFrame(event);
        if (event.path.startsWith('/_plugins/') || event.path.startsWith('/themes/') || event.path.startsWith('/_nuxt/') || event.path === '/manifest.webmanifest') return 'asset';
        if (!event.context.remoteAccessShell) return handler(event);
        return { cookie: event.node.req.headers.cookie, ssrDisabled: event.context.nuxt?.noSSR };
    })));
    const call = (site: string, path: string, body?: object, headers?: Record<string, string>) => {
        const host = new URL(site).host;
        return handle(new Request(site + path, {
            method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
            headers: {
                host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.5',
                origin: site, 'x-or3-remote-intent': 'approve', 'content-type': 'application/json', ...headers,
            },
        }));
    };
    for (const path of ['/', '/openrouter-callback?code=sample&state=test', '/chat', '/chat/example-12', '/docs/example_12'])
        expect(await (await call(tenant, path, undefined, { cookie: 'cloud=session' })).json()).toEqual({ ssrDisabled: true });
    for (const path of ['/manifest.webmanifest', '/_nuxt/feature-chat~ModelSelect.Ab_c-1.css', '/themes/blank.BR_jNc-k.css', '/themes/liquid-glass.css', '/themes/selectors/retro.css?v=1'])
        expect(await (await call(tenant, path)).text()).toBe('asset');
    for (const path of ['/_plugins/other.mjs', '/_nuxt/..%2Fsecret', '/_nuxt/../other.css', '/themes/other~name.css', '/admin', '/api/openrouter/oauth', '/openrouter-callback/extra', '/chat/a/b', '/docs/a%2fb', '/themes/blank.js', '/themes/uploads/other.css'])
        expect((await call(tenant, path)).status).toBe(404);
    expect((await call(tenant, '/themes/blank.css', {})).status).toBe(404);
    const policy = appContentPolicy(['wss://relay.test'], tenant);
    expect(policy).toContain(`connect-src ${tenant}/_nuxt/ ${tenant}/api/remote-access/ wss://${mac.slug}.staging.or3.chat/remote-access/guest`);
    expect(policy).toContain('wss://relay.test https://relay.test/ping;');
    expect(policy).not.toContain('openrouter.ai');
    expect((await call(tenant, '/api/auth/session')).status).toBe(404);
    expect((await call(tenant, '/', undefined, { 'x-forwarded-host': 'staging.or3.chat' })).status).toBe(404);
    const api = '/api/remote-access/';
    const verifier = secret();
    const start = await call(tenant, api + 'device/start', { verifierHash: digest(verifier) });
    expect(start.status).toBe(200);
    const { requestId } = await start.json();
    expect((await call(origin, api + 'approve', { requestId }, { origin: tenant })).status).toBe(403);
    expect((await call(origin, api + 'approve', { requestId }, { 'x-or3-account-id': 'bob' })).status).toBe(401);
    const approved = await call(origin, api + 'approve', { requestId }, { 'x-or3-account-id': 'alice' });
    const approvalCode = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get('approval');
    const code = approvalCode((await approved.json()).returnUrl);
    expect((await call(tenant, api + 'device/exchange', { requestId, verifier, approval: secret() })).status).toBe(403);
    const exchange = await call(tenant, api + 'device/exchange', { requestId, verifier, approval: code });
    const grant = exchange.headers.get('set-cookie')!;
    expect(grant).toMatch(/^__Host-or3-remote=.*HttpOnly.*Secure.*SameSite=Strict/);
    expect((await call(tenant, api + 'device')).status).toBe(403);
    const device = await call(tenant, api + 'device', undefined, { cookie: grant.split(';')[0]! });
    expect(await device.json()).toMatchObject({ hostKey: mac.input.hostKey, route: makeRoute(mac.endpoint, relay) });
    const headers = { cookie: grant.split(';')[0]! };
    const id = 'd'.repeat(64);
    const { grant: proof } = await (await call(tenant, api + 'device/admit', { id }, headers)).json();
    expect(directory.admits(id, Date.now())).toBe(true);
    const { revision, credential } = mac.auth;
    const native = { origin: '', authorization: 'Bearer ' + credential };
    const validate = () => call(origin, api + 'validate', { revision, grant: proof }, native);
    const { session } = await (await validate()).json();
    expect(session).toHaveLength(43);
    expect((await validate()).status).toBe(403);
    const renew = async (custom = false) => (await call(origin, api + 'renew', {
        revision, sharingGeneration: 1, mode: 'private', route: makeRoute(mac.endpoint, relay), sessions: [session],
    }, custom ? { ...native, 'x-or3-custom-origin': '1', 'x-or3-workspace-site': '1' } : native)).json();
    expect((await renew()).expiredSessions).toEqual([]);
    const oldAlias = 'https://my-mac.staging.or3.chat';
    const account = { 'x-or3-account-id': 'alice' };
    const claim = { name: 'My-Mac', enabled: true };
    expect((await call(origin, api + 'address', claim)).status).toBe(403);
    expect((await call(origin, api + 'address', claim, { ...account, origin: tenant })).status).toBe(403);
    expect((await call(origin, api + 'address/check', { name: claim.name }, account)).status).toBe(200);
    expect((await call(oldAlias, '/')).status).toBe(404);
    expect(await (await call(origin, api + 'address', claim, account)).json()).toMatchObject({
        origin: tenant, revision, address: { name: 'my-mac', enabled: true },
    });
    const redirect = await call(oldAlias, '/chat/hello?extra=drop', undefined, headers);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe(tenant + '/chat/hello');
    expect(redirect.headers.get('cache-control')).toContain('no-store');
    expect(redirect.headers.has('set-cookie')).toBe(false);
    expect((await call(oldAlias, '/', {})).status).toBe(404);
    expect((await call(oldAlias, api + 'device', undefined, headers)).status).toBe(404);
    expect((await call(oldAlias, '/', undefined, { 'x-forwarded-host': 'staging.or3.chat' })).status).toBe(404);
    expect(await renew(true)).toMatchObject({ expiredSessions: [], workspaceSite: site });
    expect((await call(oldAlias, '/')).status).toBe(200);
    expect((await call(tenant, api + 'device', undefined, headers)).status).toBe(200);
    const alias = 'https://my-mac.staging.or3.net';
    for (const [directoryOrigin, workspace] of [[origin, site], [origin, ''], ['', '']] as const) {
        const guarded = toWebHandler(createApp().use(guardTenant(directoryOrigin, workspace, 'staging.or3.chat'))
            .use(defineEventHandler(() => 'Cloud')));
        const get = (host: string, path: string) => guarded(new Request('https://' + host + path, {
            headers: { host, 'x-forwarded-proto': 'https' },
        }));
        expect(await (await get('staging.or3.chat', '/admin')).text()).toBe('Cloud');
        expect((await get('127.0.0.1:3000', '/api/ready')).status).toBe(200);
        for (const host of ['or3.net', 'other.example', new URL(alias).host, new URL(tenant).host]) {
            for (const path of ['/admin', '/sign-in', '/api/auth/session']) expect((await get(host, path)).status).toBe(404);
        }
    }
    const disabled = toWebHandler(createApp().use(guardTenant(origin)).use(defineEventHandler(() => 'Cloud')));
    expect((await disabled(new Request(alias, { headers: {
        host: new URL(alias).host, 'x-forwarded-proto': 'https',
    } }))).status).toBe(404);
    expect((await call(alias, '/admin')).status).toBe(404);
    expect((await call(alias, api + 'device/start', { verifierHash: digest(verifier) }, { origin })).status).toBe(403);
    const frame = await call(alias, '/or3/portable-frame?v=1');
    expect(frame.status).toBe(200);
    expect(frame.headers.get('content-security-policy')).toBe(PORTABLE_FRAME_CSP);
    expect((await call(alias, '/or3/portable-frame', {})).status).toBe(404);
    expect((await call(alias, '/or3/portable-frame/extra')).status).toBe(404);
    expect((await call(alias, '/_plugins/host-sdk.mjs')).status).toBe(200);
    for (const path of ['/chat/hello', '/openrouter-callback?code=sample', '/themes/blank.css'])
        expect((await call(alias, path)).status).toBe(200);
    expect((await call(alias, api + 'device', undefined, headers)).status).toBe(403);
    const { requestId: customId } = await (await call(alias, api + 'device/start', { verifierHash: digest(verifier) })).json();
    const approval = await call(origin, api + 'approve', { requestId: customId }, account);
    const deviceRedirect = (await approval.json()).returnUrl;
    expect(deviceRedirect).toBe(alias + '/#device=' + customId + '&approval=' + approvalCode(deviceRedirect));
    const exchangeInput = { requestId: customId, verifier, approval: approvalCode(deviceRedirect) };
    expect((await call(tenant, api + 'device/exchange', exchangeInput)).status).toBe(403);
    expect((await call(oldAlias, api + 'device/exchange', exchangeInput)).status).toBe(403);
    const custom = await call(alias, api + 'device/exchange', exchangeInput);
    const customHeaders = { cookie: custom.headers.get('set-cookie')!.split(';')[0]! };
    expect((await call(tenant, api + 'device', undefined, customHeaders)).status).toBe(403);
    expect((await call(oldAlias, api + 'device', undefined, customHeaders)).status).toBe(403);
    const customDevice = { id: 'c'.repeat(64) };
    const { grant: customProof } = await (await call(alias, api + 'device/admit', customDevice, customHeaders)).json();
    const accepted = await call(origin, api + 'validate', { revision, grant: customProof }, native);
    expect((await accepted.json()).origin).toBe(alias);
    expect((await call(origin, api + 'address', { ...claim, enabled: false }, account)).status).toBe(200);
    expect((await call(alias, '/')).status).toBe(404);
    expect((await call(tenant, api + 'device', undefined, headers)).status).toBe(200);
    expect((await call(origin, api + 'address', claim, account)).status).toBe(200);
    expect((await call(alias, api + 'device', undefined, customHeaders)).status).toBe(403);
    expect((await call(tenant, api + 'device/logout', {}, headers)).status).toBe(200);
    expect(directory.admits(id, Date.now())).toBe(false);
    expect((await renew()).expiredSessions).toEqual([session]);
    expect((await call(origin, api + 'revoke', { revision, origin: 'https://other.test' })).status).toBe(403);
    expect((await call(origin, api + 'revoke', { revision, origin: tenant })).status).toBe(200);
    expect((await call(alias, '/')).status).toBe(404);
    expect(() => mac.renew('private')).toThrow();
});

// Exercise the actual Node upgrade adapter and its binary frame conversions at the trusted proxy boundary.
it('carries both halves of the Shared connection through the Nitro WebSocket adapter', async ({ onTestFinished }) => {
    const { createServer } = await import('node:http');
    const { default: adapter } = await import('crossws/adapters/node');
    const { installGateway } = await import('../websocket');
    const { directory, enroll } = fixture(true);
    const mac = enroll('alice');
    mac.renew('shared');
    const h3App = createApp();
    let stop = () => {};
    installGateway({ h3App, hooks: { hook: (_name: string, close: () => void) => { stop = close; } } } as Parameters<typeof installGateway>[0],
        directory, { trustProxy: true });
    const { handleUpgrade } = adapter(h3App.websocket as Parameters<typeof adapter>[0]);
    const sockets: WebSocket[] = [];
    const server = createServer().on('upgrade', (req, socket, head) => {
        const guest = req.url === '/remote-access/guest';
        const site = guest ? directory.origin(mac.slug) : origin;
        if (guest) req.headers.origin = site;
        req.headers.host = req.headers['x-forwarded-host'] = new URL(site).host;
        req.headers['x-forwarded-proto'] = 'https';
        req.headers['x-forwarded-for'] = '127.0.0.1';
        void handleUpgrade(req, socket, head);
    }).listen(0, '127.0.0.1');
    onTestFinished(() => { stop(); sockets.forEach(socket => socket.close()); server.close(); });
    await once(server, 'listening');
    const port = (server.address() as import('node:net').AddressInfo).port;
    async function connect(path: string) {
        const socket = new WebSocket('ws://127.0.0.1:' + port + '/remote-access/' + path);
        sockets.push(socket);
        socket.binaryType = 'arraybuffer';
        await once(socket, 'open', { signal: AbortSignal.timeout(2000) });
        return socket;
    }
    const receive = async (socket: WebSocket) => (await once(socket, 'message', { signal: AbortSignal.timeout(2000) }) as [MessageEvent<string | ArrayBuffer>])[0].data;
    const control = await connect('control');
    control.send(JSON.stringify(mac.auth));
    expect(JSON.parse(String(await receive(control)))).toEqual({ type: 'ready' });
    const offer = receive(control);
    const guest = await connect('guest');
    const { handle } = JSON.parse(String(await offer)) as { handle: string };
    const data = await connect('data');
    data.send(JSON.stringify({ ...mac.auth, handle }));
    guest.send(new Uint8Array([7, 8]));
    expect(new Uint8Array(await receive(data) as ArrayBuffer)).toEqual(new Uint8Array([7, 8]));
    const closed = once(guest, 'close', { signal: AbortSignal.timeout(2000) });
    mac.renew('private', 2);
    await closed;
});
