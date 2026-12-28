// @vitest-environment node
import { expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { openInboxSqlite, sqliteTest } from './sqlite';
import { issuerAdapter } from '../adapter';
import { createIssuer, isMuse, museCallback, museClient, scope, type IssuerOptions } from '../issuer';

// The second address is what people type. The proxy in front of OR3 speaks plain HTTP to it, and a visitor
// may send forwarding headers of their own.
sqliteTest.each([undefined, 'https://or3.example'])('isolates two grants for one owner and enforces PKCE, resource and expiry at %s', async site => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error();
    const local = 'http://127.0.0.1:' + address.port;
    const origin = site ?? local;
    const redirectUri = 'https://example.invalid/callback';
    const clientId = 'fixture';
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { store, getRawDb, destroySqliteDb } = await openInboxSqlite();
    const secret = randomBytes(32);
    const options = {
        adapter: issuerAdapter(store, secret, origin),
        origin, redirectUri, clientId, muse: true, cookieKey: randomBytes(32).toString('hex'),
        jwks: { keys: [privateKey.export({ format: 'jwk' })] },
    } as IssuerOptions;
    const { serve, consent, verify, issuer, resource } = createIssuer(options);
    const bindings: string[] = [];
    server.on('request', async (req, res) => {
        const url = new URL(req.url!, origin);
        if (url.pathname === '/agents/cloud/consent') {
            const next = await consent(req, res, url.searchParams.get('uid')!, 'owner',
                async id => {
                    bindings.push(id);
                    if (isMuse(id)) {
                        const actor = { owner: 'owner', workspace: 'workspace' };
                        const g = store.invite(actor, 'Muse', 'digest', 1);
                        store.pair(actor, 'digest', id, '123456', 1);
                        store.confirm(g.id, '123456');
                        store.routine(g.id);
                    }
                });
            res.writeHead(303, { location: next }).end();
        } else {
            await serve(req, res, req.url!);
        }
    });
    const cookies = new Map<string, string>();
    async function request(url: string, body?: URLSearchParams) {
        const asked = new URL(url, origin);
        expect(asked.origin).toBe(origin);
        const response = await fetch(new URL(asked.pathname + asked.search, local), {
            redirect: 'manual', method: body ? 'POST' : 'GET', body,
            headers: {
                cookie: [...cookies.values()].join('; '),
                'x-forwarded-host': 'evil.invalid', 'x-forwarded-proto': site ? 'http' : 'https',
            },
        });
        for (const item of response.headers.getSetCookie()) {
            expect(/; secure/i.test(item)).toBe(Boolean(site));
            cookies.set(item.split('=')[0]!, item.split(';')[0]!);
        }
        return response;
    }
    async function authorize(badVerifier = false, target = resource, muse = false) {
        const client = muse ? museClient : clientId;
        const callback = muse ? museCallback : redirectUri;
        const verifier = randomBytes(32).toString('base64url');
        const params = new URLSearchParams({
            client_id: client, redirect_uri: callback, response_type: 'code', ...(muse ? {} : { resource }), scope,
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256', state: 'fixture',
        });
        let url = issuer + '/auth?' + params;
        for (let i = 0; i < 5 && !url.startsWith(callback); i++) {
            const res = await request(url);
            expect(res.status).toBeGreaterThanOrEqual(300);
            expect(res.status).toBeLessThan(400);
            url = res.headers.get('location')!;
        }
        expect(new URL(url).searchParams.get('iss')).toBe(issuer);
        const code = new URL(url).searchParams.get('code');
        expect(Boolean(code)).toBe(true);
        return request(issuer + '/token', new URLSearchParams({
            code: code!, client_id: client, redirect_uri: callback, ...(muse ? {} : { resource: target }),
            grant_type: 'authorization_code', code_verifier: badVerifier ? verifier + 'x' : verifier,
        }));
    }
    type Token = { access_token: string; refresh_token: string };
    try {
        const a = await (await authorize()).json() as Token;
        const b = await (await authorize()).json() as Token;
        expect(bindings.length).toBe(2);
        expect(bindings[0] === bindings[1]).toBe(false);
        expect((await verify(a.access_token))?.binding === bindings[0]).toBe(true);
        expect((await verify(b.access_token))?.binding === bindings[1]).toBe(true);
        expect((await verify(a.access_token))?.binding === bindings[1]).toBe(false);
        const wrongIssuer = createIssuer({ ...options, origin: 'https://other.invalid',
            adapter: issuerAdapter(store, secret, 'https://other.invalid') });
        const wrongClient = createIssuer({ ...options, clientId: 'other' });
        expect(await wrongIssuer.verify(a.access_token)).toBeNull();
        expect(await wrongClient.verify(a.access_token)).toBeNull();
        const meta = await (await authorize(false, resource, true)).json() as Token;
        expect(isMuse((await verify(meta.access_token))?.binding ?? null)).toBe(true);
        expect(isMuse(bindings[0]!)).toBe(false);
        expect(await createIssuer({ ...options, muse: false }).verify(meta.access_token)).toBeNull();
        const stored = getRawDb().prepare('SELECT * FROM mcp_issuer').all();
        expect(JSON.stringify(stored).includes(a.access_token)).toBe(false);
        const renewed = await request(issuer + '/token', new URLSearchParams({
            grant_type: 'refresh_token', client_id: clientId, refresh_token: a.refresh_token, resource,
        }));
        expect(renewed.status).toBe(200);
        const next = await renewed.json() as Token;
        expect((await verify(next.access_token))?.binding === bindings[0]).toBe(true);
        expect((await authorize(true)).status).toBe(400);
        expect((await authorize(false, origin + '/other')).status).toBe(400);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 3600000);
        expect(await verify(a.access_token)).toBeNull();
        const museId = bindings.find(isMuse)!;
        const initial = store.bound(museId)!.expires;
        expect(initial - Date.now()).toBeGreaterThan(29 * 86400000);
        const signal = { kind: 'MuseSignal', id: 'test', uid: 'channel', binding: museId,
            owner: 'owner', expires: initial, payload: 'fixture' };
        store.saveIssuer(signal);
        const refresh = (token: string) => request(issuer + '/token', new URLSearchParams({
            grant_type: 'refresh_token', client_id: museClient, refresh_token: token,
        }));
        vi.setSystemTime(initial - 86400000);
        const rotation = await refresh(meta.refresh_token);
        expect(rotation.status).toBe(200);
        const rotated = await rotation.json() as Token;
        const extended = store.bound(museId)!.expires;
        expect(extended).toBeGreaterThan(initial);
        vi.setSystemTime(initial + 1000);
        expect(store.findIssuer(signal.kind, signal.id)?.payload).toBe('fixture');
        const again = await refresh(rotated.refresh_token);
        expect(again.status).toBe(200);
        vi.setSystemTime(store.bound(museId)!.expires + 1000);
        expect((await refresh((await again.json() as Token).refresh_token)).status).toBe(400);
        expect(store.findIssuer(signal.kind, signal.id)).toBeUndefined();
        expect(() => store.renewMuse(museId, 'owner', Date.now() + 10000, 'stale', 'stale')).toThrow('denied');
    } finally {
        vi.useRealTimers();
        await destroySqliteDb();
        server.close();
        server.closeAllConnections();
    }
});
