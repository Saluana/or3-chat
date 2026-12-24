import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { LoopbackConnectorServer, type AdapterRuntime } from '../../src/index.ts';
import { fixture, binding, owner, keys } from './fixture.ts';

async function setup(t: TestContext, runtime?: Partial<AdapterRuntime>, allowExperimentalPairingForTests = false) {
    const f = fixture(t);
    const stub: AdapterRuntime = {
        connect: (input) => ({ ...binding(), ...input }),
        sendTurn: () => ({ dispatched: true, accepted: true }),
        pauseBinding() {},
        resumeBinding() {},
        disconnectBinding() {},
        reconnectBinding() {},
        detectCatalog: () => [],
        cancelApproval() {},
        ...runtime,
    };
    const server = new LoopbackConnectorServer({
        store: f.store,
        runtime: stub,
        allowExperimentalPairingForTests,
    });
    const { origin, launchNonce } = await server.start();
    t.after(async () => server.close());
    async function call(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
        return fetch(origin + path, {
            method,
            headers: { origin, 'content-type': 'application/json', ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(3000),
        });
    }
    function exchange(nonce = launchNonce) {
        return call('/api/local/session/exchange', 'POST', { nonce });
    }
    async function login() {
        const res = await exchange();
        assert.equal(res.status, 200);
        const header = res.headers.get('set-cookie')!;
        assert.match(header, /HttpOnly; SameSite=Strict/);
        const { csrfToken, sessionSecret } = (await res.json()) as { csrfToken: string; sessionSecret: string };
        return { cookie: header.split(';')[0], 'x-or3-csrf': csrfToken, 'x-or3-session': sessionSecret };
    }
    function raw(path: string, host = origin.slice(7)) {
        return new Promise<number>((resolve, reject) => {
            const req = request(origin, { path, headers: { host, origin } }, (res) => {
                res.resume();
                resolve(res.statusCode!);
            });
            req.on('error', reject);
            req.end();
        });
    }
    return { ...f, server, origin, call, login, exchange, raw, launchNonce };
}
test('strict loopback host, origin, framing, caching, traversal and authentication checks', async (t) => {
    const { call, raw, origin, launchNonce } = await setup(t);
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const health = await call('/api/health');
    assert.deepEqual(await health.json(), { ok: true });
    for (const response of [
        health,
        await call('/api/state'),
        await call('/api/state', 'GET', undefined, { origin: 'https://evil.example' }),
    ]) {
        assert.equal(response.headers.get('x-frame-options'), 'DENY');
        assert.match(response.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    assert.equal(await raw('/api/health', 'attacker.example'), 403);
    assert.equal(await raw('/api/health', 'localhost:' + new URL(origin).port), 403);
    for (const path of [
        '/../package.json',
        '/%2e%2e/src/cli.ts',
        '//other.invalid',
        '/..\\src/cli.ts',
        '/src/cli.ts',
        '/package.json',
    ])
        assert.ok((await raw(path)) >= 400);
    assert.equal((await fetch(origin + '/api/state')).status, 403);
    assert.equal(
        (await call('/api/local/session/exchange', 'POST', { nonce: launchNonce }, { origin: 'null' })).status,
        403,
    );
    assert.equal((await call('/api/state')).status, 401);
    assert.equal((await call('/api/events')).status, 401);
    assert.equal((await call('/api/threads/fake/messages', 'POST', { text: 'Hello' })).status, 401);
});
test('single-use session exchange, CSRF protection and session expiry', async (t) => {
    const { call, exchange, login, origin, advance } = await setup(t);
    assert.equal((await exchange('forged')).status, 401);
    const headers = await login();
    assert.equal((await exchange()).status, 401);
    assert.equal((await call('/api/state', 'GET', undefined, headers)).status, 200);
    assert.equal(
        (await call('/api/events', 'GET', undefined, { ...headers, origin: 'https://evil.example' })).status,
        403,
    );
    assert.equal((await fetch(origin + '/api/state', { headers })).status, 403);
    assert.equal((await call('/api/remote/stop-all', 'POST', {}, { cookie: headers.cookie })).status, 403);
    assert.equal(
        (await call('/api/remote/stop-all', 'POST', {}, { ...headers, origin: 'https://evil.example' })).status,
        403,
    );
    assert.equal((await call('/api/remote/stop-all', 'POST', {}, headers)).status, 200);
    advance(8 * 60 * 60 * 1000);
    assert.equal((await call('/api/state', 'GET', undefined, headers)).status, 401);
});
test('metadata changes notify another tab without exposing chat data', async t => {
    const f = await setup(t);
    const headers = await f.login();
    const reader = (await f.call('/api/events', 'GET', undefined, headers)).body!.getReader();
    await reader.read();
    const res = await f.call('/api/threads/' + f.thread.id, 'PATCH', { muted: true }, headers);
    assert.equal(res.status, 200);
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'event: reset\ndata: {}\n\n');
    await reader.cancel();
});

test('history contains only the unfinished portion of a streamed answer', async t => {
    const f = await setup(t);
    const headers = await f.login();
    const turn = f.queue();
    f.store.markDispatched(owner, turn.requestId);
    const base = { threadId: f.thread.id, bindingId: turn.bindingId, requestId: turn.requestId,
        timestamp: f.store.now(), role: 'assistant' as const };
    f.store.appendEvent(owner, { ...base, eventId: 'delta', type: 'message.delta', delta: 'beginning' });
    f.store.flushDeltas();
    const history = async () => (await f.call('/api/threads/' + f.thread.id + '/messages', 'GET', undefined, headers)).json();
    assert.equal((await history()).partials[0].text, 'beginning');
    f.store.appendEvent(owner, { ...base, eventId: 'done', type: 'message.complete', messageId: 'answer', content: 'beginning end' });
    assert.deepEqual((await history()).partials, []);
});

test('loopback API persists before dispatch, deduplicates sends and publishes committed SSE events', async (t) => {
    let dispatches = 0;
    const f = await setup(t, {
        connect: (input) => ({ ...binding(), ...input }),
        sendTurn(ctx) {
            dispatches++;
            const { store, turn } = ctx;
            assert.equal(store.getTurn(owner, turn.requestId).state, 'dispatched');
            assert.equal(store.listMessages(owner, turn.threadId).length, 1);
            store.markAgentAccepted(owner, turn.requestId);
            store.markCompleted(owner, turn.requestId);
            return { dispatched: true, accepted: true, completed: true };
        },
    });
    const headers = await f.login();
    const send = (path: string, body: unknown, method = 'POST') => f.call(path, method, body, headers);
    const res = await send('/api/bindings', { agentKey: 'simulated', ownerId: 'forged', command: 'never' });
    const { binding: b } = (await res.json()) as { binding: ReturnType<typeof binding> };
    assert.equal(b.ownerId, owner);
    assert.ok(!('command' in b));
    const { thread } = (await (await send('/api/threads', { bindingId: b.id })).json()) as {
        thread: { id: string };
    };
    const path = '/api/threads/' + thread.id;
    const stream = await f.call('/api/events', 'GET', undefined, headers);
    const reader = stream.body!.getReader();
    await reader.read();
    const body = {
        text: 'Private SSE message',
        idempotencyKey: 'send-1',
        hostGeneration: 1,
        bindingGeneration: 1,
    };
    assert.equal((await send(path + '/messages', body)).status, 200);
    // A session title may precede the message in its own network chunk.
    const decoder = new TextDecoder();
    let events = '';
    while (!events.includes('message.complete') && !events.includes('turn.state')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        events += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(events, /message\.complete/);
    await reader.cancel();
    assert.equal((await send(path + '/messages', body)).status, 200);
    assert.equal(dispatches, 1);
    assert.equal((await send(path + '/messages', { ...body, text: 'changed' })).status, 409);
    const history = await f.call(path + '/messages', 'GET', undefined, headers);
    assert.equal(((await history.json()) as { turns: { state: string }[] }).turns[0].state, 'completed');
    assert.equal((await send(path, { muted: true, read: true }, 'PATCH')).status, 200);
    assert.equal((await send('/api/bindings/' + b.id + '/pause', {})).status, 200);
    assert.equal((await send(path + '/messages', body)).status, 409);
    assert.equal((await send('/api/bindings/' + b.id + '/resume', {})).status, 200);
    assert.equal((await send('/api/bindings/' + b.id, {}, 'DELETE')).status, 200);
    assert.equal((await f.call(path + '/messages', 'GET', undefined, headers)).status, 200);
});
test('failed adapter dispatch becomes uncertain and an unconfirmed cancellation never claims success', async (t) => {
    let checks = 0;
    const f = await setup(t, {
        connect: () => binding(),
        sendTurn: () => {
            throw Error('private diagnostic');
        },
        cancel: () => false,
        check: () => {
            checks++;
        },
    });
    const headers = await f.login();
    const path = '/api/threads/' + f.thread.id;
    const res = await f.call(
        path + '/messages',
        'POST',
        { text: 'hello', idempotencyKey: 'id', hostGeneration: 1, bindingGeneration: 1 },
        headers,
    );
    const data = await res.text();
    assert.ok(!data.includes('private diagnostic'));
    const { turn } = JSON.parse(data);
    assert.equal(turn.state, 'uncertain');
    for (const action of ['cancel', 'check']) {
        const result = await f.call(path + '/turns/' + turn.requestId + '/' + action, 'POST', {}, headers);
        if (action === 'cancel') {
            assert.equal(result.status, 409);
            assert.equal(f.store.getTurn(owner, turn.requestId).state, 'uncertain');
        } else assert.equal(((await result.json()) as { turn: { state: string } }).turn.state, 'uncertain');
    }
    assert.equal(checks, 1);
});
test('HTTP approvals use the local session identity and reject mutated or replayed choices', async (t) => {
    let decisions = 0;
    const f = await setup(t, {
        connect: () => binding(),

        resolve: () => {
            decisions++;
            return true;
        },
    });
    const headers = await f.login();
    const a = f.approval();
    const path = '/api/approvals/' + a.approvalId + '/resolve';
    assert.equal((await f.call(path, 'POST', { ...a, target: 'changed' }, headers)).status, 409);
    assert.equal((await f.call(path, 'POST', { ...a, deviceId: 'forged' }, headers)).status, 200);
    assert.equal((await f.call(path, 'POST', a, headers)).status, 409);
    assert.equal(f.store.getApproval(owner, a.approvalId).resolvedByDeviceId, f.store.getHostState().hostId);
    assert.equal(decisions, 1);
});
test('authenticated local host controls enrollment and removal', async (t) => {
    const f = await setup(t, {}, true);
    const headers = await f.login();
    const path = '/api/devices/invitations';
    const created = await f.call(path, 'POST', { agentIds: ['binding'] }, headers);
    const { invitation } = (await created.json()) as {
        invitation: { invitationId: string; hostKeyFingerprint: string };
    };
    const claim = keys().claim(invitation);
    const base = path + '/' + invitation.invitationId;
    const response = await f.call(
        base + '/claim',
        'POST',
        { ...claim, signature: claim.signature.toString('base64') },
        headers,
    );
    const pending = (await response.json()) as { invitation: { verificationCode: string } };
    assert.equal(f.store.listDevices().length, 0);
    const approved = await f.call(
        base + '/approve',
        'POST',
        { confirmedCode: pending.invitation.verificationCode },
        headers,
    );
    const { device } = (await approved.json()) as { device: { deviceId: string } };
    assert.equal((await f.call('/api/devices/' + device.deviceId, 'DELETE', {}, headers)).status, 200);
    assert.ok(f.store.listDevices()[0].revokedAt);
});

test('cookie theft does not bootstrap either secret, pairing is disabled and tickets are single-use', async (t) => {
    const f = await setup(t);
    const headers = await f.login();
    const { cookie } = headers;
    for (const path of ['/api/local/session', '/api/state', '/api/events']) {
        for (const stolen of Array<Record<string, string>>(
            { cookie },
            { cookie, 'x-or3-csrf': headers['x-or3-csrf'] },
            { cookie, 'x-or3-session': headers['x-or3-session'] },
        )) {
            const res = await f.call(path, 'GET', undefined, stolen);
            assert.equal(res.status, 403);
            assert.doesNotMatch(await res.text(), /sessionSecret|csrfToken/);
        }
    }
    assert.doesNotMatch(
        await (await f.call('/api/local/session', 'GET', undefined, headers)).text(),
        /sessionSecret|csrfToken/,
    );
    for (const suffix of ['', '/id/claim', '/id/approve']) {
        const res = await f.call('/api/devices/invitations' + suffix, 'POST', {}, headers);
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), {
            code: 'remote_access_disabled',
            message:
                'Remote device pairing is disabled in the Phase 1 local preview until independent remote transport review is complete.',
        });
    }
    const ticket = async () =>
        ((await (await f.call('/api/events/ticket', 'POST', {}, headers)).json()) as { ticket: string }).ticket;
    const cursor = f.store.latestSeq();
    f.queue();
    const path = '/api/events?ticket=' + (await ticket());
    const stream = await f.call(path, 'GET', undefined, { cookie, 'last-event-id': String(cursor + 1) });
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    let replay = '';
    while (!replay.includes('turn.state')) replay += new TextDecoder().decode((await reader.read()).value);
    assert.doesNotMatch(replay, /message.complete/);
    assert.match(replay, new RegExp('id: ' + (cursor + 2)));
    await reader.cancel();
    assert.equal((await f.call(path, 'GET', undefined, { cookie })).status, 403);
    const expired = await ticket();
    f.advance(16000);
    assert.equal((await f.call('/api/events?ticket=' + expired, 'GET', undefined, { cookie })).status, 403);
});
test('new routes keep every loopback check, and open tabs hear about a deleted chat', async (t) => {
    let calls = 0;
    const touched = async () => { calls++; return undefined; };
    const f = await setup(t, { chooseFolder: touched, signIn: touched, removeThread: touched });
    const headers = await f.login();
    const path = '/api/threads/' + f.thread.id;
    const auth = { hostGeneration: 1, bindingGeneration: 1 };
    const { cookie } = headers;
    for (const [route, method, body] of [
        [path + '/folder', 'POST', { choice: 'choose', ...auth }],
        [path, 'DELETE', auth],
        [path, 'PATCH', { title: 'x' }],
        [path + '/queue', 'POST', { idempotencyKey: 'k', text: 'x', ...auth }],
        [path + '/queue/k/send', 'POST', auth],
        [path + '/queue/k', 'DELETE', {}],
        ['/api/sign-in', 'POST', { agentKey: 'codex' }],
    ] as const) {
        const { 'x-or3-csrf': _csrf, ...noCsrf } = headers;
        for (const stolen of [{ cookie }, noCsrf, { ...headers, origin: 'http://evil.test' }, { ...headers, cookie: '' }])
            assert.ok([401, 403].includes((await f.call(route, method, body, stolen)).status), route);
    }
    assert.equal(calls, 0);
    const ticket = async () =>
        ((await (await f.call('/api/events/ticket', 'POST', {}, headers)).json()) as { ticket: string }).ticket;
    const listen = async (id: string) => {
        const reader = (await f.call('/api/events?ticket=' + id, 'GET', undefined, { cookie })).body!.getReader();
        return async () => {
            let text = '';
            while (!text.includes('thread-deleted')) text += new TextDecoder().decode((await reader.read()).value);
            await reader.cancel();
            assert.match(text, new RegExp('event: thread-deleted\\ndata: {"threadId":"' + f.thread.id));
        };
    };
    const away = await ticket();
    const heard = await listen(await ticket());
    assert.equal((await f.call(path, 'DELETE', auth, headers)).status, 200);
    await heard();
    await (await listen(away))();
    assert.equal((await f.call(path + '/messages', 'GET', undefined, headers)).status, 409);
});
test('safe dispatch results, acknowledgment across generations, duplicate prevention and opt-in', async (t) => {
    let count = 0;
    const f = await setup(t, {
        sendTurn: () =>
            ++count === 1
                ? { dispatched: false, code: 'agent_offline', message: 'PRIVATE' }
                : { dispatched: true, accepted: false },
    });
    const headers = await f.login();
    const post = (path: string, body: unknown) => f.call(path, 'POST', body, headers);
    const path = '/api/threads/' + f.thread.id;
    assert.match(f.thread.id, /^or3-agent-[0-9a-f-]+$/);
    const send = (idempotencyKey: string) =>
        post(path + '/messages', { text: 'draft', idempotencyKey, hostGeneration: 1, bindingGeneration: 1 });
    await send('first');
    await send('second');
    const [first, second] = f.store.listTurns(owner, f.thread.id);
    assert.equal(first.state, 'failed');
    assert.equal(first.errorCode, 'agent_offline');
    assert.match(first.errorMessage!, /draft/);
    assert.doesNotMatch(first.errorMessage!, /PRIVATE/);
    assert.equal(second.state, 'uncertain');
    assert.equal((await send('third')).status, 409);
    await post('/api/bindings/binding/pause', {});
    for (const action of ['check', 'acknowledge'])
        assert.equal((await post(path + '/turns/' + second.requestId + '/' + action, {})).status, 200);
    assert.equal(f.store.getTurn(owner, second.requestId).state, 'acknowledged');
    assert.equal(count, 2);
    const connect = () => post('/api/bindings', { agentKey: 'simulated', profileId: 'binding' });
    assert.equal(((await (await connect()).json()) as { code: string }).code, 'duplicate_binding');
    f.store.setToggles({ userEnabled: false });
    for (const res of [await connect(), await send('third')])
        assert.equal(((await res.json()) as { code: string }).code, 'user_opt_in_required');
});
test('refused adapter permission is never recorded as allowed, expiry and offline controls reach runtime', async (t) => {
    const actions: string[] = [];
    const f = await setup(t, {
        resolve: () => false,
        cancelApproval: (id, reason) => {
            actions.push(reason + id);
        },
        pauseBinding: (id) => {
            actions.push('pause' + id);
        },
    });
    const headers = await f.login();
    const first = f.approval();
    const response = await f.call('/api/approvals/' + first.approvalId + '/resolve', 'POST', first, headers);
    assert.equal(response.status, 409);
    assert.equal(f.store.getApproval(owner, first.approvalId).status, 'cancelled');
    const expiring = f.approval();
    f.advance(101);
    const cli = f.open();
    try {
        cli.expireApprovals();
        cli.setBindingStatus(owner, 'binding', 'paused');
        await t.waitFor(
            () => assert.ok(actions.includes('expired' + expiring.approvalId) && actions.includes('pausebinding')),
            { timeout: 2500 },
        );
    } finally {
        cli.close();
    }
});

test('polling stops a child paused before it has any threads', async (t) => {
    const stopped: string[] = [];
    const f = await setup(t, {
        pauseBinding: (id) => {
            stopped.push(id);
        },
    });
    f.store.createBinding(binding('idle'));
    const cli = f.open();
    try {
        cli.setBindingStatus(owner, 'idle', 'paused');
    } finally {
        cli.close();
    }
    await t.waitFor(() => assert.deepEqual(stopped, ['idle']), { timeout: 2500 });
});
