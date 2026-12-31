// Agent link tests end at the message pipe. This suite exercises the streaming
// adapter and the actual TLS-to-H3 boundary with separate owner and member sessions.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp, createError, defineEventHandler, getCookie, readBody, setCookie, toNodeListener } from 'h3';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryNetwork } from '../../../packages/agent-link/test-kit/memory';
import { workspaceChannel } from '../../../shared/remote-access/workspace';
import { configureRemoteAdmin } from '../../admin/remote-registration';
import middleware from '../../middleware/00.remote-workspace';
import { serveWorkspace } from '../host';
import * as identity from '../identity';
import { jsonOperation } from '../operations';

vi.mock('#imports', () => ({ useRuntimeConfig: () => ({}) }));
vi.mock('../../auth/registry', () => ({ getAuthProvider: () => ({
    appSessionVersion: async () => '1',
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

async function pair() {
    const network = new MemoryNetwork();
    const host = await network.host().start();
    const pipe = await network.device.connect(host.route, new AbortController().signal);
    const server = (await host.pipes[Symbol.asyncIterator]().next()).value;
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
    const cert = execFileSync('openssl', ['req', '-new', '-x509', '-key', '/dev/stdin', '-sha256',
        '-days', '1', '-config', 'desktop/local-server.cnf'], { input: key });
    const app = createApp().use(middleware).use(defineEventHandler(async event => {
        if (!event.context.remoteWorkspace) return { error: true };
        if (event.path === '/api/basic-auth/register') {
            const { email } = await readBody(event);
            setCookie(event, 'sid', email.split('@')[0]);
            return { ok: true };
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
    async function connect(role: 'owner' | 'member', generation = 1) {
        const { server, client } = await pair();
        const controller = new AbortController();
        controllers.push(controller);
        const done = serveWorkspace({
            messages: server.messages, closed: server.closed, send: bytes => server.send(bytes),
            close: () => { controller.abort(); server.close(); },
        }, {
            role, deviceId: role, revision: 1, sharingGeneration: generation, sharedSince,
            origin, storageDirectory, signal: controller.signal, authenticated: vi.fn(),
            loopbackOrigin: 'https://127.0.0.1:' + (listener.address() as AddressInfo).port,
            certificate: cert, ownerEmail: 'owner@example.test',
        });
        return { client, controller, done, read: async () => (await client.request('session.read', {})).json() };
    }
    try {
        mkdirSync(join(storageDirectory, 'admin'));
        using db = new DatabaseSync(join(storageDirectory, 'auth.sqlite'));
        db.exec("CREATE TABLE basic_auth_accounts (id TEXT, email TEXT); INSERT INTO basic_auth_accounts VALUES ('owner','owner@example.test')");
        using sync = new DatabaseSync(join(storageDirectory, 'sync.sqlite'));
        sync.exec(`CREATE TABLE workspaces (id TEXT, owner_user_id TEXT, created_at INT, deleted INT);
            CREATE TABLE workspace_members (workspace_id TEXT, user_id TEXT, role TEXT);
            INSERT INTO workspaces VALUES ('workspace-owner','owner',1,0), ('workspace-guest','guest',2,0);
            INSERT INTO workspace_members VALUES ('workspace-owner','owner','owner'), ('workspace-guest','guest','owner');`);
        configureRemoteAdmin({ origin, sharedSince, mode: 'open' });
        const owner = await connect('owner');
        const member = await connect('member');
        expect(await owner.read()).toMatchObject({ session: { user: { id: 'owner' }, deploymentAdmin: false } });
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
        expect(await signup.json()).toMatchObject({ session: { user: { id: 'guest' }, workspace: { id: 'workspace-guest' } } });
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
        expect(await (await connect('member', 2)).read()).toMatchObject({ session: null });
        sync.exec("INSERT INTO workspace_members VALUES ('workspace-owner','guest','member')");
        expect((await owner.client.request('session.read', {})).status).toBe(403);
    } finally {
        controllers.forEach(controller => controller.abort());
        listener.close();
        listener.closeAllConnections();
        rmSync(storageDirectory, { force: true, recursive: true });
    }
});
