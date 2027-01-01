import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { connectorApi } from '../../../../shared/agents/connector-api.ts';
import { createLinkedAccess } from '../../../agent-link/src/secure/linked-access.ts';
import { allowInTerminal } from '../../src/index.ts';
import { owner, fixture } from './fixture.ts';
import { MemoryNetwork } from '../../../agent-link/test-kit/memory.ts';
import { WorkspaceLinks } from '../../src/remote/workspace-links.ts';
import { channelKey } from '../../src/remote/host-keys.ts';
import { DeviceLock } from '../../src/remote/device-lock.ts';
import { connect, linkedSetup, memoryStore, origin, TestPasskey, until } from './linked-fixture.ts';

for (const custom of [false, true]) test('workspace pairing, unlock and revocation on the ' + (custom ? 'custom' : 'original') + ' address', async t => {
    const site = custom ? 'https://brendon.or3.example' : origin;
    const binding = custom ? 'https://m-123456789abc.or3.example' : origin;
    const f = fixture(t);
    f.advance(Date.now() - f.store.now());
    const network = new MemoryNetwork();
    const host = await network.host().start();
    const key = await channelKey(f.store);
    const active: AbortSignal[] = [];
    const links = new WorkspaceLinks({
        key, store: f.store, lock: new DeviceLock(f.store, () => {}), origin: binding, active: () => true,
        async validate(grant) {
            assert.equal(grant, 'g'.repeat(43));
            return { ...(custom && { origin: site }), session: 's'.repeat(43), expiresAt: Date.now() + 60_000 };
        },
        async serve(pipe, { signal }) {
            active.push(signal);
            await pipe.closed;
        },
    });
    t.after(async () => { links.close(); await host.stop(); });
    void (async () => {
        for await (const pipe of host.pipes) void links.receive(pipe).catch(() => pipe.close());
    })();
    const client = (expectedHostKey: string) => createLinkedAccess({
        provider: { ...network.device, id: 'workspace-iroh' }, origin: site, expectedHostKey,
        workspaceGrant: () => 'g'.repeat(43),
        store: memoryStore(), account: () => 'owner',
    });
    links.offer(host.route);
    const offer = links.pending!;
    const access = client(Buffer.from(key.publicKey).toString('base64url'));
    const attempt = access.link(offer, 'Phone');
    const code = await attempt.code;
    await until(() => links.approval);
    assert.equal(links.approval!.code, code);
    links.decide(links.approval!.id, true);
    const outcome = await attempt.outcome;
    assert.ok(outcome.allowed);
    const tab = await connect(access);
    assert.equal(active.length, 0);
    const passkey = new TestPasskey();
    passkey.origin = site;
    assert.equal((await tab.passkey(passkey, 'setup')).ok, true);
    await until(() => active.length === 1);
    assert.deepEqual(links.sessions, ['s'.repeat(43)]);
    links.expire(links.sessions);
    assert.ok(active[0]!.aborted);
    const next = await connect(access);
    assert.equal(next.welcome.lock.state, 'locked');
    assert.equal((await next.passkey(passkey)).ok, true);
    await until(() => active.length === 2);
    links.revoke(outcome.link.deviceId);
    assert.ok(active[1]!.aborted);
    await next.pipe.closed;
    assert.equal(f.store.linkedDevices().length, 0);
});

test('link, choose a PIN, send, lock, unlock', async (t) => {
    const f = await linkedSetup(t);
    assert.equal(f.store.getHostState().hostRemoteEnabled, false);
    const device = await f.linkNew();
    const [prompt] = f.prompts;
    assert.equal(prompt!.kind, 'allow_device');
    assert.match(prompt!.title, /Safari on iPad/);
    assert.match(device.code, /^\d{3} \d{3}$/);
    assert.ok(prompt!.message.startsWith(device.code));
    assert.equal((await f.owner('GET', '/api/link')).link.phase, 'done');
    assert.equal(f.store.getHostState().hostRemoteEnabled, true);
    // Nothing usable is stored outside the browser's own key objects.
    assert.equal((device.store.kept.get('link') as any).keys.seal.extractable, false);
    assert.equal((device.store.kept.get('link') as any).keys.sending.pair.privateKey.extractable, false);
    assert.equal(device.store.kept.has('linking'), false);

    const tab = await connect(device.access);
    assert.deepEqual([tab.welcome.hostName, tab.welcome.lock], ['Test Computer', { state: 'setup' }]);
    assert.equal((await tab.send('POST', f.messages, f.message('Too early'))).code, 'setup_required');
    assert.deepEqual(await tab.pin('123456', 'setup').then((r: any) => r.reason), 'pin_too_easy');
    assert.equal((await tab.pin('802417', 'setup')).ok, true);
    await until(() => tab.seen.locks.at(-1)?.state === 'unlocked');
    assert.equal((await tab.ask('POST', f.messages, f.message('Unsigned'))).code, 'signature_required');
    const body = f.message('Hello');
    assert.equal((await tab.send('POST', f.messages, body)).status, 200);
    assert.deepEqual(f.sent, ['Hello']);
    assert.equal((await tab.ask('GET', connectorApi.sendOutcome(f.thread.id, body.idempotencyKey))).outcome, 'sent');

    // Fifteen minutes from the last send, whichever tab it came from, and not a moment longer.
    f.pass(14 * 60_000);
    const other = await connect(device.access);
    assert.equal(other.welcome.lock.state, 'unlocked');
    assert.equal((await other.send('POST', f.messages, f.message('Still here'))).status, 200);
    f.pass(14 * 60_000);
    assert.equal((await tab.send('POST', f.messages, f.message('Again'))).status, 200);
    f.pass(15 * 60_000);
    assert.equal((await tab.send('POST', f.messages, f.message('Late'))).code, 'locked');
    await until(() => tab.seen.locks.at(-1)?.state === 'locked' && other.seen.locks.at(-1)?.state === 'locked');
    assert.equal((await tab.ask('GET', f.messages)).status, 200);
    assert.equal((await tab.pin('802417')).ok, true);
    assert.equal((await other.send('POST', f.messages, f.message('Back'))).status, 200);
    assert.deepEqual(f.sent, ['Hello', 'Still here', 'Again', 'Back']);
});

test('a passkey unlocks, and only the real one on the right address with the person there', async (t) => {
    const f = await linkedSetup(t);
    const { access } = await f.linkNew();
    const tab = await connect(access);
    const key = new TestPasskey();
    key.verified = false;
    assert.equal((await tab.passkey(key, 'setup') as any).reason, 'passkey_failed');
    key.verified = true;
    key.origin = 'https://or3.example.attacker.test';
    assert.equal((await tab.passkey(key, 'setup') as any).reason, 'passkey_failed');
    key.origin = 'https://or3.example';
    assert.equal((await tab.passkey(key, 'setup')).ok, true);
    // Setting it up once is all.
    await assert.rejects(tab.session.ask({ purpose: 'setup' }), { code: 'setup_required' });
    f.pass(16 * 60_000);
    for (const change of [{ verified: false }, { origin: 'https://elsewhere.test' }]) {
        const before = { verified: key.verified, origin: key.origin };
        Object.assign(key, change);
        assert.equal((await tab.passkey(key) as any).reason, 'passkey_failed');
        Object.assign(key, before);
    }
    // Synced passkeys always say 0. One that counts has to keep going up.
    assert.equal((await tab.passkey(key)).ok, true);
    assert.equal((await tab.passkey(key)).ok, true);
    key.counter = 5;
    assert.equal((await tab.passkey(key)).ok, true);
    assert.equal((await tab.passkey(key) as any).reason, 'passkey_failed');
    key.counter = 6;
    assert.equal((await tab.passkey(key)).ok, true);
    assert.equal((await tab.pin('802417') as any).reason, 'passkey_required');
});

test('without the Mac app, a person allows it in the terminal by typing the code', async (t) => {
    let told = 0;
    const f = await linkedSetup(t, { macApp: false, onTerminalQuestion: () => void told++ });
    const terminal = async (typed: string, isTTY = true) => {
        const input = Object.assign(new PassThrough(), { isTTY });
        const output = new PassThrough();
        input.write(typed + '\n');
        const allowed = await allowInTerminal(f.store, { input, output });
        output.end();
        return { allowed, text: await text(output) };
    };
    assert.match((await terminal('1')).text, /Nothing is waiting/);
    const first = f.newDevice().access.link(await f.offer(), 'Safari on iPad');
    const firstCode = await first.code;
    await until(() => f.store.terminalQuestion());
    assert.equal((await terminal('000000', false)).allowed, false);
    const wrong = await terminal(firstCode === '000 000' ? '111111' : '000000');
    assert.match(wrong.text, /don’t match/);
    assert.deepEqual(await first.outcome, { allowed: false, reason: 'link_refused' });
    assert.deepEqual(f.store.linkedDevices(), []);

    const second = f.newDevice().access.link(await f.offer(), 'Safari on iPad');
    const code = await second.code;
    await until(() => f.store.terminalQuestion());
    assert.equal((await terminal(code)).allowed, true);
    assert.equal((await second.outcome).allowed, true);
    assert.equal(told, 2);
    assert.equal(f.store.terminalQuestion(), undefined);
});

test('a device sees no paths, accounts, other devices or agents it may not use', async (t) => {
    const f = await linkedSetup(t);
    const { access } = await f.linkNew('First');
    await f.linkNew('Second tablet');
    f.store.createBinding({ ...f.store.getBinding(owner, 'binding'), id: 'hidden', profileId: 'hidden', displayName: 'Hidden Agent' });
    f.store.createThread(owner, { bindingId: 'hidden', title: 'Hidden Thread' });
    const card = f.approval();
    const tab = await connect(access);
    tab.session.subscribe(0);
    await tab.pin('802417', 'setup');
    const created = await tab.send('POST', '/api/threads', { bindingId: 'binding', title: 'Mine' });
    assert.equal(created.status, 200);
    await until(() => tab.seen.events.some((item) => item.type === 'event'));
    const all = JSON.stringify([
        await tab.ask('GET', '/api/state'), await tab.ask('GET', f.messages), await tab.ask('GET', connectorApi.search('hidden')),
        await tab.ask('GET', connectorApi.search('private')), created, tab.seen.events,
    ]);
    assert.ok(all.includes(card.approvalId));
    for (const secret of ['/private/example', 'Hidden', 'hidden', 'No charge', 'Read notes', 'Second tablet', 'PUBLIC KEY', f.store.getHostState().hostId])
        assert.ok(!all.includes(secret), secret);
});

test('sleep, a new address, a narrowed device and a removed one reach it at once', async (t) => {
    const f = await linkedSetup(t);
    const { access, link } = await f.linkNew();
    let tab = await connect(access);
    await tab.pin('802417', 'setup');
    f.remote.power('sleeping');
    f.moved({ provider: 'memory', version: 1, data: 'new-office' });
    f.remote.power('awake');
    await until(() => tab.seen.slept === 1 && tab.seen.woke === 1 && tab.seen.routes.length === 1);
    f.store.createBinding({ ...f.store.getBinding(owner, 'binding'), id: 'other', profileId: 'other' });
    const changed = await f.owner('PATCH', connectorApi.device(link.deviceId), { agentIds: ['other'] });
    assert.deepEqual(changed.device.agentIds, ['other']);
    await until(() => tab.seen.end === 'stopping');
    tab = await connect(access);
    // Unlocked before, unlocked still: the clock runs on the computer, not in the tab.
    assert.equal(tab.welcome.lock.state, 'unlocked');
    assert.equal((await tab.ask('GET', f.messages)).code, 'agent_not_shared');
    assert.equal((await f.owner('GET', '/api/devices')).devices[0].connected, true);
    await f.owner('DELETE', connectorApi.device(link.deviceId));
    await until(() => tab.seen.end === 'removed');
    await assert.rejects(connect(access), { end: 'removed' });
    assert.deepEqual(f.sent, []);
});

test('a device linked through one OR3 server waits while the Mac uses another, and comes back with it', async (t) => {
    const f = await linkedSetup(t);
    const relay = 'https://relay.example.com';
    f.remote.relay(relay, 'https://one.example');
    const { access } = await f.linkNew();
    const tab = await connect(access);
    // Saying the same again ends nothing.
    f.remote.relay(relay, 'https://one.example');
    assert.equal((await tab.ask('GET', f.messages)).status, 200);
    f.remote.relay(relay, 'https://two.example');
    await until(() => tab.seen.end === 'other_server');
    const second = await f.linkNew('Safari on iPhone');
    await assert.rejects(connect(access), { end: 'other_server' });
    const other = await connect(second.access);
    f.remote.relay(relay, 'https://one.example');
    await until(() => other.seen.end === 'other_server');
    assert.equal((await (await connect(access)).ask('GET', f.messages)).status, 200);
});

test('what was linked or allowed for one account is nothing to the next', async (t) => {
    const f = await linkedSetup(t);
    let account: string | undefined = 'ann';
    const store = memoryStore();
    const access = createLinkedAccess({ provider: f.network.device, store, origin, account: () => account });
    // Someone else signs in while the computer still asks.
    f.app.allow = () => {
        account = 'ben';
        return true;
    };
    assert.deepEqual(await access.link(await f.offer(), 'Safari').outcome, { allowed: false, reason: 'cancelled' });
    assert.equal(await store.get('link'), undefined);
    f.app.allow = true;
    assert.equal((await access.link(await f.offer(), 'Safari').outcome).allowed, true);
    const link = (await access.saved())!;
    const tab = await connect(access, link);
    account = undefined;
    await tab.prove('GET', f.messages);
    account = 'ann';
    await assert.rejects(connect(access, link), { code: 'removed' });
    await assert.rejects(tab.prove('GET', f.messages), { code: 'removed' });
});

test('turning access off closes the door and turning it on opens it again, for linked devices only', async (t) => {
    const f = await linkedSetup(t);
    const { access } = await f.linkNew();
    const tab = await connect(access);
    await f.owner('PATCH', '/api/host/toggles', { hostRemoteEnabled: false });
    await until(() => tab.seen.end === 'remote_off');
    await assert.rejects(connect(access));
    await f.restart();
    await assert.rejects(connect(access));
    await f.owner('PATCH', '/api/host/toggles', { hostRemoteEnabled: true });
    await until(() => f.network.device.connect({ provider: 'memory', version: 1, data: 'office' }, AbortSignal.timeout(500)).then((p) => p.close()));
    const again = await connect(access);
    assert.equal(again.welcome.lock.state, 'setup');
    f.store.setPaused(true);
    await until(() => again.seen.end === 'host_paused');
    f.store.setPaused(false);
    await until(() => f.store.linkedDevices().length === 1);
    const last = await connect(access);
    await f.owner('POST', '/api/remote/stop-all', {});
    await until(() => last.seen.end === 'removed');
    await f.owner('PATCH', '/api/host/toggles', { hostRemoteEnabled: true });
    await assert.rejects(connect(access));
    assert.deepEqual((await f.owner('GET', '/api/devices')).devices, []);
});

test('after a lost answer the device asks what became of its message, and sending it again changes nothing', async (t) => {
    const f = await linkedSetup(t);
    const { access } = await f.linkNew();
    const tab = await connect(access);
    await tab.pin('802417', 'setup');
    const body = f.message('Only once');
    const outcome = connectorApi.sendOutcome(f.thread.id, body.idempotencyKey);
    assert.equal((await tab.ask('GET', outcome)).outcome, 'none');
    f.network.drop(1, 'to device');
    void tab.send('POST', f.messages, body).catch(() => {});
    await until(() => f.sent.length === 1);
    f.network.cut();
    const again = await connect(access);
    assert.equal((await again.ask('GET', outcome)).outcome, 'sent');
    assert.equal((await again.send('POST', f.messages, body)).status, 200);
    assert.deepEqual(f.sent, ['Only once']);
});

test('every way into a chat of an agent that isn’t shared is closed', async (t) => {
    const f = await linkedSetup(t);
    const { access } = await f.linkNew();
    f.store.createBinding({ ...f.store.getBinding(owner, 'binding'), id: 'hidden', profileId: 'hidden' });
    const { id } = f.store.createThread(owner, { bindingId: 'hidden', title: 'Hidden Thread' });
    const tab = await connect(access);
    await tab.pin('802417', 'setup');
    tab.session.subscribe(0);
    for (const path of [connectorApi.messages(id), connectorApi.media(id, 'a'.repeat(8)), connectorApi.sendOutcome(id, 'key')])
        assert.equal((await tab.ask('GET', path)).code, 'agent_not_shared', path);
    for (const path of [connectorApi.messages(id), connectorApi.models(id), connectorApi.queue(id), connectorApi.fork(id), connectorApi.freshSession(id), connectorApi.sendQueued(id, 'x')])
        assert.equal((await tab.send('POST', path, f.message('Hi'))).code, 'agent_not_shared', path);
    assert.equal((await tab.send('POST', connectorApi.openApp('hidden'), {})).code, 'agent_not_shared');
    assert.equal((await tab.send('POST', '/api/threads', { bindingId: 'hidden' })).code, 'agent_not_shared');
    // Its chat moves on while the device listens.
    await f.owner('POST', connectorApi.messages(id), f.message('Secret plan'));
    await tab.send('POST', f.messages, f.message('Mine'));
    await until(() => f.sent.length === 2 && tab.seen.events.length);
    await tab.ask('GET', '/api/state');
    assert.ok(!JSON.stringify(tab.seen.events).includes(id));
});

test('approval while Safari sleeps is held for the same device and code', { timeout: 4000 }, async t => {
    const f = await linkedSetup(t);
    let approve!: (answer: boolean) => void;
    f.app.allow = () => new Promise<boolean>(resolve => { approve = resolve; });
    const offer = await f.offer();
    const phone = f.newDevice();
    const attempt = phone.access.link(offer, 'Safari');
    const code = await attempt.code;
    f.network.offline();
    f.pass(150_000);
    await new Promise(resolve => setTimeout(resolve, 350));
    approve(true);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(f.store.linkedDevices(), []);
    f.network.offline(false);
    assert.equal((await attempt.outcome).allowed, true);
    assert.equal(f.prompts.length, 1);
    assert.ok(f.prompts[0]!.message.startsWith(code));
    assert.equal(f.store.linkedDevices().length, 1);
});

test('cancelling on the Mac while the phone is away cannot grant access on return', { timeout: 4000 }, async t => {
    const f = await linkedSetup(t);
    f.app.allow = () => new Promise<boolean>(() => {});
    const attempt = f.newDevice().access.link(await f.offer(), 'Safari');
    await attempt.code;
    f.network.cut();
    await f.owner('DELETE', '/api/link');
    assert.equal((await attempt.outcome).allowed, false);
    assert.deepEqual(f.store.linkedDevices(), []);
});

test('unlock period follows this device across tabs and restarts, but never extends an existing unlock', async (t) => {
    const f = await linkedSetup(t);
    const { access, link } = await f.linkNew();
    const tab = await connect(access);
    const path = connectorApi.device(link.deviceId);
    const set = (unlockMinutes: unknown) => f.owner('PATCH', path, { unlockMinutes });
    assert.equal((await f.owner('GET', '/api/devices')).devices[0].unlockMinutes, 15);
    for (const minutes of [0, -1, 15.5, 25, '60', 1441, null]) assert.equal((await set(minutes)).status, 400);
    await tab.pin('802417', 'setup');
    assert.notEqual((await tab.send('PATCH', path, { unlockMinutes: 60 })).status, 200);
    for (const minutes of [15, 30, 60, 360, 720, 1440]) assert.equal((await set(minutes)).device.unlockMinutes, minutes);
    f.pass(14 * 60_000);
    assert.equal((await tab.send('POST', f.messages, f.message('A send'))).status, 200);
    f.pass(15 * 60_000);
    assert.equal((await tab.send('POST', f.messages, f.message('Expired'))).code, 'locked');
    assert.equal((await tab.pin('802417')).ok, true);
    f.pass(45 * 60_000);
    const other = await connect(access);
    const lock = other.welcome.lock;
    assert.ok(lock.state === 'unlocked' && lock.remainingMs === (1440 - 45) * 60_000);
    await set(60);
    await until(() => other.seen.locks.some(item => item.state === 'unlocked' && item.remainingMs === 15 * 60_000));
    await set(30);
    await until(() => tab.seen.locks.at(-1)?.state === 'locked' && other.seen.locks.at(-1)?.state === 'locked');
    await f.restart();
    assert.equal((await f.owner('GET', '/api/devices')).devices[0].unlockMinutes, 30);
    const back = await connect(access);
    assert.equal(back.welcome.lock.state, 'locked');
    assert.equal((await back.pin('802417')).ok, true);
    f.pass(29 * 60_000);
    assert.equal((await back.send('POST', f.messages, f.message('Still open'))).status, 200);
});

test('replacing a PIN takes the PIN, permission on the computer and one verified passkey on the same connection', async (t) => {
    const f = await linkedSetup(t);
    const { access, link } = await f.linkNew();
    const tab = await connect(access);
    const other = await connect(access);
    const path = connectorApi.device(link.deviceId);
    const ask = async (pin = '802417') => {
        const { challengeId } = await tab.session.ask({ purpose: 'unlock' });
        return tab.session.answer(challengeId, { kind: 'pin', pin, replacePin: true });
    };
    await tab.pin('802417', 'setup');
    await tab.pin('802417');
    await assert.rejects(tab.session.ask({ purpose: 'setup' }), { code: 'setup_required' });
    const count = f.prompts.length;
    assert.equal((await ask('999999')).ok, false);
    assert.equal(f.prompts.length, count);
    f.app.allow = false;
    assert.equal((await ask()).ok, false);
    assert.equal(f.prompts.at(-1)?.kind, 'replace_pin');
    await assert.rejects(tab.session.ask({ purpose: 'setup' }), { code: 'setup_required' });
    f.app.allow = true;
    assert.equal((await ask()).ok, true);
    await assert.rejects(other.session.ask({ purpose: 'setup' }), { code: 'setup_required' });
    assert.equal((await tab.pin('951703', 'setup')).ok, false);
    await assert.rejects(tab.session.ask({ purpose: 'setup' }), { code: 'setup_required' });
    assert.equal((await ask()).ok, true);
    f.pass(61_000);
    await assert.rejects(tab.session.ask({ purpose: 'setup' }), { code: 'challenge_expired' });
    const key = new TestPasskey();
    assert.equal((await ask()).ok, true);
    assert.equal((await tab.passkey(key, 'setup')).ok, true);
    assert.equal((await tab.pin('802417')).ok, false);
    assert.equal((await tab.passkey(key)).ok, true);
    f.app.allow = false;
    const denied = await f.owner('PATCH', path, { approvals: true });
    assert.equal(denied.device.unlockMethod, 'passkey');
    assert.equal(denied.device.approvals, false);
    assert.equal(f.prompts.at(-1)?.kind, 'device_approvals');
    f.app.allow = true;
    assert.equal((await f.owner('PATCH', path, { approvals: true })).device.approvals, true);
});
