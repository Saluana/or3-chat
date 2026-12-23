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
    const original = await enroll.json();
    const state = (session: typeof original) => fetch(server.origin + '/api/state', {
        headers: { origin, cookie, connection: 'close', 'x-or3-session': session.sessionSecret, 'x-or3-csrf': session.csrfToken },
    });
    async function proof() {
        const { challenge } = await (await post('challenge')).json();
        const signature = sign('sha256', Buffer.from(challenge), {
            key: pair.privateKey, dsaEncoding: 'ieee-p1363',
        }).toString('base64');
        return { challenge, signature };
    }
    const signed = await proof();
    const another = await (await post('resume', signed)).json();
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
    const recovered = await (await post('resume', await proof())).json();
    assert.equal((await state(recovered)).status, 200);
    f.advance(31 * 24 * 3600_000);
    assert.equal((await post('challenge')).status, 401);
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
