import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { hashRequest, type SavedLink, type SendProof } from '../src/contract/index.ts';
import { DeviceSession, NoAnswer, type DeviceHandlers, type SessionEnd } from '../src/session/index.ts';
import { pretendDesktop, pretendInstaller, PretendConnector, type PretendConnectorOptions } from '../test-kit/index.ts';

const until = async (what: () => unknown) => {
    for (let tries = 0; !what(); tries++) {
        if (tries > 400) throw new Error('It never happened: ' + String(what));
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
};
async function connector(t: TestContext, options: PretendConnectorOptions = {}) {
    const made = await new PretendConnector({ pace: 1, ...options }).start();
    t.after(() => made.stop());
    return made;
}
async function linked(t: TestContext, options: PretendConnectorOptions = {}) {
    const host = await connector(t, options);
    const access = host.device();
    const attempt = access.link(await host.startLink(), 'Safari on iPad');
    const code = await attempt.code;
    await until(() => host.prompts().length);
    assert.equal(host.prompts()[0]!.message, code, 'both screens show the same digits');
    host.answerPrompt(true);
    const outcome = await attempt.outcome;
    assert.ok(outcome.allowed);
    return { host, access, link: outcome.link };
}
async function open(t: TestContext, { access, link }: { access: ReturnType<PretendConnector['device']>; link: SavedLink }, handlers: DeviceHandlers = {}) {
    const session = new DeviceSession(await access.open(link, new AbortController().signal), handlers);
    t.after(() => session.close());
    return { session, welcome: await session.welcome };
}
const unlock = async (session: DeviceSession, pin = '493817') => {
    const { challengeId } = await session.ask({ purpose: 'setup' });
    assert.deepEqual(await session.answer(challengeId, { kind: 'pin', pin }).then((result) => result.ok), true);
};
const post = (path: string, body: unknown) => ({ method: 'POST' as const, path, body });
const code = (answer: { body: unknown }) => (answer.body as { code?: string }).code;

test('a device links, unlocks, sends once and hears the reply', async (t) => {
    const { host, access, link } = await linked(t);
    const heard: string[] = [];
    const { session, welcome } = await open(t, { access, link }, {
        event: (item) => item.type === 'event' && heard.push((item.event as { type: string }).type),
    });
    assert.equal(welcome.hostName, 'Office Mac');
    assert.deepEqual(welcome.lock, { state: 'setup' });
    session.subscribe();
    const state = await session.request({ method: 'GET', path: '/api/state' });
    const threadId = (state.body as { threads: { id: string }[] }).threads[0]!.id;
    const send = post(`/api/threads/${threadId}/messages`, { text: 'Hello', idempotencyKey: 'one', hostGeneration: 1, bindingGeneration: 1 });
    const prove = () => access.prove({ link, ...send, deviceGeneration: welcome.deviceGeneration });

    assert.equal(code(await session.request({ ...send, proof: await prove() })), 'setup_required');
    await unlock(session);
    assert.equal(code(await session.request(send)), 'signature_required');
    const proof: SendProof = await prove();
    assert.equal((await session.request({ ...send, proof })).status, 200);
    assert.equal(code(await session.request({ ...send, proof })), 'signature_required', 'a proof works once');
    const changed = post(send.path, { ...send.body as object, text: 'Something else', idempotencyKey: 'two' });
    assert.equal(code(await session.request({ ...changed, proof: await prove() })), 'signature_required', 'a proof covers the text');
    assert.equal((await session.request({ ...send, proof: await prove() })).status, 200);
    assert.deepEqual(host.agents.received, ['one']);
    await until(() => heard.includes('message.complete') && heard.includes('message.delta'));
    assert.equal(code(await session.request(post('/api/bindings', { agentKey: 'openclaw' }))), 'host_only');
});

test('nobody is linked when the Mac says no, the offer ends, or the offer is wrong', async (t) => {
    const host = await connector(t, { times: { offer: 80 } });
    const offer = await host.startLink();
    const wrong = host.device().link({ ...offer, offerId: 'A'.repeat(22) }, 'Phone');
    assert.deepEqual(await wrong.outcome, { allowed: false, reason: 'offer_unavailable' });
    const refused = host.device().link(offer, 'Phone');
    await refused.code;
    await until(() => host.prompts().length);
    host.answerPrompt(false);
    assert.deepEqual(await refused.outcome, { allowed: false, reason: 'link_refused' });
    assert.deepEqual(await host.device().link(offer, 'Phone').outcome, { allowed: false, reason: 'offer_unavailable' }, 'an offer works once');
    const late = host.device().link(await host.startLink(), 'Phone');
    assert.deepEqual(await late.outcome, { allowed: false, reason: 'offer_expired' });
    const given = host.device().link(await host.startLink(), 'Phone');
    await given.code;
    given.cancel();
    assert.deepEqual(await given.outcome, { allowed: false, reason: 'cancelled' });
    await until(() => !host.prompts().length);
    assert.deepEqual(host.devices(), []);
});

test('five wrong PINs block the device until the Mac allows it again', async (t) => {
    const device = await linked(t);
    const { session } = await open(t, device);
    await unlock(session);
    device.host.lockAll();
    for (let left = 4; left >= 0; left--) {
        const { challengeId } = await session.ask({ purpose: 'unlock' });
        const result = await session.answer(challengeId, { kind: 'pin', pin: '000111' });
        assert.deepEqual(result.ok ? 'ok' : result.reason, left ? 'wrong_pin' : 'blocked');
    }
    await assert.rejects(session.ask({ purpose: 'unlock' }), { code: 'blocked' });
    device.host.allowAgain(device.link.deviceId);
    await unlock(session);
});

test('approving needs the permission and a fresh passkey for that exact request', async (t) => {
    const device = await linked(t);
    const { host, access, link } = device;
    const { session, welcome } = await open(t, device);
    const setup = await session.ask({ purpose: 'setup' });
    assert.ok(setup.options);
    await session.answer(setup.challengeId, { kind: 'passkey', response: {} });
    const thread = host.agents.threads[0]!.id;
    const send = post(`/api/threads/${thread}/messages`, { text: 'approve this', idempotencyKey: 'a', hostGeneration: 1, bindingGeneration: 1 });
    await session.request({ ...send, proof: await access.prove({ link, ...send, deviceGeneration: welcome.deviceGeneration }) });
    const pending = async () => ((await session.request({ method: 'GET', path: `/api/threads/${thread}/messages` })).body as {
        approvals: { approvalId: string }[];
    }).approvals[0];
    let approvalId = '';
    for (let tries = 0; !approvalId && tries < 100; tries++) approvalId = (await pending())?.approvalId ?? '';
    const answer = post(`/api/approvals/${approvalId}/resolve`, { optionId: 'yes', hostGeneration: 1, bindingGeneration: 1 });
    const proof = () => access.prove({ link, ...answer, deviceGeneration: welcome.deviceGeneration });
    const request = await hashRequest(answer.method, answer.path, answer.body);
    assert.equal(code(await session.request({ ...answer, proof: await proof() })), 'approvals_off');
    await assert.rejects(session.ask({ purpose: 'approve', request }), { code: 'approvals_off' });
    host.change(link.deviceId, { approvals: true });
    const other = await session.ask({ purpose: 'approve', request: await hashRequest('POST', answer.path, { optionId: 'no' }) });
    const wrong = await session.answer(other.challengeId, { kind: 'passkey', response: {} });
    assert.ok(wrong.ok && wrong.approval);
    assert.notEqual((await session.request({ ...answer, proof: await proof(), approval: wrong.approval })).status, 200);
    const right = await session.ask({ purpose: 'approve', request });
    const agreed = await session.answer(right.challengeId, { kind: 'passkey', response: {} });
    assert.ok(agreed.ok && agreed.approval);
    assert.equal((await session.request({ ...answer, proof: await proof(), approval: agreed.approval })).status, 200);
});

test('sleeping, waking, removing and lost answers are each told apart', async (t) => {
    const device = await linked(t);
    const { host, link } = device;
    const said: (SessionEnd | 'sleeping')[] = [];
    const handlers = { sleeping: () => said.push('sleeping'), ended: (end: SessionEnd) => said.push(end) };
    const first = await open(t, device, handlers);
    await host.sleep();
    await until(() => said.length === 2);
    assert.deepEqual(said, ['sleeping', 'lost']);
    await assert.rejects(first.session.request({ method: 'GET', path: '/api/state' }), NoAnswer);
    await assert.rejects(open(t, device));
    host.wake();

    const second = await open(t, device, handlers);
    host.network.drop(1, 'to host');
    const waiting = second.session.request({ method: 'GET', path: '/api/state' });
    setTimeout(() => host.network.cut(), 20);
    await assert.rejects(waiting, NoAnswer);

    await open(t, device, handlers);
    host.remove(link.deviceId);
    await until(() => said.at(-1) === 'removed');
    await assert.rejects(open(t, device), (error) => error instanceof NoAnswer && error.end === 'removed');
});

test('large bodies cross whole, and a changed frame ends the connection', async (t) => {
    const device = await linked(t);
    const { session, welcome } = await open(t, device);
    await unlock(session);
    const text = 'gärden '.repeat(60_000);
    const send = post(`/api/threads/${device.host.agents.threads[0]!.id}/messages`, { text, idempotencyKey: 'big', hostGeneration: 1, bindingGeneration: 1 });
    const sent = await session.request({ ...send, proof: await device.access.prove({ link: device.link, ...send, deviceGeneration: welcome.deviceGeneration }) });
    assert.equal((sent.body as { turn: { userText: string } }).turn.userText, text);
    device.host.network.corrupt(1, 'to host');
    await assert.rejects(session.request({ method: 'GET', path: '/api/state' }), NoAnswer);
    assert.ok(session.end);
});

test('the desktop bridge installs an agent only after the shell agrees', async (t) => {
    let allow = false;
    const installer = pretendInstaller('openclaw', 'OpenClaw', { stepMs: 1 });
    const host = await connector(t, { installers: [installer], dialog: async () => allow });
    const bridge = pretendDesktop(host);
    const changed: string[] = [];
    let ended = 0;
    t.after(bridge.events(undefined, (item) => item.type === 'changed' && changed.push(item.what), () => ended++));
    const installs = async () => ((await bridge.request({ method: 'GET', path: '/api/installs' })).body as { installs: { phase: string }[] }).installs;
    const start = post('/api/installs', { agentKey: 'openclaw' });
    assert.equal((await bridge.request(start)).status, 200);
    while ((await installs()).length);
    assert.ok(!host.agents.installed.has('openclaw'));
    allow = true;
    await bridge.request(start);
    while ((await installs())[0]?.phase !== 'ready');
    assert.ok(host.agents.installed.has('openclaw'));
    installer.ends = 'failed';
    await bridge.request(start);
    while ((await installs())[0]?.phase !== 'failed');
    assert.ok(changed.includes('installs') && !changed.includes('prompts'), 'the page never hears about dialogs');
    assert.equal(code(await bridge.request({ method: 'GET', path: '/api/prompts' })), 'mac_app_required');
    bridge.crash();
    assert.equal(ended, 1);
    await assert.rejects(bridge.openLink('http://example.com'));
    await assert.rejects(bridge.settings({ siteOrigin: 'https://or3.example' } as never), 'only signing in changes the server');
    assert.equal((await bridge.server({ action: 'signIn', address: 'nowhere.example' })).problem, 'unreachable');
    assert.deepEqual(await bridge.server({ action: 'signIn' }), { origin: 'https://or3.example', name: 'OR3', old: false, inUse: true });
    assert.equal((await bridge.settings({ keepAwake: false })).keepAwake, false);
});
