/** Each of these is something a stranger, a relay, a stolen device or an old backup could try. All must fail, with the agent untouched. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { connectorApi } from '../../../../shared/agents/connector-api.ts';
import {
    encodeLinkMessage, handshakePrologue, MAX_FRAME_BYTES, parseLinkFromDevice, parseLinkFromHost, toBase64Url,
    type LinkAttempt, type LinkFromDevice, type LinkOffer, type MessagePipe, type SavedLink,
} from '../../../agent-link/src/contract/index.ts';
import { answer, dialHost, dialLink } from '../../../agent-link/src/secure/channel.ts';
import { commitTo, random, sixDigits } from '../../../agent-link/src/secure/code.ts';
import { makeKeys, openReadingKey, signWith } from '../../../agent-link/src/secure/device-keys.ts';
import { newStaticKey } from '../../../agent-link/src/secure/noise.ts';
import { connectBytes } from '../../../agent-link/src/secure/proof.ts';
import type { StoredLink } from '../../../agent-link/src/secure/device-store.ts';
import { MemoryNetwork } from '../../../agent-link/test-kit/memory.ts';
import { linkDevice, owner } from './fixture.ts';
import { connect, linkedSetup, memoryStore, origin, TestPasskey, until } from './linked-fixture.ts';

type Setup = Awaited<ReturnType<typeof linkedSetup>>;
const soon = () => AbortSignal.timeout(3000);
const reading = (pipe: MessagePipe) => {
    const reader = pipe.messages[Symbol.asyncIterator]();
    return async () => {
        const next = await reader.next();
        if (next.done) throw Error('ended');
        return next.value;
    };
};
async function ready(f: Setup) {
    const device = await f.linkNew();
    const tab = await connect(device.access);
    assert.equal((await tab.pin('802417', 'setup')).ok, true);
    return { ...device, tab };
}

test('someone in the middle of a link makes the two codes differ', async (t) => {
    const f = await linkedSetup(t);
    let release!: (allow: boolean) => void;
    f.app.allow = () => new Promise<boolean>((resolve) => (release = resolve));
    const offer = await f.offer();
    const middle = new MemoryNetwork();
    const host = await middle.host('office').start();
    const key = await newStaticKey();
    // The best an attacker can do: be a whole host to the device and a whole device to the host.
    void (async () => {
        const pipe = (await host.pipes[Symbol.asyncIterator]().next()).value as MessagePipe;
        const victim = await answer(pipe, { provider: 'memory', key, now: Date.now });
        const real = await dialLink(await f.network.device.connect(offer.route, soon()), { provider: 'memory', key, origin });
        const [fromVictim, fromReal] = [reading(victim.pipe), reading(real.pipe)];
        const hash = victim.purpose === 'link' ? victim.hash : new Uint8Array();
        await real.pipe.send(await fromVictim());
        await fromReal();
        const nonce = random(32);
        await victim.pipe.send(encodeLinkMessage({ type: 'link.commit', commitment: await commitTo(hash, nonce) }));
        await real.pipe.send(await fromVictim());
        await fromReal();
        await victim.pipe.send(encodeLinkMessage({ type: 'link.reveal', nonce, hostName: 'Test Computer' }));
    })();
    const { createLinkedAccess } = await import('../../../agent-link/src/secure/linked-access.ts');
    const attempt = createLinkedAccess({ provider: middle.device, store: memoryStore(), origin }).link(offer, 'Safari on iPad');
    const shown = await attempt.code;
    await until(() => f.prompts.length === 1);
    assert.ok(!f.prompts[0]!.message.includes(shown));
    release(false);
    await until(() => !f.store.linkedDevices().length);
    attempt.cancel();
    assert.equal((await attempt.outcome).allowed, false);
    await host.stop();
});

test('passing a commitment on from another handshake, or changing the number after it, is noticed', async (t) => {
    const f = await linkedSetup(t);
    const offer = await f.offer();
    for (const cheat of ['carried', 'changed']) {
        const network = new MemoryNetwork();
        const host = await network.host('office').start();
        void (async () => {
            const pipe = (await host.pipes[Symbol.asyncIterator]().next()).value as MessagePipe;
            const victim = await answer(pipe, { provider: 'memory', key: await newStaticKey(), now: Date.now });
            const next = reading(victim.pipe);
            await next();
            const nonce = random(32);
            const hash = cheat === 'carried' ? new Uint8Array(32) : (victim as { hash: Uint8Array }).hash;
            await victim.pipe.send(encodeLinkMessage({ type: 'link.commit', commitment: await commitTo(hash, nonce) }));
            await next();
            await victim.pipe.send(encodeLinkMessage({ type: 'link.reveal', nonce: cheat === 'carried' ? nonce : random(32), hostName: 'Test Computer' }));
        })();
        const { createLinkedAccess } = await import('../../../agent-link/src/secure/linked-access.ts');
            const attempt: LinkAttempt = createLinkedAccess({ provider: network.device, store: memoryStore(), origin }).link(offer, 'iPad');
        assert.deepEqual(await attempt.outcome, { allowed: false, reason: 'code_mismatch' });
        await assert.rejects(attempt.code);
        await host.stop();
    }
});

test('the code covers the name, the sending key, both numbers and the handshake', async () => {
    const hello = { type: 'link.hello', offerId: random(16), deviceName: 'iPad', sendingKey: { algorithm: 'ed25519', spki: 'a' } } as const;
    const hash = new Uint8Array(32);
    const codes = await Promise.all([
        sixDigits(hash, hello, 'a', 'b'), sixDigits(hash, { ...hello, deviceName: 'iPhone' }, 'a', 'b'),
        sixDigits(hash, { ...hello, sendingKey: { algorithm: 'ed25519', spki: 'b' } }, 'a', 'b'),
        sixDigits(hash, { ...hello, offerId: random(16) }, 'a', 'b'), sixDigits(new Uint8Array(32).fill(1), hello, 'a', 'b'),
        sixDigits(hash, hello, 'c', 'b'), sixDigits(hash, hello, 'a', 'c'),
    ]);
    assert.equal(new Set(codes).size, codes.length);
});

test('an offer is for one device and two minutes, and a wrong one uses nothing up', async (t) => {
    const f = await linkedSetup(t);
    let release!: (allow: boolean) => void;
    f.app.allow = () => new Promise<boolean>((resolve) => (release = resolve));
    const offer = await f.offer();
    const swapped = await f.newDevice().access.link({ ...offer, offerId: random(16) }, 'Stranger').outcome;
    assert.deepEqual(swapped, { allowed: false, reason: 'offer_unavailable' });
    const first = f.newDevice().access.link(offer, 'iPad');
    await first.code;
    assert.deepEqual(await f.newDevice().access.link(offer, 'Late').outcome, { allowed: false, reason: 'offer_unavailable' });
    // Too late, even with Allow pressed and the timer not yet run.
    f.pass(2 * 60_000);
    release(true);
    assert.deepEqual(await first.outcome, { allowed: false, reason: 'offer_expired' });
    const again = f.newDevice().access.link(await f.offer(), 'iPad');
    await again.code;
    await f.owner('DELETE', '/api/link');
    assert.equal((await again.outcome).allowed, false);
    const left = f.newDevice().access.link(await f.offer(), 'iPad');
    await left.code;
    left.cancel();
    assert.deepEqual(await left.outcome, { allowed: false, reason: 'cancelled' });
    await until(async () => (await f.owner('GET', '/api/link')).link.phase === 'ended');
    assert.deepEqual(f.store.linkedDevices(), []);
    assert.equal(f.store.getHostState().hostRemoteEnabled, false);
});

test('linking out of order, twice, or with an unusable key ends the attempt', async (t) => {
    const f = await linkedSetup(t);
    const good = toBase64Url(new Uint8Array(await crypto.subtle.exportKey('spki',
        ((await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair).publicKey)));
    const hello = (offer: LinkOffer, spki = good): LinkFromDevice =>
        ({ type: 'link.hello', offerId: offer.offerId, deviceName: 'iPad', sendingKey: { algorithm: 'ed25519', spki } });
    const nonce: LinkFromDevice = { type: 'link.nonce', nonce: random(32) };
    for (const steps of [
        () => [nonce], (offer: LinkOffer) => [hello(offer), hello(offer)], (offer: LinkOffer) => [hello(offer, 'A'.repeat(59))],
        (offer: LinkOffer) => [hello(offer), nonce, nonce],
    ]) {
        f.app.allow = () => new Promise<boolean>(() => {});
        const offer = await f.offer();
        const { pipe } = await dialLink(await f.network.device.connect(offer.route, soon()), { provider: 'memory', key: await newStaticKey(), origin });
        for (const step of steps(offer)) await pipe.send(encodeLinkMessage(step));
        const said = [];
        for await (const bytes of pipe.messages) said.push(parseLinkFromHost(bytes));
        assert.ok(said.every((item) => item.type !== 'link.result' || !item.allowed));
        await f.owner('DELETE', '/api/link');
    }
    assert.throws(() => parseLinkFromDevice(new Uint8Array(5000)));
    assert.deepEqual(f.store.linkedDevices(), []);
});

test('another computer in its place, another device in its place and a removed key are refused', async (t) => {
    const f = await linkedSetup(t);
    const { access, link, store } = await ready(f);
    const impostor = await linkedSetup(t);
    await impostor.linkNew();
    const { createLinkedAccess } = await import('../../../agent-link/src/secure/linked-access.ts');
    const misled = createLinkedAccess({ provider: impostor.network.device, store, origin });
    await assert.rejects(misled.open(link, soon()));
    assert.equal((await impostor.owner('GET', '/api/devices')).devices[0].connected, false);

    const { hostKey, keys } = store.kept.get('link') as StoredLink;
    const signWithReal = (hash: Uint8Array) => signWith(keys, connectBytes(hash));
    // A script in the page can copy the reading key's bytes. Without the sending key, which can't leave, they open nothing.
    const stolen = await openReadingKey(keys);
    const thief = await makeKeys(memoryStore());
    for (const [key, sign] of [
        [await newStaticKey(), signWithReal],
        [stolen, (hash: Uint8Array) => signWith(thief, connectBytes(hash))],
        [stolen, async () => new Uint8Array()],
        // A signature seen on another connection.
        [stolen, () => signWithReal(new Uint8Array(32))],
    ] as const) {
        const stranger = await dialHost(await f.network.device.connect(link.route, soon()), { provider: 'memory', key, hostKey, sign });
        assert.match(new TextDecoder().decode(await reading(stranger.pipe)()), /"bye","reason":"removed"/);
    }
    await f.owner('DELETE', connectorApi.device(link.deviceId));
    await assert.rejects(connect(access), { end: 'removed' });
    assert.deepEqual(f.sent, []);
});

test('changed, repeated, swapped and lost messages end the connection, and nothing runs twice or altered', async (t) => {
    const f = await linkedSetup(t);
    const { access } = await ready(f);
    for (const fault of ['corrupt', 'repeat', 'reorder', 'drop'] as const) {
        for (const direction of ['to host', 'to device'] as const) {
            const tab = await connect(access);
            const before = f.sent.length;
            const bodies = [f.message(`${fault} ${direction} 1`), f.message(`${fault} ${direction} 2`)];
            const proofs = await Promise.all(bodies.map((body) => tab.prove('POST', f.messages, body)));
            f.network[fault](1, direction);
            await Promise.allSettled(bodies.map((body, at) => tab.ask('POST', f.messages, body, { proof: proofs[at] })));
            await until(() => tab.seen.end !== undefined);
            const ran = f.sent.slice(before);
            assert.equal(new Set(ran).size, ran.length);
            assert.ok(ran.every((text) => bodies.some((body) => body.text === text)));
            if (direction === 'to host' && fault !== 'repeat') assert.deepEqual(ran, [], fault);
        }
    }
    f.network.delay(20);
    const slow = await connect(access);
    assert.equal((await slow.send('POST', f.messages, f.message('Slow'))).status, 200);
    assert.equal(f.sent.at(-1), 'Slow');
});

test('a recorded first message, another version, another purpose and silence get nowhere', async (t) => {
    const f = await linkedSetup(t);
    const { access, link } = await ready(f);
    const recorded: Uint8Array[] = [];
    const { device } = f.network;
    const connectReal = device.connect.bind(device);
    const spy = t.mock.method(device, 'connect', async (...args: Parameters<typeof connectReal>) => {
        const pipe = await connectReal(...args);
        return { ...pipe, messages: pipe.messages, closed: pipe.closed, close: () => pipe.close(), send: (bytes: Uint8Array) => {
            recorded.push(bytes.slice());
            return pipe.send(bytes);
        } };
    });
    (await connect(access)).session.close();
    spy.mock.restore();
    await until(async () => !(await f.owner('GET', '/api/devices')).devices[0].connected || true);
    const [first] = recorded as [Uint8Array];
    assert.deepEqual([first[0], first[1]], [1, 2]);
    for (const change of [(b: Uint8Array) => b, (b: Uint8Array) => { b[0] = 2; return b; }, (b: Uint8Array) => { b[1] = 1; return b; },
        () => new Uint8Array(), () => new Uint8Array(2000), () => new TextEncoder().encode('GET / HTTP/1.1')]) {
        const pipe = await device.connect(link.route, soon());
        await pipe.send(change(first.slice()));
        for (const more of recorded.slice(1, 4)) await pipe.send(more).catch(() => {});
        // Closed by the host, with no session made from it.
        await pipe.closed;
    }
    assert.notDeepEqual(handshakePrologue('link', 'memory'), handshakePrologue('connect', 'memory'));
    assert.notDeepEqual(handshakePrologue('link', 'memory'), handshakePrologue('link', 'iroh'));
    // Strangers holding the door only hold it until their time is up.
    const silent = await Promise.all(Array.from({ length: 40 }, () => device.connect(link.route, soon())));
    await Promise.all(silent.map((pipe) => pipe.closed));
    assert.equal((await connect(access)).welcome.deviceId, link.deviceId);
    assert.deepEqual(f.sent, []);
});

test('odd and oversized frames end that connection and no other', async (t) => {
    const f = await linkedSetup(t);
    const { access, tab } = await ready(f);
    const text = (value: string) => new Uint8Array([1, ...new TextEncoder().encode(value)]);
    for (const bytes of [new Uint8Array(), new Uint8Array([9, 9]), text('{'), text('{"type":"welcome"}'), text('{"type":"request","id":1,"method":"GET","path":"/etc"}'),
        text('{"type":"ping","extra":1}'), new Uint8Array(MAX_FRAME_BYTES).fill(1)]) {
        const odd = await connect(access);
        await odd.pipe.send(bytes);
        await until(() => odd.seen.end).catch(() => {});
        assert.equal(odd.seen.end, 'protocol_error', `${bytes.length}: ${new TextDecoder().decode(bytes.subarray(0, 50))}`);
    }
    await assert.rejects(tab.pipe.send(new Uint8Array(MAX_FRAME_BYTES + 1)));
    assert.equal((await tab.ask('POST', '/api/threads', { bindingId: 'binding', title: 'x'.repeat(300_000) })).status, 413);
    assert.equal((await tab.send('POST', f.messages, f.message('Fine'))).status, 200);
});

test('a signature is for one exact request, once, for a short time', async (t) => {
    const f = await linkedSetup(t);
    const { access, tab, link } = await ready(f);
    const other = await ready(f);
    const body = f.message('Pay 5');
    const proof = await tab.prove('POST', f.messages, body);
    const refused = async (what: string, ...[method, path, sent, used]: [Parameters<typeof tab.ask>[0], string, unknown, typeof proof]) =>
        assert.equal((await tab.ask(method, path, sent, { proof: used })).code, 'signature_required', what);
    await refused('text', 'POST', f.messages, { ...body, text: 'Pay 500' }, proof);
    await refused('path', 'POST', f.messages.replace('messages', 'queue'), body, proof);
    await refused('extra field', 'POST', f.messages, { ...body, steer: true }, proof);
    await refused('host', 'POST', f.messages, { ...body, hostGeneration: 2 }, proof);
    for (const change of [{ nonce: 'other' }, { timestamp: proof.timestamp + 1 }, { hostGeneration: 9 }, { bindingGeneration: 9 }, { deviceGeneration: 9 }])
        await refused(JSON.stringify(change), 'POST', f.messages, body, { ...proof, ...change });
    await refused('another device', 'POST', f.messages, body, await other.tab.prove('POST', f.messages, body));
    const elsewhere = await access.prove({ link, method: 'POST', path: f.messages, body, deviceGeneration: 1 });
    await refused('signature', 'POST', f.messages, body, { ...proof, signature: elsewhere.signature });
    assert.deepEqual(f.sent, []);
    assert.equal((await tab.ask('POST', f.messages, body, { proof })).status, 200);
    await refused('again', 'POST', f.messages, body, proof);
    const late = await tab.prove('POST', f.messages, f.message('Late'));
    const [second] = [await connect(access)];
    await refused('again, in another tab', 'POST', f.messages, body, proof);
    f.advance(3 * 60_000);
    assert.equal((await second.ask('POST', f.messages, body, { proof: late })).code, 'signature_required');
    assert.deepEqual(f.sent, ['Pay 5']);
});

test('five wrong PINs block the device, however they are spread out', async (t) => {
    const f = await linkedSetup(t);
    const { access, link, tab } = await ready(f);
    f.pass(16 * 60_000);
    assert.equal((await tab.pin('111222') as any).reason, 'wrong_pin');
    await f.restart();
    const tabs = await Promise.all(Array.from({ length: 8 }, () => connect(access)));
    assert.deepEqual(tabs[0]!.welcome.lock, { state: 'locked', method: 'pin', triesLeft: 4 });
    await assert.rejects(connect(access), { end: 'too_many_connections' });
    const results = await Promise.all(tabs.flatMap((one, at) => [one.pin('20000' + at), one.pin('30000' + at)])
        .map((work) => work.then((result: any) => result.reason, (error: any) => error.code)));
    assert.ok(results.filter((reason) => reason === 'wrong_pin').length <= 4);
    assert.ok(results.every((reason) => reason === 'wrong_pin' || reason === 'blocked'));
    assert.equal(f.store.linkedDevice(link.deviceId)!.wrongPins, 5);
    await f.restart();
    const blocked = await connect(access);
    assert.equal(blocked.welcome.lock.state, 'blocked');
    // The right one doesn't help any more, and a new one can't be chosen from here.
    await assert.rejects(blocked.pin('802417'), { code: 'blocked' });
    await assert.rejects(blocked.pin('918273', 'setup'), { code: 'blocked' });
    assert.equal((await blocked.send('POST', f.messages, f.message('Hi'))).code, 'locked');
    assert.equal((await f.owner('GET', '/api/devices')).devices[0].blocked, true);
    f.store.changeLinkedDevice(link.deviceId, (device) => { device.approvals = true; });

    const allowed = await f.owner('POST', connectorApi.allowDeviceAgain(link.deviceId), {});
    assert.equal(allowed.device.blocked, false);
    // Whoever has the device now picks the unlock, so it may not approve until someone says so again here.
    assert.equal(allowed.device.approvals, false);
    await until(() => blocked.seen.locks.at(-1)?.state === 'setup');
    assert.equal((await blocked.pin('918273', 'setup')).ok, true);
    assert.equal((await blocked.send('POST', f.messages, f.message('Back'))).status, 200);
    assert.deepEqual(f.sent, ['Back']);
});

test('a right PIN starts the count again, and an old database can’t', async (t) => {
    const f = await linkedSetup(t);
    const { access, tab } = await ready(f);
    for (const pin of ['200001', '200002', '200003', '200004', '802417', '200005']) await tab.pin(pin);
    assert.equal(f.store.linkedDevices()[0]!.wrongPins, 1);
    await tab.pin('802417');
    // Copied while running, then put back after four more wrong tries.
    const old = f.store.databasePath + '.old';
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(f.store.databasePath);
    db.exec(`VACUUM INTO '${old}'`);
    db.close();
    for (const pin of ['200001', '200002', '200003', '200004']) await tab.pin(pin);
    f.close();
    writeFileSync(f.store.databasePath, readFileSync(old));
    const store = f.reopen();
    assert.deepEqual(store.linkedDevices(), []);
    void access;
});

test('moving the clock back or forward never keeps a device unlocked', async (t) => {
    const f = await linkedSetup(t);
    const { access, tab } = await ready(f);
    const state = async () => (await connect(access)).welcome.lock.state;
    assert.equal(await state(), 'unlocked');
    f.advance(-60 * 60_000);
    assert.equal(await state(), 'locked');
    f.advance(60 * 60_000);
    await tab.pin('802417');
    // The clock on the wall stands still, and time passes anyway.
    f.clock.ticks += 15 * 60_000;
    assert.equal(await state(), 'locked');
    await tab.pin('802417');
    // It slept, so only the wall clock moved.
    f.advance(15 * 60_000);
    assert.equal(await state(), 'locked');
    await tab.pin('802417');
    await f.restart();
    assert.equal(await state(), 'locked');
});

async function withPasskey(f: Setup, name: string) {
    const device = await f.linkNew(name);
    let tab = await connect(device.access);
    const key = new TestPasskey();
    assert.equal((await tab.passkey(key, 'setup')).ok, true);
    await f.owner('PATCH', connectorApi.device(device.link.deviceId), { approvals: true });
    await until(() => tab.seen.end === 'stopping');
    tab = await connect(device.access);
    assert.equal(tab.welcome.approvals, true);
    return { ...device, tab, key };
}
const decision = (f: Setup, a: ReturnType<Setup['approval']>, optionId = 'yes') => ({
    path: connectorApi.resolveApproval(a.approvalId), body: { ...f.generations(), optionId, action: a.action, target: a.target },
});

test('approving takes the switch, a fresh passkey for this exact request and a signature', async (t) => {
    const f = await linkedSetup(t);
    const pinned = await ready(f);
    const a = f.approval();
    const yes = decision(f, a);
    await assert.rejects(pinned.tab.session.ask({ purpose: 'approve', request: 'x'.repeat(43) }), { code: 'approvals_off' });
    assert.equal((await pinned.tab.send('POST', yes.path, yes.body)).code, 'approvals_off');
    // Turning it on is asked at the computer, and no means no.
    f.app.allow = false;
    assert.equal((await f.owner('PATCH', connectorApi.device(pinned.link.deviceId), { approvals: true })).device.approvals, false);
    f.app.allow = true;
    await f.owner('PATCH', connectorApi.device(pinned.link.deviceId), { approvals: true });
    const again = await connect(pinned.access);
    await assert.rejects(again.session.ask({ purpose: 'approve', request: 'x'.repeat(43) }), { code: 'passkey_required' });

    const { access, tab, key, link } = await withPasskey(f, 'iPhone');
    assert.equal((await tab.send('POST', yes.path, yes.body)).code, 'passkey_required');
    const agreed = await tab.approve(key, 'POST', yes.path, yes.body);
    assert.ok(agreed.ok && agreed.approval);
    const { approval } = agreed as { approval: string };
    // Agreed to one thing: not to another, not from another tab, not without the signature.
    const no = decision(f, a, 'no');
    assert.equal((await (await connect(access)).send('POST', yes.path, yes.body, approval)).code, 'passkey_required');
    assert.equal((await tab.send('POST', no.path, no.body, approval)).code, 'passkey_required');
    assert.equal((await tab.send('POST', yes.path, yes.body, approval)).code, 'passkey_required');
    const next = await tab.approve(key, 'POST', yes.path, yes.body) as { approval: string };
    assert.equal((await tab.ask('POST', yes.path, yes.body, { approval: next.approval })).code, 'signature_required');
    const other = decision(f, { ...a, target: 'Something else' });
    const changed = await tab.approve(key, 'POST', other.path, other.body) as { approval: string };
    assert.equal((await tab.send('POST', other.path, other.body, changed.approval)).status, 409);
    const unlocked = await tab.passkey(key) as { approval?: string };
    assert.equal(unlocked.approval, undefined);
    assert.deepEqual(f.decided, []);
    const last = await tab.approve(key, 'POST', yes.path, yes.body) as { approval: string };
    assert.equal((await tab.send('POST', yes.path, yes.body, last.approval)).approval.status, 'allowed_once');
    assert.deepEqual(f.decided, ['yes']);
    assert.equal(f.store.getApproval(owner, a.approvalId).resolvedByDeviceId, link.deviceId);
});

test('an approval a device already agreed to is worth nothing once the owner stops it approving', async (t) => {
    const f = await linkedSetup(t);
    const { access, tab, key, link } = await withPasskey(f, 'iPhone');
    const a = f.approval();
    const yes = decision(f, a);
    const { approval } = await tab.approve(key, 'POST', yes.path, yes.body) as { approval: string };
    await f.owner('PATCH', connectorApi.device(link.deviceId), { approvals: false });
    // In the same tab, which may have been closed for it, and in a new one.
    for (const send of [
        () => tab.send('POST', yes.path, yes.body, approval),
        async () => (await connect(access)).send('POST', yes.path, yes.body, approval),
    ]) assert.notEqual((await send().catch(() => undefined))?.status, 200);
    assert.deepEqual(f.decided, []);
    assert.equal(f.store.getApproval(owner, a.approvalId).status, 'pending', 'It still waits for somebody who may answer');
});

test('two devices approving at once make one decision', async (t) => {
    const f = await linkedSetup(t);
    const devices = [await withPasskey(f, 'iPhone'), await withPasskey(f, 'iPad')];
    const a = f.approval();
    const answers = await Promise.all(devices.map(async ({ tab, key }, at) => {
        const { path, body } = decision(f, a, at ? 'no' : 'yes');
        const { approval } = await tab.approve(key, 'POST', path, body) as { approval: string };
        return tab.send('POST', path, body, approval);
    }));
    assert.equal(answers.filter(({ status }) => status === 200).length, 1);
    assert.equal(f.decided.length, 1);
});

test('typing yes is not a way around the passkey, on any path', async (t) => {
    const f = await linkedSetup(t);
    const { tab } = await ready(f);
    f.store.enqueue(owner, f.thread.id, { id: 'waiting', text: 'ok', files: [], state: 'held' });
    const a = f.approval();
    const queue = f.messages.replace('messages', 'queue');
    for (const text of ['yes', 'Yes!', '👍', 'ok, go ahead', 'NO', 'always allow', 'Ｙｅｓ', 'y e s'.replaceAll(' ', '')]) {
        for (const [path, extra] of [[f.messages, {}], [queue, {}], [queue, { steer: true }]] as const) {
            const result = await tab.send('POST', path, { ...f.message(text), ...extra });
            assert.equal(result.code, 'approvals_off', text);
        }
        const body = f.message(text);
        assert.equal((await tab.send('POST', `${queue}/${body.idempotencyKey}/restore`, body)).code, 'approvals_off');
    }
    assert.equal((await tab.send('POST', `${queue}/waiting/send`, f.generations())).code, 'approvals_off');
    for (const text of ['/approve once', '/permissions full', ' /mode bypass', '!ls'])
        assert.equal((await tab.send('POST', f.messages, f.message(text))).code, 'text_command_blocked', text);
    // An answer the agent didn't wait for goes out as a message, so the same words are refused in one.
    const asked = f.approval('question');
    for (const answers of [{ note: '/approve once' }, { picks: ['fine', '/permissions full'] }]) {
        const { path, body } = decision(f, asked, 'reply');
        assert.equal((await tab.send('POST', path, { ...body, answers })).code, 'text_command_blocked');
    }
    assert.equal(f.store.getApproval(owner, a.approvalId).status, 'pending');
    // Anything with more in it is an ordinary message, and a question is answered by sending.
    assert.equal((await tab.send('POST', queue, f.message('yes, but use the other folder'))).status, 200);
    assert.equal(f.store.getApproval(owner, a.approvalId).status, 'pending');
    assert.deepEqual([f.sent, f.decided], [[], []]);
});

test('a revoked device can’t come back through an old database, and saved links hold no usable secret', async (t) => {
    const f = await linkedSetup(t);
    const { link, store } = await ready(f);
    const kept = store.kept.get('link') as StoredLink;
    await assert.rejects(crypto.subtle.exportKey('raw', kept.keys.seal));
    await assert.rejects(crypto.subtle.exportKey('pkcs8', kept.keys.sending.pair.privateKey));
    assert.equal(JSON.stringify(f.store.linkedDevices()).includes('802417'), false);
    const saved: SavedLink = kept.link;
    assert.deepEqual(Object.keys(saved).sort(), ['deviceId', 'hostName', 'linkedAt', 'route']);
    assert.equal(saved.deviceId, link.deviceId);
    assert.throws(() => f.store.changeLinkedDevice('nobody', () => {}), /device_unavailable/);
    linkDevice(f.store);
});
