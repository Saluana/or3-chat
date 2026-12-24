/** Setting up a relay in Admin, and what the relay and the pages get from it. Real handlers and files. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, createError, createRouter, toWebHandler } from 'h3';

const fixture = vi.hoisted(() => ({ directory: '', admin: true, enabled: true, resolves: true }));
const config = { agentRelayToken: '' as string | number, public: { agentRelayUrl: '' } };
vi.mock('#imports', () => ({ useRuntimeConfig: () => config }));
vi.mock('node:dns/promises', () => ({ lookup: async () => { if (!fixture.resolves) throw new Error('ENOTFOUND'); return { address: '192.0.2.1' }; } }));
vi.mock('../../admin/auth/data-paths', () => ({ resolveAdminDataDir: () => fixture.directory }));
vi.mock('../../admin/api', () => ({ requireAdminApiContext: async (_event: unknown, needs: { superAdminOnly?: boolean }) => {
    if (!fixture.admin || !needs.superAdminOnly) throw createError({ statusCode: 403 });
    return { principal: { kind: 'super_admin', username: 'owner' } };
} }));
vi.mock('../../admin/auth/rate-limit', () => ({ enforceGenericAdminRateLimit: () => undefined }));
vi.mock('../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => true }));
vi.mock('../../api/agents/_request', () => ({ readAgentsSwitch: async () => ({ enabled: fixture.enabled, generation: 0 }) }));
vi.mock('nitropack/runtime', () => ({ defineNitroPlugin: (plugin: unknown) => plugin }));

const { createRelaySettingStore, readRelayAddress, relayFingerprint } = await import('../../../shared/agents/server/relay-setting-store');
const { createRelayIdStore } = await import('../../../shared/agents/server/relay-ids');
const { relayOrigins } = await import('../relay');
const router = createRouter()
    .get('/api/admin/agents-relay', (await import('../../api/admin/agents-relay.get')).default)
    .post('/api/admin/agents-relay', (await import('../../api/admin/agents-relay.post')).default)
    .post('/api/agents/relay/admit', (await import('../../api/agents/relay/admit.post')).default);
const handle = toWebHandler(createApp().use(router));
async function call(method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
    const response = await handle(new Request(`http://or3.test${path}`, {
        method, headers: { 'content-type': 'application/json', ...options.headers },
        ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    }));
    const text = await response.text();
    try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text as any }; }
}
const act = (body: unknown) => call('POST', '/api/admin/agents-relay', { body });
const admit = (id: string, secret: string) =>
    call('POST', '/api/agents/relay/admit', { headers: { authorization: `Bearer ${secret}`, 'x-iroh-endpoint-id': id } });
const id = (letter: string) => letter.repeat(64);
const setUp = async (address = 'relay.example.com') => (await act({ action: 'prepare', address, contact: 'owner@example.com' })).body.secret as string;
async function working(address?: string) {
    const secret = await setUp(address);
    await act({ action: 'check', id: id('a') });
    await admit(id('a'), secret);
    expect((await act({ action: 'checked', id: id('a') })).body.heard).toBe('asked');
    return secret;
}

fixture.directory = mkdtempSync(join(tmpdir(), 'or3-relay-'));
beforeEach(async () => {
    Object.assign(fixture, { admin: true, enabled: true, resolves: true });
    Object.assign(config, { agentRelayToken: '', public: { agentRelayUrl: '' } });
    await rm(join(fixture.directory, 'agents-relay.json'), { force: true });
});
afterAll(() => rmSync(fixture.directory, { recursive: true, force: true }));

describe('the relay’s address', () => {
    it('takes a name or a whole https address and nothing else', () => {
        expect(readRelayAddress(' relay.example.com ')).toBe('https://relay.example.com/');
        expect(readRelayAddress('https://Relay.example.com')).toBe('https://relay.example.com/');
        for (const bad of ['', 'relay', 'http://relay.example.com', 'relay.example.com/path', 'a b.com', 'https://u:p@relay.example.com', 'relay.example.com?x=1', "relay.example.com;script-src *"]) {
            expect(readRelayAddress(bad), bad).toBeUndefined();
        }
    });
});

describe('setting up a relay', () => {
    it('gives the secret once and keeps only its fingerprint', async () => {
        const { status, body } = await act({ action: 'prepare', address: 'relay.example.com', contact: 'owner@example.com' });
        expect(status).toBe(200);
        expect(body.secret).toMatch(/^[0-9a-f]{64}$/);
        expect(body.relay).toEqual({ source: 'admin', draft: { url: 'https://relay.example.com/', contact: 'owner@example.com', fingerprint: relayFingerprint(body.secret) } });
        for (const file of ['agents-relay.json', 'activity-journal.jsonl']) {
            expect(await readFile(join(fixture.directory, file), 'utf8')).not.toContain(body.secret);
        }
        expect(JSON.stringify((await call('GET', '/api/admin/agents-relay')).body)).not.toContain(body.secret);
    });

    it('turns on only after the relay really asked with the right secret', async () => {
        const secret = await setUp();
        expect((await act({ action: 'check', id: id('b') })).body).toEqual({ url: 'https://relay.example.com/', found: true });
        expect((await act({ action: 'checked', id: id('b') })).body).toMatchObject({ heard: 'nothing', relay: { draft: {} } });
        expect((await admit(id('b'), 'f'.repeat(64))).status).toBe(401);
        expect((await act({ action: 'checked', id: id('b') })).body.heard).toBe('wrong_secret');
        expect(await admit(id('b'), secret)).toMatchObject({ status: 200 });
        const { body } = await act({ action: 'checked', id: id('b') });
        expect(body).toMatchObject({ heard: 'asked', relay: { source: 'admin', url: 'https://relay.example.com/' } });
        expect(body.relay.draft).toBeUndefined();
        expect((await act({ action: 'checked', id: id('c') })).body.heard).toBe('ended');
    });

    it('keeps the working relay until a new one passes', async () => {
        const first = await working();
        const second = await setUp('other.example.com');
        expect((await call('GET', '/api/admin/agents-relay')).body).toMatchObject({ url: 'https://relay.example.com/', draft: { url: 'https://other.example.com/' } });
        // The old relay answering is not proof of the new one.
        await act({ action: 'check', id: id('d') });
        await admit(id('d'), first);
        expect((await act({ action: 'checked', id: id('d') })).body).toMatchObject({ heard: 'old_relay', relay: { url: 'https://relay.example.com/' } });
        await admit(id('d'), second);
        await act({ action: 'check', id: id('d') });
        await admit(id('d'), second);
        expect((await act({ action: 'checked', id: id('d') })).body.relay.url).toBe('https://other.example.com/');
        expect((await admit(id('d'), first)).status).toBe(401);
    });

    it('can be given up, turned off and on again', async () => {
        const secret = await working();
        await setUp('other.example.com');
        expect((await act({ action: 'cancel' })).body.relay).toMatchObject({ url: 'https://relay.example.com/' });
        const off = (await act({ action: 'off' })).body.relay;
        expect(off.url).toBeUndefined();
        expect(off.draft.url).toBe('https://relay.example.com/');
        await act({ action: 'check', id: id('e') });
        await admit(id('e'), secret);
        expect((await act({ action: 'checked', id: id('e') })).body.relay.url).toBe('https://relay.example.com/');
    });

    it('stays off when the answer comes after it was turned off', async () => {
        const secret = await setUp();
        await act({ action: 'check', id: id('b') });
        await admit(id('b'), secret);
        await act({ action: 'cancel' });
        expect((await act({ action: 'checked', id: id('b') })).body).toMatchObject({ heard: 'ended', relay: { source: 'none' } });
        const again = await working();
        await act({ action: 'check', id: id('b'), active: true });
        await admit(id('b'), again);
        await act({ action: 'off' });
        const { heard, relay } = (await act({ action: 'checked', id: id('b') })).body;
        expect([heard, relay.url]).toEqual(['ended', undefined]);
    });

    it('checks the relay in use while another is being set up, and changes nothing', async () => {
        const secret = await working();
        await setUp('other.example.com');
        expect((await act({ action: 'check', id: id('b'), active: true })).body.url).toBe('https://relay.example.com/');
        await admit(id('b'), secret);
        expect((await act({ action: 'checked', id: id('b') })).body).toMatchObject({
            heard: 'old_relay', relay: { url: 'https://relay.example.com/', draft: { url: 'https://other.example.com/' } },
        });
    });

    it('says so when the name points nowhere', async () => {
        await setUp();
        fixture.resolves = false;
        expect((await act({ action: 'check', id: id('b') })).body.found).toBe(false);
    });

    it('is for super admins, and refuses anything unexpected', async () => {
        expect((await act({ action: 'prepare', address: 'nope', contact: 'owner@example.com' })).status).toBe(400);
        expect((await act({ action: 'prepare', address: 'relay.example.com', contact: 'x\n}' })).status).toBe(400);
        expect((await act({ action: 'prepare', address: 'relay.example.com:8443', contact: 'owner@example.com' })).status).toBe(400);
        expect((await act({ action: 'check', id: 'short' })).status).toBe(400);
        expect((await act({ action: 'check', id: id('a') })).status).toBe(409);
        fixture.admin = false;
        expect((await act({ action: 'off' })).status).toBe(403);
        expect((await call('GET', '/api/admin/agents-relay')).status).toBe(403);
    });

    it('leaves a relay from the server’s settings alone', async () => {
        config.public.agentRelayUrl = 'https://env.example.com';
        expect((await call('GET', '/api/admin/agents-relay')).body).toEqual({ source: 'settings', url: 'https://env.example.com/' });
        expect((await act({ action: 'prepare', address: 'relay.example.com', contact: 'owner@example.com' })).status).toBe(409);
        expect((await act({ action: 'off' })).status).toBe(409);
    });
});

describe('letting devices in', () => {
    it('lets in only registered IDs, with the saved secret', async () => {
        expect((await admit(id('1'), 'x'.repeat(64))).status).toBe(404);
        const secret = await working();
        expect((await admit(id('1'), secret)).status).toBe(403);
        await createRelayIdStore(fixture.directory).register('person', { id: id('1'), kind: 'device' }, 0, Date.now());
        expect(await admit(id('1'), secret)).toEqual({ status: 200, body: true });
        fixture.enabled = false;
        expect((await admit(id('1'), secret)).status).toBe(403);
    });

    it('lets nobody in through a relay being set up or turned off', async () => {
        const first = await working();
        await createRelayIdStore(fixture.directory).register('person', { id: id('1'), kind: 'device' }, 0, Date.now());
        const second = await setUp('other.example.com');
        expect((await admit(id('1'), second)).status).toBe(403);
        expect((await admit(id('1'), first)).status).toBe(200);
        await act({ action: 'cancel' });
        await act({ action: 'off' });
        expect((await admit(id('1'), first)).status).toBe(403);
    });

    it('uses the server’s own secret only for the server’s own relay', async () => {
        const saved = await working();
        config.agentRelayToken = 's'.repeat(32);
        expect((await admit(id('2'), saved)).status).toBe(403);
        expect((await admit(id('2'), 's'.repeat(32))).status).toBe(401);
        config.public.agentRelayUrl = 'https://env.example.com';
        expect((await admit(id('2'), saved)).status).toBe(401);
        expect((await admit(id('2'), 's'.repeat(32))).status).toBe(403);
    });

    it('treats a damaged file as no relay', async () => {
        await writeFile(join(fixture.directory, 'agents-relay.json'), '{"version":1,"active":{"kind":"own","url":"javascript:1"}}');
        expect(await createRelaySettingStore(fixture.directory).read()).toEqual({});
    });
});

describe('the content policy', async () => {
    const { appContentPolicy } = await import('../../../shared/security/content-policy');
    const plugin = (await import('../../plugins/06.content-policy')).default as unknown as (nitro: unknown) => void;
    let hook!: (response: { headers?: Record<string, string> }, context: { event: unknown }) => Promise<void>;
    plugin({ hooks: { hook: (_name: string, run: typeof hook) => { hook = run; } } });
    async function policy(path: string, asked = true, headers?: Record<string, string>) {
        const response = { headers };
        await hook(response, { event: { path, node: { req: { headers: asked ? { 'x-or3-send-content-policy': '1' } : {} } }, context: {} } });
        return (response.headers as Record<string, string> | undefined)?.['content-security-policy'];
    }

    it('names exactly the relay in use, and one being set up on admin pages only', async () => {
        expect(await policy('/')).toBe(appContentPolicy());
        await working();
        await setUp('other.example.com');
        expect(await policy('/')).toContain('https://relay.example.com wss://relay.example.com;');
        expect(await policy('/admin/features')).toContain('wss://other.example.com');
        for (const path of ['/', '/administrator', '/chat?x=/admin']) expect(await policy(path)).not.toContain('other.example.com');
    });

    it('stays out of the way unless the managed web server asks', async () => {
        expect(await policy('/', false)).toBeUndefined();
        expect(await policy('/', true, { 'Content-Security-Policy': 'own' })).toBeUndefined();
    });

    it('can’t be widened by an odd address', () => {
        expect(appContentPolicy(['https://a.example', "https://x; script-src *", 'https://*.example', '*'])).toBe(appContentPolicy(['https://a.example']));
        expect(relayOrigins('development')).toEqual([]);
    });
});
