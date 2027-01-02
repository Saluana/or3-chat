// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createApp, createRouter, toNodeListener } from 'h3';
import { createServer } from 'node:http';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { asyncStore, openInboxSqlite } from './sqlite';
import { cloudInvitation, cloudTurn, cloudTurnsPage } from '../../../shared/mcp/cloud-agents';
import { registerInboxStore } from '../store';
import { testRuntimeConfig } from '../../../tests/setup';
import { ownerRoute } from '../owner';
import download from '../../api/mcp/attachments/[token]';
import mcp from '../../api/mcp';
import oauth from '../../api/mcp-issuer/[...path]';
import discovery from '../discovery';
import { startAgent } from './agent';
import { deliver, destination, dispatch } from '../routine';
import { availability } from '../runtime';

const fixture = vi.hoisted(() => ({ provider: 'sqlite', owner: 'owner', workspace: 'ws', member: true, enabled: true, limited: false, secret: '', storeAway: false }));
vi.mock('../../api/agents/_request', () => ({ readAgentsSwitch: async () => ({ enabled: fixture.enabled, generation: 1 }) }));
vi.mock('../../api/workspaces/_helpers', () => ({
    requireWorkspaceSession: async () => ({ user: { id: fixture.owner }, workspace: { id: fixture.workspace } }),
}));
vi.mock('../../auth/store/registry', () => ({
    getAuthWorkspaceStore: (id: string) => id !== fixture.provider ? null : ({ listUserWorkspaces: async () => fixture.member ? [{ id: 'ws', name: 'test', role: 'owner' }] : [] }),
}));
vi.mock('../../secrets/registry', () => ({ accountVaultInventory: () => undefined, getActiveSecretStore: () => ({
    inspect: async () => fixture.secret ? { ref: { revision: 1 }, state: 'available' } : null,
    put: async ({ value }: { value: string }) => { fixture.secret = value; },
    resolve: async () => {
        if (fixture.storeAway) throw Error('away');
        return { value: fixture.secret };
    },
    delete: async () => { fixture.secret = ''; },
}) }));
vi.mock('../../utils/rate-limit/store', () => ({ getRateLimitProvider: () => ({ checkAndRecord: async () => ({ allowed: !fixture.limited }) }) }));

it.each(['sqlite', 'convex'])('pairs and answers through HTTP with %s, enforces ownership, redacts and revokes', async provider => {
    fixture.provider = provider;
    fixture.enabled = true;
    const sqlite = await openInboxSqlite();
    const config = testRuntimeConfig.value as Record<string, unknown>;
    testRuntimeConfig.value = { ...config, auth: { enabled: true },
        sync: { provider }, secrets: { namespace: 'test' }, security: { proxy: {} } };
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const app = createApp();
    const router = createRouter();
    router.use('/api/mcp/attachments/:token', download).use('/api/mcp', mcp).use('/api/mcp-issuer/**', oauth).use('/.well-known/**', discovery)
        .get('/owner', ownerRoute('list'))
        .delete('/owner/:id/setup', ownerRoute('cancelSetup')).delete('/owner/:id/history', ownerRoute('erase'))
        .post('/owner', ownerRoute('invite')).post('/owner/consent', ownerRoute('consent'))
        .post('/owner/:id/confirm', ownerRoute('confirm')).put('/owner/:id/routine', ownerRoute('routine'))
        .put('/owner/:id/wake', ownerRoute('wake')).post('/owner/:id/turns/:request/retry', ownerRoute('retry'))
        .post('/owner/:id/turns', ownerRoute('send')).get('/owner/:id/turns', ownerRoute('page'))
        .get('/owner/:id/turns/:client', ownerRoute('status')).delete('/owner/:id', ownerRoute('disconnect'));
    app.use(router);
    const http = createServer(toNodeListener(app)).listen(0, '127.0.0.1');
    const spare = createServer().listen(0, '127.0.0.1');
    await Promise.all([once(http, 'listening'), once(spare, 'listening')]);
    const port = (http.address() as {port: number}).port;
    const origin = 'http://127.0.0.1:' + port;
    const receiver = 'http://127.0.0.1:' + (spare.address() as {port: number}).port;
    spare.close();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    for (const [key,value] of Object.entries({
        PW_PORT: String(port), TEST: 'true', OR3_PRODUCTION_JOURNEY_TEST_HARNESS: 'true',
        OR3_MCP_ENABLED: 'true', OR3_MCP_DISPATCH: 'true', OR3_MCP_ORIGIN: origin,
        OR3_MCP_CLIENT_ID: 'fixture', OR3_MCP_REDIRECT_URI: receiver + '/callback',
        OR3_MCP_FIXTURE_ROUTINE: receiver + '/wake', OR3_MCP_KEY: randomBytes(32).toString('base64url'),
        OR3_MCP_JWKS: JSON.stringify({ keys: [privateKey.export({ format: 'jwk' })] }),
    })) vi.stubEnv(key, value);
    let agent: Awaited<ReturnType<typeof startAgent>> | undefined;
    try {
        expect(await availability()).toBe('no_store');
        const { store } = sqlite;
        registerInboxStore({ id: provider, create: () => provider === 'sqlite' ? store : asyncStore(store) });
        const active = await availability();
        expect(typeof active === 'string' ? active : 'ready').toBe('ready');
        expect((await fetch(origin + '/api/mcp', { headers: { cookie: 'session=fake' } })).status).toBe(401);
        agent = await startAgent(origin);
        const jar = new Map<string,string>();
        async function call(url: string, body?: unknown, method = body ? 'POST' : 'GET', current = true) {
            const response = await fetch(new URL(url, origin), {
                method, redirect: 'manual', body: JSON.stringify(body), headers: {
                    ...(current ? { 'x-or3-inbox-version': '2', 'x-or3-reply-files': '1', 'x-or3-muse-recovery': '1' } : {}),
                    origin, accept: 'text/html', 'content-type': 'application/json', 'x-or3-agents-intent': 'link',
                    'x-or3-cloud-intent': 'mutation', cookie: [...jar.values()].join('; '),
                },
            });
            for (const part of response.headers.getSetCookie()) jar.set(part.split('=')[0]!, part.split(';')[0]!);
            return response;
        }
        expect((await fetch(origin + '/owner', { method: 'POST' })).status).toBe(403);
        const cancelled = cloudInvitation.parse(await (await call('/owner', { name: 'cancel', provider: 'grok' })).json());
        const cancel = '/owner/' + cancelled.agent.id + '/setup';
        fixture.workspace = 'other';
        expect((await call(cancel, {}, 'DELETE')).status).toBe(404);
        fixture.workspace = 'ws';
        expect((await call(cancel, {}, 'DELETE')).status).toBe(200);
        expect(store.get(cancelled.agent.id)).toBeUndefined();
        const invitation = cloudInvitation.parse(await (await call('/owner', { name: 'fixture', provider: 'grok' })).json());
        const id = invitation.agent.id;
        const base = '/owner/' + id;
        const login = await call(agent.authorizationUrl);
        const uid = new URL(login.headers.get('location')!, origin).searchParams.get('uid');
        expect((await call('/owner/consent', { uid, code: 'bad' })).status).toBe(400);
        const consent = await call('/owner/consent', { uid, code: invitation.code.toLowerCase().replace(/^(.{4})/, '$1-') });
        expect(consent.status).toBe(200);
        const { challenge, redirect } = await consent.json() as { challenge: string; redirect: string };
        const resume = await call(redirect);
        const callback = await fetch(resume.headers.get('location')!);
        expect(callback.status).toBe(200);
        expect((await call(base + '/confirm', { challenge })).status).toBe(200);
        await expect(destination('http://127.0.0.1:1/admin')).rejects.toThrow();
        expect((await call(base + '/routine', { url: agent.routineUrl, key: agent.routineKey }, 'PUT')).status).toBe(200);
        await dispatch();
        expect(store.get(id)?.status).toBe('testing');
        await agent.answer();
        expect(store.get(id)?.status).toBe('active');
        const turns = base + '/turns';
        const file = { name: "bird's 🐦.txt", data: 'z'.repeat(33000) + 'OR3_END', mimeType: 'text/plain' };
        const input = { clientId: 'stable', text: 'SENTINEL', attachments: [file] };
        expect((await call(turns, { ...input, text: '💡'.repeat(4097) })).status).toBe(413);
        fixture.limited = true;
        expect((await call(turns, input)).status).toBe(429);
        fixture.limited = false;
        expect(store.status(id, 'stable')).toBeUndefined();
        expect((await call(turns, { ...input, text: 'x'.repeat(65536) })).status).toBe(413);
        expect((await call(turns, { ...input, owner: 'other' })).status).toBe(400);
        const turn = cloudTurn.parse(await (await call(turns, input)).json());
        expect((await call(base, {}, 'DELETE', false)).status).toBe(409);
        expect(store.get(id)?.status).toBe('active');
        expect((await call(base + '/setup', {}, 'DELETE')).status).toBe(409);
        expect((await call(base + '/history', {}, 'DELETE')).status).toBe(409);
        expect(await (await call('/owner')).json()).toMatchObject({ agents: [{ id, revision: expect.any(Number) }] });
        expect(JSON.stringify(await (await call('/owner', undefined, 'GET', false)).json())).not.toContain('"revision"');
        expect(cloudTurn.parse(await (await call(turns + '/stable')).json()).requestId).toBe(turn.requestId);
        expect((await call(turns, { ...input, text: 'conflict' })).status).toBe(409);
        // Nothing was sent, so it is tried again instead of staying uncertain.
        fixture.storeAway = true;
        await dispatch();
        expect(store.status(id, 'stable')?.alert).toBe('waiting');
        fixture.storeAway = false;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_001);
        await dispatch();
        clock.mockRestore();
        expect(store.status(id, 'stable')?.alert).toBe('accepted');
        const zip = { name: 'project.zip', dataBase64: Buffer.alloc(100000, 17).toString('base64') };
        const item = await agent.answer('answer', [zip, { name: 'readme.md', text: 'REPLY_ONLY 🐦' }]);
        const replyUrl = turns + '/stable?attachment=reply-0';
        const history = cloudTurnsPage.parse(await (await call(turns)).json());
        expect(history.turns.at(-1)?.reply?.attachments).toMatchObject([
            { id: 'reply-0', name: zip.name, sizeBytes: 100000, mimeType: 'application/zip' },
            { id: 'reply-1', name: 'readme.md', mimeType: 'text/markdown' },
        ]);
        expect(JSON.stringify(history)).not.toContain(zip.dataBase64);
        expect(await (await call(replyUrl)).json()).toEqual({ ...zip, mimeType: 'application/zip' });
        expect(await (await call(turns + '/stable?attachment=reply-1')).json()).toMatchObject({
            dataBase64: Buffer.from('REPLY_ONLY 🐦').toString('base64'),
        });
        expect((await call(turns + '/stable?attachment=reply-2')).status).toBe(404);
        expect(await (await call(turns + '/stable?attachment=0')).json()).toEqual(file);
        const legacy = cloudTurnsPage.parse(await (await call(turns, undefined, 'GET', false)).json());
        expect(legacy.turns.at(-1)?.reply?.attachments).toBeUndefined();
        expect(JSON.stringify(legacy)).not.toContain(zip.dataBase64);
        expect(JSON.stringify(log.mock.calls)).not.toContain('REPLY_ONLY');
        const info = item.attachments![0]!;
        expect(info.sizeBytes).toBe(file.data.length);
        const url = info.downloadUrl!;
        expect(new URL(url).origin).toBe(origin);
        expect(Date.parse(info.expiresAt!)).toBeLessThanOrEqual(Date.now() + 86400000);
        expect((await fetch(url, { method: 'HEAD' })).status).toBe(200);
        expect((await fetch(url, { headers: { 'sec-purpose': 'prefetch' } })).status).toBe(404);
        expect((await fetch(url, { headers: { range: 'bytes=1-' } })).status).toBe(404);
        const pair = await Promise.all([fetch(url), fetch(url)]);
        expect(pair.map(r => r.status).sort()).toEqual([200, 404]);
        const accepted = pair.find(r => r.ok)!;
        expect(accepted.headers.get('cache-control')).toContain('no-store');
        expect(accepted.headers.get('content-disposition')).toContain('bird%27s%20');
        expect(await accepted.text()).toBe(file.data);
        expect((await fetch(url, { headers: { range: 'bytes=1-', 'if-range': accepted.headers.get('etag')! } })).status).toBe(404);
        await expect(agent.renew('other.' + info.attachmentId.split('.')[1] + '.0')).rejects.toThrow();
        await expect(agent.renew(info.attachmentId.slice(0, -1) + '1')).rejects.toThrow();
        const replaced = await agent.renew(info.attachmentId);
        const renewed = await agent.renew(info.attachmentId);
        expect((await fetch(replaced)).status).toBe(404);
        expect(await (await fetch(renewed)).text()).toBe(file.data);
        const pending = await agent.renew(info.attachmentId);
        expect(JSON.stringify(log.mock.calls)).not.toContain(new URL(url).pathname.split('/').pop());
        expect(JSON.stringify(log.mock.calls)).not.toContain('OR3_END');
        expect(cloudTurnsPage.parse(await (await call(turns)).json()).turns.at(-1)?.reply?.text).toBe('answer');
        fixture.owner = 'other';
        expect((await call(replyUrl)).status).toBe(404);
        expect((await call(turns)).status).toBe(404);
        fixture.owner = 'owner';
        fixture.workspace = 'other';
        expect((await call(replyUrl)).status).toBe(404);
        expect((await call(turns)).status).toBe(404);
        fixture.workspace = 'ws';
        expect((await call(turns, { ...input, clientId: 'new' })).status).toBe(200);
        fixture.member = false;
        expect((await fetch(pending)).status).toBe(404);
        await dispatch();
        expect(store.get(id)?.status).toBe('revoked');
        await expect(agent.assertDenied(turn.requestId)).rejects.toThrow();
        await dispatch();
        expect(fixture.secret).toBe('');
        fixture.member = true;
        expect((await call(base + '/history', {}, 'DELETE', false)).status).toBe(409);
        expect(store.status(id, 'stable')?.requestId).toBe(turn.requestId);
        expect((await call(replyUrl)).status).toBe(200);
        expect((await call(base + '/history', {}, 'DELETE')).status).toBe(200);
        expect(store.get(id)).toBeUndefined();
        expect((await call(replyUrl)).status).toBe(404);
        const actor = { owner: 'owner', workspace: 'ws' };
        const expiring = store.invite(actor, 'expiring', 'test-digest', 1);
        store.pair(actor, 'test-digest', 'test-binding', 'test-challenge', 1);
        store.confirm(expiring.id, 'test-challenge');
        expect((await call('/owner/' + expiring.id + '/routine', {
            url: agent.routineUrl, key: agent.routineKey,
        }, 'PUT')).status).toBe(200);
        expect(Boolean(fixture.secret)).toBe(true);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 86400001);
        await dispatch();
        expect(store.get(expiring.id)?.status).toBe('revoked');
        expect(fixture.secret).toBe('');
        expect(store.claim()).toBeUndefined();
        vi.useRealTimers();
        // Switch the same local fixture to Muse. No external connector or live data.
        vi.stubEnv('OR3_MCP_MUSE_ENABLED', 'true');
        const muse = store.invite(actor, 'muse', 'muse-digest', 1);
        store.pair(actor, 'muse-digest', 'muse:fixture', 'challenge', 1);
        store.confirm(muse.id, 'challenge');
        store.routine(muse.id);
        store.reply(muse.id, store.read(muse.id)!.requestId, 'challenge');
        const path = '/owner/' + muse.id;
        const messages = path + '/turns';
        expect((await call(path + '/wake', { enabled: true }, 'PUT')).status).toBe(200);
        const sent = cloudTurn.parse(await (await call(messages, { text: 'hello', clientId: 'fixture' })).json());
        const retry = messages + '/' + sent.requestId + '/retry';
        expect((await call(retry, {})).status).toBe(409);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(sent.createdAt + 3 * 60_000);
        const delayed = cloudTurnsPage.parse(await (await call(messages)).json());
        expect(delayed.museRecovery).toEqual({ requestId: sent.requestId, stalled: false });
        expect(await (await call(messages, undefined, 'GET', false)).json()).not.toHaveProperty('museRecovery');
        vi.setSystemTime(sent.createdAt + 9 * 60_000);
        const changes = cloudTurnsPage.parse(await (await call(messages + '?after=' + delayed.cursor)).json());
        expect(changes.turns).toHaveLength(0);
        expect(changes.museRecovery?.stalled).toBe(true);
        fixture.workspace = 'another';
        expect((await call(retry, {})).status).toBe(404);
        fixture.workspace = 'ws';
        expect((await call(retry, { text: 'replace' })).status).toBe(400);
        const originalMarker = store.museSignal(muse.id);
        expect((await call(retry, {})).status).toBe(200);
        expect((await call(retry, {})).status).toBe(409);
        expect(store.museSignal(muse.id)).not.toBe(originalMarker);
        expect(store.page(muse.id).turns).toHaveLength(2);
        expect(store.claimMuse(muse.id)?.requestId).toBe(sent.requestId);
        expect(store.claimMuse(muse.id)).toBeUndefined();
        vi.setSystemTime(Date.now() + 9 * 60_000);
        expect((await call(path + '/wake', { enabled: false }, 'PUT')).status).toBe(200);
        expect((await call(retry, {})).status).toBe(403);
        vi.useRealTimers();
        vi.stubEnv('OR3_MCP_GROK_ENABLED', 'true');
        vi.stubEnv('OR3_MCP_DOT_ENABLED', 'true');
        const bot = store.invite(actor, 'Grok test', 'bot-digest', 1);
        store.pair(actor, 'bot-digest', 'muse:grok:fixture', '123456', 1);
        store.confirm(bot.id, '123456');
        store.routine(bot.id);
        store.reply(bot.id, store.read(bot.id)!.requestId, '123456');
        const all = await (await call('/owner')).json();
        expect(all.providers.map((item: { provider: string }) => item.provider)).toEqual(['chatgpt', 'muse', 'grok']);
        expect(all.agents).toContainEqual(expect.objectContaining({ id: bot.id, provider: 'grok', delivery: { kind: 'manual' } }));
        const grokPath = '/owner/' + bot.id;
        expect((await call(grokPath + '/wake', { enabled: true }, 'PUT')).status).toBe(403);
        const sendBot = () => call(grokPath + '/turns', { text: 'hello', clientId: 'test-grok' });
        expect((await sendBot()).status).toBe(200);
        vi.stubEnv('OR3_MCP_GROK_ENABLED', 'false');
        expect((await sendBot()).status).toBe(403);
        fixture.enabled = false;
        expect((await call('/api/mcp')).status).toBe(404);
        for (const value of [input.text, invitation.code, agent.routineKey, agent.routineUrl, challenge])
            expect(JSON.stringify(log.mock.calls).includes(value)).toBe(false);
    } finally {
        vi.useRealTimers();
        await agent?.close();
        http.close();
        http.closeAllConnections();
        await sqlite.destroySqliteDb();
        testRuntimeConfig.value = config;
        vi.unstubAllEnvs();
        log.mockRestore();
    }
}, 30000);

it('does not follow redirects or forward credentials and bounds a stalled response', async () => {
    let calls = 0;
    const http = createServer((req, res) => {
        calls++;
        if (req.url === '/redirect') res.writeHead(307, { location: '/other' }).end();
        else if (req.url === '/other') res.end();
    }).listen(0, '127.0.0.1');
    await once(http, 'listening');
    const origin = 'http://127.0.0.1:' + (http.address() as {port: number}).port;
    try {
        expect(await deliver(new URL('/redirect', origin), 'fixture', 'ref')).toBe('uncertain');
        expect(calls).toBe(1);
        await expect(deliver(new URL('/stall', origin), 'fixture', 'ref')).rejects.toThrow();
        expect(calls).toBe(2);
    } finally { http.close(); http.closeAllConnections(); }
}, 10000);
