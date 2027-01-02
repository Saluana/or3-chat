// Agent link tests end at the message pipe. This suite exercises the streaming
// adapter and the actual TLS-to-H3 boundary with separate owner and member sessions.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp, createError, defineEventHandler, getCookie, getHeader, readBody, setCookie, setResponseHeader, setResponseStatus, toNodeListener } from 'h3';
import { afterEach, expect, it, vi } from 'vitest';
import { remoteRequest, setRemoteTransport, workspaceFetch } from '../../../app/utils/remote-access';
import { $fetch } from 'ofetch';
import { pluginFetch, pluginApi } from '../../../app/utils/remote-plugin-api';
import { MemoryNetwork } from '../../../packages/agent-link/test-kit/memory';
import { workspaceChannel } from '../../../shared/remote-access/workspace';
import { allowRemoteTrustedPlugins, saveRemotePluginPolicy } from '../../admin/remote-plugins';
import { configureRemoteAdmin } from '../../admin/remote-registration';
import middleware from '../../middleware/00.remote-workspace';
import { serveWorkspace } from '../host';
import * as identity from '../identity';
import { jsonOperation } from '../operations';

vi.mock('#imports', () => ({ useRuntimeConfig: () => ({
    public: { sync: { provider: 'sqlite' } }, auth: { invite: { tokenSecret: 'fixture' } },
}) }));
const consume = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('../../auth/registration', () => ({ resolveInviteToken: async () => ({
    ok: true, payload: { invite_id: 'restore', email: 'guest@example.test' },
}) }));
vi.mock('../../auth/store/registry', () => ({ getAuthWorkspaceStore: () => ({
    listSignupInvites: async () => ({ invites: [{ id: 'restore', created_at: Date.now(), revoked_at: consume.mock.calls.length }] }),
    revokeSignupInvite: consume,
}) }));
const version = vi.hoisted(() => vi.fn(async () => '1'));
vi.mock('../../auth/registry', () => ({ getAuthProvider: () => ({
    appSessionVersion: version,
    startAppSession: async (event: Parameters<typeof setCookie>[0], id: string) => {
        setCookie(event, 'sid', id);
        return true;
    },
}) }));
vi.mock('../../auth/session', () => ({ resolveSessionContext: async (event: Parameters<typeof getCookie>[0]) => {
    const id = getCookie(event, 'sid');
    return { authenticated: !!id, provider: 'basic-auth', providerUserId: id, user: { id, email: id + '@example.test' },
        workspace: { id: 'workspace-' + id }, role: 'owner', deploymentAdmin: id === 'owner' };
} }));
vi.mock('../../auth/can', () => ({ requireCan: vi.fn() }));
vi.mock('../../utils/account-deletion/registry', () => ({ assertAccountOpen: vi.fn() }));

async function openPipe() {
    const network = new MemoryNetwork();
    const host = await network.host().start();
    const pipe = await network.device.connect(host.route, new AbortController().signal);
    const server = (await host.pipes[Symbol.asyncIterator]().next()).value;
    return { server, pipe, network };
}

async function pair() {
    const { server, pipe, network } = await openPipe();
    return { server, client: workspaceChannel(pipe), network };
}

afterEach(() => { configureRemoteAdmin(null); vi.unstubAllEnvs(); });

it('streams files and concurrent replies with backpressure, cancellation and interruption on loss', async () => {
    const { server, client, network } = await pair();
    let pullCount = 0;
    const cancelled = vi.fn();
    let sends = 0;
    const host = workspaceChannel(server, async (op, input, _, signal) => {
        const data = await new Response(input).arrayBuffer();
        if (op === 'file.upload') return new Response(data);
        sends++;
        if (sends === 2) {
            network.cut();
            return new Response(null);
        }
        signal.addEventListener('abort', cancelled);
        return new Response(new ReadableStream({ pull(controller) {
            pullCount++;
            controller.enqueue(new Uint8Array([42]));
        } }));
    });
    const stream = await client.request('chat.stream', {});
    const reader = stream.body!.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([42]));
    const file = new Blob(['x'.repeat(300_000)]);
    const res = await client.request('file.upload', file);
    expect(await res.text()).toBe(await file.text());
    expect(pullCount).toBeLessThan(10);
    await reader.cancel();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
    await expect(client.request('chat.stream', {})).rejects.toThrow('interrupted');
    await host.done;
    expect(sends).toBe(2);
});

it('paces shared uploads and downloads together without delaying chat', async () => {
    const { server, pipe } = await openPipe();
    const client = workspaceChannel(pipe, undefined, true);
    const file = new Blob([new Uint8Array(1024 * 1024)]);
    const host = workspaceChannel(server, async (op, body) => {
        await new Response(body).arrayBuffer();
        return op === 'file.download' ? new Response(file.stream()) : Response.json('ok');
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
    try {
        await client.request('file.upload', file);
        const download = (await client.request('file.download', {})).arrayBuffer();
        const finished = vi.fn();
        void download.then(finished);
        await vi.advanceTimersByTimeAsync(1);
        expect(await (await client.request('chat.stream', {})).json()).toBe('ok');
        expect(finished).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1000);
        expect((await download).byteLength).toBe(file.size);
    } finally { vi.useRealTimers(); client.close(); await host.done; }
});

it('streams files beyond the 32 MiB message ceiling in either direction', async () => {
    const { server, client } = await pair();
    const size = 33 * 1024 * 1024;
    const file = new Blob([new Uint8Array(size)]);
    const count = async (stream: ReadableStream<Uint8Array>) => {
        const reader = stream.getReader();
        let bytes = 0;
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) return bytes;
            bytes += chunk.value.byteLength;
        }
    };
    const host = workspaceChannel(server, async (op, input) => op === 'file.upload'
        ? Response.json(await count(input)) : new Response(file.stream()));
    try {
        expect(await (await client.request('file.upload', file)).json()).toBe(size);
        expect(await count((await client.request('file.download', {})).body!)).toBe(size);
    } finally { client.close(); await host.done; }
});

it('limits scope and keeps tools and background work off the Mac', () => {
    const identity = { user: 'alice', workspace: 'w', providerId: 'alice', email: 'alice@example.test' };
    expect(jsonOperation('sync.pull', { scope: { workspaceId: 'another' } }, {}, identity)).toBeUndefined();
    expect(jsonOperation('chat.stream', { tools: [{}] }, {}, identity)).toBeUndefined();
    expect(jsonOperation('chat.stream', { _background: true }, {}, identity)).toBeUndefined();
    expect(jsonOperation('router.credentials', {}, { account: 'other' }, identity)).toBeUndefined();
    expect(jsonOperation('file.commit', { workspace_id: 'other' }, {}, identity)).toBeUndefined();
    const scope = { workspaceId: 'w' };
    for (const op of ['sync.pull', 'sync.snapshot'] as const) {
        const read = jsonOperation(op, { scope }, {}, identity);
        expect(JSON.parse(read!.body!.toString()).tables).not.toContain('kv');
        expect(jsonOperation(op, { scope, tables: ['kv'] }, {}, identity)).toBeUndefined();
    }
    expect(jsonOperation('sync.push', { scope, ops: [{ tableName: 'threads' }, { tableName: 'kv', pk: 'ai_settings' }] }, {}, identity)).toBeUndefined();
    expect(jsonOperation('file.chatReferences', { files: [] }, {}, identity)?.path).toBe('/api/storage/chat-attachment-capability');
});

it('pins the listener, separates cookie jars, resumes an approved guest and rejects a withdrawn generation', async () => {
    vi.stubEnv('OR3_MAC_MANAGED_LOCAL', 'true');
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' });
    const certDir = mkdtempSync(join(tmpdir(), 'or3-mac-cert-'));
    let cert: Buffer;
    try {
        const keyPath = join(certDir, 'key.pem');
        writeFileSync(keyPath, key, { mode: 0o600 });
        cert = execFileSync('openssl', ['req', '-new', '-x509', '-key', keyPath, '-sha256',
            '-days', '1', '-config', 'desktop/local-server.cnf']);
    } finally {
        rmSync(certDir, { recursive: true, force: true });
    }
    const etag = '"' + 'a'.repeat(64) + '"';
    const downloads: Array<[string | undefined, string | undefined]> = [];
    let afterChange: (() => void) | undefined;
    const app = createApp().use(middleware).use(defineEventHandler(async event => {
        if (!event.context.remoteWorkspace) return { error: true };
        if (event.path === '/api/plugins/packages/notes/sha256-' + 'a'.repeat(64) + '/dist/client.mjs') {
            setResponseHeader(event, 'content-type', 'text/javascript');
            return 'export default {}';
        }
        if (event.path === '/api/shop/library') return { plugins: ['notes'] };
        if (event.path === '/api/plugins/runtime-manifest?scope=enabled') return { enabled: true, trusted: event.context.remoteTrustedPlugins };
        if (event.path === '/api/plugins/isolation/activation' && getHeader(event, 'x-or3-plugin-intent') === 'plugin')
            return { method: event.method, ...await readBody(event) };
        if (event.method === 'GET' && event.path === '/api/workspaces/models?workspaceId=workspace-owner')
            return { defaultModel: 'test/example' };
        if (event.method === 'POST' && event.path === '/api/workspaces/models')
            return { saved: (await readBody(event)).models };
        if (event.method === 'GET' && event.path === '/api/chat/limits?workspaceId=workspace-owner') {
            return { toolIterations: 4, generatedImages: 2 };
        }
        if (event.path === '/api/basic-auth/register' || event.path === '/api/basic-auth/sign-in') {
            const { email } = await readBody(event);
            setCookie(event, 'sid', email.split('@')[0]);
            return { ok: true };
        }
        if (event.path === '/api/basic-auth/change-password') {
            await readBody(event);
            afterChange?.();
            return { ok: true };
        }
        if (event.path === '/api/storage/presign-download') {
            await readBody(event);
            return { url: '/api/storage/fs/download?token=test', expiresAt: Date.now() + 60_000 };
        }
        if (event.path === '/api/storage/fs/download?token=test') {
            const range = getHeader(event, 'range');
            const validator = getHeader(event, 'if-range');
            downloads.push([range, validator]);
            setResponseHeader(event, 'ETag', etag);
            setResponseHeader(event, 'Accept-Ranges', 'bytes');
            if (range === 'bytes=2-' && validator === etag) {
                setResponseHeader(event, 'Content-Range', 'bytes 2-4/5');
                setResponseStatus(event, 206);
                return 'llo';
            }
            return 'hello';
        }
        const id = getCookie(event, 'sid');
        return { session: { authenticated: true, user: { id }, workspace: { id: 'workspace-' + id }, deploymentAdmin: true }, appAccessAllowed: true };
    }));
    const listener = createServer({ key, cert }, toNodeListener(app));
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const storageDirectory = mkdtempSync(join(tmpdir(), 'or3-mac-workspace-'));
    vi.stubEnv('OR3_STORAGE_FS_ROOT', storageDirectory);
    const origin = 'https://m-mac.example.test';
    const sharedSince = Date.now();
    const controllers: AbortController[] = [];
    async function connect(role: 'owner' | 'member', generation = 1, browser = false, revision = 1) {
        const { server, pipe } = await openPipe();
        const confirm = browser ? setRemoteTransport(pipe) : undefined;
        const client = browser ? { request: remoteRequest } : workspaceChannel(pipe);
        const controller = new AbortController();
        controllers.push(controller);
        const done = serveWorkspace({
            messages: server.messages, closed: server.closed, send: bytes => server.send(bytes),
            close: () => { controller.abort(); server.close(); },
        }, {
            role, deviceId: role, revision, sharingGeneration: generation, sharedSince,
            origin, workspaceOrigin: 'https://demo.staging.or3.net', storageDirectory, signal: controller.signal, authenticated: vi.fn(),
            loopbackOrigin: 'https://127.0.0.1:' + (listener.address() as AddressInfo).port,
            certificate: cert, ownerEmail: 'owner@example.test',
        });
        return { client, controller, done, confirm, read: async () => (await client.request('session.read', {})).json() };
    }
    try {
        mkdirSync(join(storageDirectory, 'admin'));
        vi.stubEnv('OR3_ADMIN_DATA_DIR', join(storageDirectory, 'admin'));
        using db = new DatabaseSync(join(storageDirectory, 'auth.sqlite'));
        db.exec("CREATE TABLE basic_auth_accounts (id TEXT, email TEXT); INSERT INTO basic_auth_accounts VALUES ('owner','owner@example.test')");
        using sync = new DatabaseSync(join(storageDirectory, 'sync.sqlite'));
        sync.exec(`CREATE TABLE workspaces (id TEXT, owner_user_id TEXT, created_at INT, deleted INT);
            CREATE TABLE workspace_members (workspace_id TEXT, user_id TEXT, role TEXT);
            INSERT INTO workspaces VALUES ('workspace-owner','owner',1,0), ('workspace-guest','guest',2,0);
            INSERT INTO workspace_members VALUES ('workspace-owner','owner','owner'), ('workspace-guest','guest','owner');`);
        configureRemoteAdmin({ origin, sharedSince, mode: 'open' });
        vi.stubGlobal('window', { location: { origin } });
        vi.stubGlobal('location', { origin });
        const owner = await connect('owner', 1, true);
        const member = await connect('member');
        expect(await owner.read()).toMatchObject({ session: { user: { id: 'owner' }, deploymentAdmin: false } });
        owner.confirm?.();
        const asset = await pluginFetch('/api/plugins/packages/notes/sha256-' + 'a'.repeat(64) + '/dist/client.mjs');
        expect(asset.headers.get('content-type')).toContain('text/javascript');
        expect(await asset.text()).toBe('export default {}');
        const api = pluginApi($fetch);
        expect(await api('/api/shop/library')).toEqual({ plugins: ['notes'] });
        expect(await api('/api/plugins/runtime-manifest')).toEqual({ enabled: true, trusted: true });
        expect(await api('/api/plugins/isolation/activation', { method: 'POST', body: JSON.stringify({ pluginId: 'notes' }) }))
            .toEqual({ method: 'POST', pluginId: 'notes' });
        expect(await api('/api/plugins/isolation/activation', { method: 'DELETE', body: JSON.stringify({ activationId: 'test' }) }))
            .toEqual({ method: 'DELETE', activationId: 'test' });
        await expect(pluginFetch('/api/admin/auth/marketplace')).rejects.toThrow('Unavailable');
        expect((await owner.client.request('plugins.enable', { id: 'notes', body: { workspaceId: 'workspace-guest' } })).status).toBe(403);
        expect((await owner.client.request('plugins.asset', { id: 'notes', digest: 'sha256-' + 'a'.repeat(64), entry: '../invalid' })).status).toBe(403);
        const limits = await workspaceFetch('/api/chat/limits?workspaceId=workspace-owner');
        expect(await limits.json()).toEqual({ toolIterations: 4, generatedImages: 2 });
        expect((await workspaceFetch('/api/chat/limits?workspaceId=workspace-guest')).status).toBe(403);
        const models = '/api/workspaces/models';
        expect(await (await workspaceFetch(models + '?workspaceId=workspace-owner')).json()).toEqual({ defaultModel: 'test/example' });
        expect((await workspaceFetch(models + '?workspaceId=other')).status).toBe(403);
        const save = (workspaceId: string) => workspaceFetch(models, {
            method: 'POST', body: JSON.stringify({ workspaceId, models: { pinned: [] } }),
        });
        expect(await (await save('workspace-owner')).json()).toEqual({ saved: { pinned: [] } });
        expect((await save('other')).status).toBe(403);
        const grant = async () => {
            const response = await owner.client.request('file.presignDownload', { workspace_id: 'workspace-owner' });
            const { url } = await response.json() as { url: string };
            expect(url).toContain('?handle=');
            return url;
        };
        const first = await workspaceFetch(await grant());
        expect(first.headers.get('accept-ranges')).toBe('bytes');
        expect(first.headers.get('etag')).toBe(etag);
        expect(first.headers.get('content-length')).toBe('5');
        await first.body?.cancel();
        const second = await grant();
        const resumed = await workspaceFetch(second, { headers: { Range: 'bytes=2-', 'If-Range': etag } });
        expect(resumed.status).toBe(206);
        expect(resumed.headers.get('content-range')).toBe('bytes 2-4/5');
        expect(resumed.headers.get('content-length')).toBe('3');
        expect(resumed.headers.get('etag')).toBe(etag);
        expect(await resumed.text()).toBe('llo');
        expect((await workspaceFetch(second)).status).toBe(403);
        expect((await workspaceFetch(await grant(), { headers: { Range: 'bytes=1-2,4-', 'If-Range': etag } })).status).toBe(403);
        const changed = '"' + 'b'.repeat(64) + '"';
        const replacement = await workspaceFetch(await grant(), { headers: { Range: 'bytes=2-', 'If-Range': changed } });
        expect(replacement.status).toBe(200);
        expect(await replacement.text()).toBe('hello');
        expect(downloads).toEqual([[undefined, undefined], ['bytes=2-', etag], ['bytes=2-', changed]]);
        expect(await member.read()).toMatchObject({ session: null });
        const lookup = vi.spyOn(identity, 'invitation');
        try {
            lookup.mockRejectedValueOnce(createError({ statusCode: 503 }))
                .mockRejectedValueOnce(createError({ statusCode: 403 }));
            const invite = () => member.client.request('auth.invite', { code: 'ABCD2345' });
            expect((await invite()).status).toBe(502);
            expect((await invite()).status).toBe(403);
        } finally { lookup.mockRestore(); }
        vi.stubEnv('OR3_STORAGE_FS_ROOT', join(storageDirectory, 'unavailable'));
        expect((await member.client.request('auth.signup', {})).status).toBe(507);
        expect(await owner.read()).toMatchObject({ session: { user: { id: 'owner' } } });
        vi.stubEnv('OR3_STORAGE_FS_ROOT', storageDirectory);
        for (let i = 0; i < 32; i++)
            db.prepare('INSERT INTO basic_auth_accounts VALUES (?, ?)').run(String(i), i + '@example.test');
        const credentials = { email: 'guest@example.test', password: 'fixture' };
        expect((await member.client.request('auth.signup', credentials)).status).toBe(409);
        db.exec("DELETE FROM basic_auth_accounts WHERE id = '0'");
        const signup = await member.client.request('auth.signup', credentials);
        expect(await signup.json()).toMatchObject({ remoteTrustedPlugins: false, session: { user: { id: 'guest' }, workspace: { id: 'workspace-guest' } } });
        const memberManifest = async () => (await member.client.request('plugins.manifest', {})).json();
        saveRemotePluginPolicy({ mode: 'selected', selected: ['other'] });
        expect(await memberManifest()).toMatchObject({ trusted: false });
        saveRemotePluginPolicy({ mode: 'selected', selected: ['guest'] });
        expect(await memberManifest()).toMatchObject({ trusted: true });
        expect(() => saveRemotePluginPolicy({ mode: 'everyone', selected: [] })).toThrow();
        configureRemoteAdmin({ origin, sharedSince, mode: 'invite_only' });
        saveRemotePluginPolicy({ mode: 'everyone', selected: [] });
        expect(await memberManifest()).toMatchObject({ trusted: true });
        for (const workspaceOrigin of [undefined, 'https://demo.or3.chat', 'https://or3.net', 'https://demo.or3.net.example']) {
            expect(allowRemoteTrustedPlugins({ role: 'owner', workspaceOrigin }, 'owner')).toBe(false);
        }
        saveRemotePluginPolicy({ mode: 'disabled', selected: [] });
        expect(await api('/api/plugins/runtime-manifest')).toEqual({ enabled: true, trusted: false });
        writeFileSync(join(storageDirectory, 'admin', 'remote-plugins.json'), '{');
        expect(await owner.read()).toMatchObject({ remoteTrustedPlugins: false });
        expect(signup.headers.has('set-cookie')).toBe(false);
        member.controller.abort('disconnected');
        await member.done;
        const rejoined = await connect('member');
        expect(await rejoined.read()).toMatchObject({ session: { user: { id: 'guest' } } });
        expect(await owner.read()).toMatchObject({ session: { user: { id: 'owner' } } });
        const handoff = await connect('member');
        await rejoined.done;
        expect(await handoff.read()).toMatchObject({ session: { user: { id: 'guest' } } });
        handoff.controller.abort('disconnected');
        await handoff.done;
        const nextMember = await connect('member', 2);
        expect(await nextMember.read()).toMatchObject({ session: null });
        sync.exec("INSERT INTO workspace_members VALUES ('workspace-guest','other','member')");
        const refused = await nextMember.client.request('auth.signin', credentials);
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ clientDiscarded: true });
        sync.exec("DELETE FROM workspace_members WHERE workspace_id='workspace-guest' AND user_id='other'");
        expect((await nextMember.client.request('session.read', {})).status).toBe(403);
        nextMember.controller.abort('disconnected');
        await nextMember.done;
        const repaired = await connect('member', 2);
        const accepted = await repaired.client.request('auth.signin', credentials);
        expect(await accepted.json()).toMatchObject({ session: { user: { id: 'guest' } } });
        // A restore invalidates the pin. Lose the connection after the grant was
        // consumed and the password changed, before session enrollment can run.
        db.exec("INSERT INTO basic_auth_accounts VALUES ('guest','guest@example.test')");
        const restored = await connect('member', 3, false, 2);
        afterChange = () => restored.controller.abort('disconnected');
        const password = 'updated password';
        await expect(restored.client.request('auth.signin', {
            ...credentials, code: 'ABCD2345', newPassword: password,
        })).rejects.toThrow('interrupted');
        await restored.done;
        expect(consume).toHaveBeenCalledOnce();
        for (let retry = 0; retry < 2; retry++) {
            const fresh = await connect('member', 3, false, 2);
            const result = await fresh.client.request('auth.signin', { email: credentials.email, password });
            expect(result.status).toBe(403);
            expect(await result.json()).toMatchObject({ clientDiscarded: true, invitationRequired: true });
            fresh.controller.abort('disconnected');
            await fresh.done;
        }
        expect(consume).toHaveBeenCalledOnce();
        sync.exec("INSERT INTO workspace_members VALUES ('workspace-owner','guest','member')");
        const denied = await owner.client.request('session.read', {});
        expect(denied.status).toBe(403);
        expect(await denied.json()).not.toHaveProperty('pairingRequired');
        sync.exec("DELETE FROM workspace_members WHERE workspace_id='workspace-owner' AND user_id='guest'");
        version.mockResolvedValueOnce('2');
        const stale = await connect('owner');
        const expired = await stale.client.request('session.read', {});
        expect(expired.status).toBe(403);
        expect(await expired.json()).toMatchObject({ pairingRequired: true });
    } finally {
        setRemoteTransport(null);
        vi.unstubAllGlobals();
        controllers.forEach(controller => controller.abort());
        listener.close();
        listener.closeAllConnections();
        rmSync(storageDirectory, { force: true, recursive: true });
    }
});
