/**
 * The link-offer and relay-admission routes through real h3 requests, with the real origin guard,
 * `can()`, body limit, rate limiter and switch file. Only who is signed in is pretended.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, createRouter, toWebHandler } from 'h3';

const fixture = vi.hoisted(() => ({ ssr: true, relayToken: 'relay-secret-relay-secret-relay-secret' }));
vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({
        agentRelayToken: fixture.relayToken,
        public: { agentRelayUrl: 'https://relay.example.com' },
        security: { proxy: { trustProxy: false }, allowedOrigins: [] },
    }),
}));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => fixture.ssr }));
vi.mock('../../../auth/session', () => ({
    resolveSessionContext: async (event: { node: { req: { headers: Record<string, string> } } }) => {
        const user = event.node.req.headers['x-test-user'];
        return user
            ? { authenticated: true, user: { id: user }, role: 'viewer', workspace: { id: `ws-${user}` } }
            : { authenticated: false };
    },
}));
vi.mock('../../../utils/rate-limit/store', async () => {
    const { memoryRateLimitProvider } = await import('../../../utils/rate-limit/providers/memory');
    return { getRateLimitProvider: () => memoryRateLimitProvider };
});

const { linkOffers } = await import('../../../../shared/agents/server/link-offers');
const { createInstanceAgentsPolicyStore } = await import('../../../../shared/agents/server/instance-policy-store');
const { createRelayIdStore, MAX_RELAY_IDS } = await import('../../../../shared/agents/server/relay-ids');

const router = createRouter()
    .post('/api/agents/link-offers', (await import('../link-offers/index.post')).default)
    .get('/api/agents/link-offers', (await import('../link-offers/index.get')).default)
    .delete('/api/agents/link-offers/:offerId', (await import('../link-offers/[offerId].delete')).default)
    .post('/api/agents/relay/ids', (await import('../relay/ids.post')).default)
    .post('/api/agents/relay/admit', (await import('../relay/admit.post')).default);
const handle = toWebHandler(createApp().use(router));

let directory = '';
let people = 0;
/** A fresh account each time, so rate limits don't carry between tests. */
const person = () => `person-${++people}`;
const hex = (letter: string) => letter.repeat(64);

interface Call { user?: string; body?: unknown; raw?: string; headers?: Record<string, string> }
async function call(method: string, path: string, { user, body, raw, headers }: Call = {}) {
    const text = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const response = await handle(new Request(`http://or3.test${path}`, {
        method,
        body: text,
        headers: {
            host: 'or3.test',
            origin: 'http://or3.test',
            'x-or3-agents-intent': 'link',
            ...(text === undefined ? {} : { 'content-type': 'application/json' }),
            ...(user ? { 'x-test-user': user } : {}),
            ...headers,
        },
    }));
    const answer = await response.text();
    return {
        status: response.status,
        headers: response.headers,
        text: answer,
        body: (response.headers.get('content-type')?.includes('json') && answer ? JSON.parse(answer) : answer) as any,
    };
}

const newOfferId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
const offer = (changes: Record<string, unknown> = {}) => ({
    offerId: newOfferId(),
    route: { provider: 'iroh', version: 1, data: 'made-up-route-data' },
    expiresAt: Date.now() + 110_000,
    ...changes,
});
const post = (user: string, body: unknown = offer()) => call('POST', '/api/agents/link-offers', { user, body });
const list = async (user: string) => (await call('GET', '/api/agents/link-offers', { user })).body.offers as any[];
const agents = (enabled: boolean) => createInstanceAgentsPolicyStore(directory).setEnabled(enabled);

beforeEach(async () => {
    fixture.ssr = true;
    fixture.relayToken = 'relay-secret-relay-secret-relay-secret';
    directory = await mkdtemp(join(tmpdir(), 'or3-agents-link-'));
    process.env.OR3_ADMIN_DATA_DIR = directory;
    linkOffers.clear();
    await agents(true);
});
afterEach(async () => {
    vi.useRealTimers();
    delete process.env.OR3_ADMIN_DATA_DIR;
    await rm(directory, { recursive: true, force: true });
});

describe('link offers', () => {
    it('shows an offer only to the account that made it', async () => {
        const [alice, bob] = [person(), person()];
        const mine = offer();
        const created = await post(alice, mine);
        expect(created.status).toBe(200);
        expect(created.headers.get('cache-control')).toBe('no-store');

        const listed = await call('GET', '/api/agents/link-offers', { user: alice });
        expect(listed.headers.get('cache-control')).toBe('no-store');
        expect(listed.body.offers).toEqual([{ ...mine, expiresAt: mine.expiresAt }]);
        expect(await list(bob)).toEqual([]);

        // Bob can neither remove it nor take its place.
        expect((await call('DELETE', `/api/agents/link-offers/${mine.offerId}`, { user: bob })).status).toBe(204);
        expect((await post(bob, { ...mine, route: { ...mine.route, data: 'other' } })).status).toBe(200);
        expect((await list(alice))[0].route.data).toBe('made-up-route-data');

        expect((await call('DELETE', `/api/agents/link-offers/${mine.offerId}`, { user: alice })).status).toBe(204);
        expect(await list(alice)).toEqual([]);
    });

    it('caps the life at two minutes and forgets the offer then', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const alice = person();
        const created = await post(alice, offer({ expiresAt: Date.now() + 60 * 60_000 }));
        expect(created.body.expiresAt).toBe(Date.now() + 120_000);
        vi.setSystemTime(Date.now() + 119_000);
        expect(await list(alice)).toHaveLength(1);
        vi.setSystemTime(Date.now() + 2_000);
        expect(await list(alice)).toEqual([]);
        expect((await post(alice, offer({ expiresAt: Date.now() - 1 }))).status).toBe(410);
    });

    it('holds at most three open offers and treats a repeat as the same one', async () => {
        const alice = person();
        const from = (data: string) => offer({ route: { provider: 'iroh', version: 1, data } });
        const first = from('one');
        for (const each of [first, from('two'), from('three')]) expect((await post(alice, each)).status).toBe(200);
        expect((await post(alice, from('four'))).status).toBe(429);
        expect((await post(alice, first)).status).toBe(200);
        expect((await post(alice, { ...first, route: { ...first.route, data: 'changed' } })).status).toBe(409);
        expect(await list(alice)).toHaveLength(3);
        await call('DELETE', `/api/agents/link-offers/${first.offerId}`, { user: alice });
        expect((await post(alice, from('four'))).status).toBe(200);
    });

    it('replaces what a computer offered before, however often it tries', async () => {
        const alice = person();
        let last = offer();
        for (let tries = 0; tries < 5; tries++) expect((await post(alice, last = offer())).status).toBe(200);
        expect((await list(alice)).map(item => item.offerId)).toEqual([last.offerId]);
    });

    it('accepts exactly the three fields and keeps nothing else', async () => {
        const alice = person();
        const good = offer();
        const refused = [
            { ...good, name: 'Office Mac' },
            { ...good, route: { ...good.route, key: 'secret' } },
            { ...good, route: { ...good.route, version: 2 } },
            { ...good, route: { ...good.route, provider: 'Bad Provider' } },
            { ...good, route: { ...good.route, data: '' } },
            { ...good, route: { ...good.route, data: 'é'.repeat(600) } },
            { ...good, offerId: '../../x' },
            { ...good, expiresAt: 'soon' },
            { offerId: good.offerId, route: good.route },
            [good],
            null,
        ];
        for (const body of refused) expect((await post(person(), body)).status, JSON.stringify(body)).toBe(400);
        expect((await call('POST', '/api/agents/link-offers', { user: alice, raw: '{"offerId":' })).status).toBe(400);
        expect((await post(alice, { ...good, padding: 'x'.repeat(3000) })).status).toBe(413);

        expect((await post(alice, good)).status).toBe(200);
        const [stored] = await list(alice);
        expect(Object.keys(stored).sort()).toEqual(['expiresAt', 'offerId', 'route']);
        expect(Object.keys(stored.route).sort()).toEqual(['data', 'provider', 'version']);
    });

    it('takes the offer ID the agent-link contract makes, and no other shape', async () => {
        const alice = person();
        const offerId = newOfferId();
        expect((await post(alice, offer({ offerId }))).status).toBe(200);
        expect((await list(alice))[0].offerId).toBe(offerId);
        for (const bad of [offerId + 'A', offerId.slice(1), 'a'.repeat(64), 'not an id at all here!', crypto.randomUUID()]) {
            expect((await post(person(), offer({ offerId: bad }))).status, bad).toBe(400);
        }
    });

    it('never writes an offer to disk or to the logs', async () => {
        const logs = (['log', 'info', 'warn', 'error', 'debug'] as const)
            .map(method => vi.spyOn(console, method));
        const phrase = 'purple-walrus-route';
        await post(person(), offer({ route: { provider: 'iroh', version: 1, data: phrase } }));
        const files = await readdir(directory, { recursive: true, withFileTypes: true });
        for (const file of files.filter(entry => entry.isFile())) {
            expect(await readFile(join(file.parentPath, file.name), 'utf8')).not.toContain(phrase);
        }
        expect(JSON.stringify(logs.flatMap(spy => spy.mock.calls))).not.toContain(phrase);
        logs.forEach(spy => spy.mockRestore());
    });

    it('refuses callers who are signed out, cross-origin or missing the intent header', async () => {
        const alice = person();
        expect((await call('POST', '/api/agents/link-offers', { body: offer() })).status).toBe(401);
        expect((await call('GET', '/api/agents/link-offers')).status).toBe(401);
        expect((await call('DELETE', `/api/agents/link-offers/${newOfferId()}`)).status).toBe(401);
        const attempts: Record<string, string>[] = [
            { origin: 'https://evil.example' },
            { 'x-or3-agents-intent': '' },
        ];
        for (const headers of attempts) {
            expect((await call('POST', '/api/agents/link-offers', { user: alice, body: offer(), headers })).status).toBe(403);
        }
        expect((await call('POST', '/api/agents/link-offers', {
            user: alice, body: offer(), headers: { 'content-type': 'text/plain' },
        })).status).toBe(415);
        fixture.ssr = false;
        expect((await post(alice)).status).toBe(404);
        fixture.ssr = true;
        expect(await list(alice)).toEqual([]);
    });

    it('limits how often one account may post', async () => {
        const alice = person();
        const same = offer();
        for (let index = 0; index < 10; index++) expect((await post(alice, same)).status).toBe(200);
        const limited = await post(alice, same);
        expect(limited.status).toBe(429);
        expect(limited.headers.get('retry-after')).toBeTruthy();
        expect((await post(person())).status).toBe(200);
    });

    it('removes offers when Agents is switched off, and does not bring them back', async () => {
        const [alice, bob] = [person(), person()];
        await post(alice);
        await agents(false);
        expect((await post(bob)).status).toBe(403);
        expect(await list(alice)).toEqual([]);
        await agents(true);
        expect(await list(alice)).toEqual([]);

        // Off and on again with nobody asking in between.
        await post(alice);
        await agents(false);
        await agents(true);
        expect(await list(alice)).toEqual([]);
    });
});

describe('relay admission', () => {
    const register = (user: string, id = hex('a'), kind = 'host') =>
        call('POST', '/api/agents/relay/ids', { user, body: { id, kind } });
    const admit = (id: string | undefined, token = `Bearer ${fixture.relayToken}`) =>
        call('POST', '/api/agents/relay/admit', {
            headers: { authorization: token, ...(id === undefined ? {} : { 'x-iroh-endpoint-id': id }) },
        });

    it('admits a registered ID, and only with the relay secret', async () => {
        expect((await register(person())).status).toBe(200);
        const allowed = await admit(hex('a'));
        expect([allowed.status, allowed.text]).toEqual([200, 'true']);
        expect((await admit(hex('b'))).status).toBe(403);
        expect((await admit('not-an-id')).status).toBe(403);
        expect((await admit(undefined)).status).toBe(403);
        expect((await admit(hex('a'), 'Bearer wrong')).status).toBe(401);
        expect((await admit(hex('a'), '')).status).toBe(401);
        for (const token of ['', 'too-short']) {
            fixture.relayToken = token;
            expect((await admit(hex('a'))).status).toBe(404);
        }
    });

    it('takes registrations only from a signed-in person on this site', async () => {
        const body = { id: hex('a'), kind: 'host' };
        expect((await call('POST', '/api/agents/relay/ids', { body })).status).toBe(401);
        expect((await call('POST', '/api/agents/relay/ids', {
            user: person(), body, headers: { origin: 'https://evil.example' },
        })).status).toBe(403);
        for (const bad of [{ id: 'A'.repeat(64), kind: 'host' }, { id: hex('a'), kind: 'forever' }, { ...body, ttl: 1 }]) {
            expect((await call('POST', '/api/agents/relay/ids', { user: person(), body: bad })).status).toBe(400);
        }
        expect((await admit(hex('a'))).status).toBe(403);
    });

    it('lets a computer stay for 30 days and a device for one, renewed by registering again', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const alice = person();
        await register(alice, hex('a'), 'host');
        await register(alice, hex('b'), 'device');
        vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
        expect((await admit(hex('a'))).status).toBe(200);
        expect((await admit(hex('b'))).status).toBe(403);
        vi.setSystemTime(Date.now() + 28 * 24 * 60 * 60_000);
        await register(alice, hex('a'), 'host');
        vi.setSystemTime(Date.now() + 29 * 24 * 60 * 60_000);
        expect((await admit(hex('a'))).status).toBe(200);
        vi.setSystemTime(Date.now() + 2 * 24 * 60 * 60_000);
        expect((await admit(hex('a'))).status).toBe(403);
    });

    it('refuses everyone while Agents is off, including earlier registrations after it is back', async () => {
        const alice = person();
        await register(alice);
        await agents(false);
        expect((await register(alice)).status).toBe(403);
        expect((await admit(hex('a'))).status).toBe(403);
        await agents(true);
        expect((await admit(hex('a'))).status).toBe(403);
        await register(alice);
        expect((await admit(hex('a'))).status).toBe(200);
    });

    it('keeps only hashes, and one account can push out only its own IDs', async () => {
        const [alice, bob] = [person(), person()];
        await register(bob, hex('b'), 'host');
        for (let index = 0; index <= MAX_RELAY_IDS.host; index++) {
            vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 });
            await register(alice, String(index).repeat(64), 'host');
        }
        expect((await admit('0'.repeat(64))).status).toBe(403);
        expect((await admit('1'.repeat(64))).status).toBe(200);
        expect((await admit(hex('b'))).status).toBe(200);
        const file = await readFile(join(directory, 'agents-relay-ids.json'), 'utf8');
        for (const plain of [hex('b'), '1'.repeat(64), alice, bob]) expect(file).not.toContain(plain);
    });

    it('stops at the overall limit, and survives renewals arriving together', async () => {
        const store = createRelayIdStore(directory, 3);
        const now = Date.now();
        const results = await Promise.all(['a', 'b', 'c', 'd']
            .map(letter => store.register(letter, { id: hex(letter), kind: 'host' }, 0, now)));
        expect(results.map(Boolean)).toEqual([true, true, true, false]);
        expect(await store.admits(hex('c'), 0, now)).toBe(true);
        expect(await store.register('a', { id: hex('a'), kind: 'host' }, 0, now)).toBeTruthy();
    });
});
