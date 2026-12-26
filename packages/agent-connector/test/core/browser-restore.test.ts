import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { LoopbackConnectorServer, type AdapterRuntime } from '../../src/index.ts';
import { binding, fixture, owner } from './fixture.ts';

const origin = 'http://127.0.0.1:3000';

test('a linked browser gets fresh tab sessions on a restart with the same port and owner', async t => {
    const f = fixture(t);
    let server = new LoopbackConnectorServer({ store: f.store });
    const launch = await server.start();
    t.after(() => server.close());
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    let cookie = '';
    function post(action: string, body = {}, source = origin) {
        return fetch(server.origin + '/api/local/session/' + action, {
            method: 'POST', headers: { 'content-type': 'application/json', origin: source, cookie, connection: 'close' },
            body: JSON.stringify(body),
        });
    }
    const enroll = await post('exchange', { nonce: launch.launchNonce, publicKey });
    assert.equal(enroll.status, 200);
    cookie = enroll.headers.get('set-cookie')!.split(';')[0]!;
    const original = await enroll.json() as { sessionSecret: string; csrfToken: string };
    const state = (session: typeof original) => fetch(server.origin + '/api/state', {
        headers: { origin, cookie, connection: 'close', 'x-or3-session': session.sessionSecret, 'x-or3-csrf': session.csrfToken },
    });
    async function proof(keyPair = pair, publicKey = keyPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')) {
        const { challenge } = await (await post('challenge', { publicKey })).json() as { challenge: string };
        const signature = sign('sha256', Buffer.from(challenge), {
            key: keyPair.privateKey, dsaEncoding: 'ieee-p1363',
        }).toString('base64');
        return { challenge, signature, publicKey };
    }
    const secondPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const secondKey = secondPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const second = await post('exchange', { nonce: server.issueLaunch().launchNonce, publicKey: secondKey });
    const secondCookie = second.headers.get('set-cookie')!.split(';')[0]!;
    assert.notEqual(cookie.split('=')[0], secondCookie.split('=')[0]);
    const firstCookie = cookie;
    cookie = firstCookie.replace(/_[a-f0-9]{32}=/, '=');
    assert.equal((await state(original)).status, 403);
    assert.equal((await post('resume', await proof())).status, 200);
    cookie = secondCookie;
    assert.equal((await state(original)).status, 403);
    cookie += '; ' + firstCookie;
    assert.equal((await state(await second.json())).status, 200);
    const renewed = await post('resume', await proof(secondPair));
    assert.equal((await state(await renewed.json())).status, 200);
    const signed = await proof();
    assert.equal((await post('resume', { ...await proof(), publicKey: secondKey })).status, 401);
    const another = await (await post('resume', signed)).json() as typeof original;
    assert.notEqual(another.sessionSecret, original.sessionSecret);
    assert.equal((await state(original)).status, 200);
    assert.equal((await state(another)).status, 200);
    assert.equal((await post('resume', signed)).status, 401);
    assert.equal((await post('challenge', {}, server.origin)).status, 403);
    assert.equal((await post('resume', { ...await proof(), signature: 'invalid' })).status, 401);
    const expired = await proof();
    f.advance(31_000);
    assert.equal((await post('resume', expired)).status, 401);
    await server.close();
    server = new LoopbackConnectorServer({ store: f.reopen(), port: launch.port });
    await server.start();
    assert.equal((await state(another)).status, 403);
    const recovered = await (await post('resume', await proof())).json() as typeof original;
    assert.equal((await state(recovered)).status, 200);
    f.advance(31 * 24 * 3600_000);
    assert.equal((await post('challenge', { publicKey })).status, 401);
});

test('restart restores only previously connected agents without repeating interrupted work', async t => {
    const f = fixture(t);
    const turn = f.queue();
    f.store.markDispatched(owner, turn.requestId);
    for (const status of ['paused', 'disconnected', 'needs_auth', 'offline'] as const) {
        f.store.createBinding(binding(status));
        f.store.setBindingStatus(owner, status, status);
    }
    const calls: string[] = [];
    const runtime = {
        reconnectBinding(id: string) { calls.push(id); },
        sendTurn() { calls.push('unexpected send'); },
    } as unknown as AdapterRuntime;
    const server = new LoopbackConnectorServer({ store: f.store, runtime });
    t.after(() => server.close());
    await server.start({ recoverBindings: true });
    assert.deepEqual(calls, ['binding']);
    assert.equal(f.store.getBinding(owner, 'binding').status, 'connected');
    assert.equal(f.store.getTurn(owner, turn.requestId).state, 'uncertain');
});

test('only an automatically remembered busy port falls back to a free port', async t => {
    const first = new LoopbackConnectorServer({ store: fixture(t).store });
    const { port } = await first.start();
    t.after(() => first.close());
    const next = new LoopbackConnectorServer({ store: fixture(t).store, port });
    t.after(() => next.close());
    await assert.rejects(next.start(), { code: 'EADDRINUSE' });
    const launch = await next.start({ fallbackPort: true });
    assert.notEqual(launch.port, port);
    assert.equal(next.origin, 'http://127.0.0.1:' + launch.port);
});
