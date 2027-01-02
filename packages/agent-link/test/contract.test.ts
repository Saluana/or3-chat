import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    BodyAssembler, encodeFrame, encodeWithBody, findDesktopBridge, isApiEvent, isDesktopSettingsChange, isLinkOffer, isRequestPath, isRoute,
    isSocketFromShell, isWorkspaceLook, matchAction, MAX_FRAME_BYTES, parseFrameFromDevice, parseLinkFromDevice, ProtocolError, refusal,
    type Caller, type DeviceAccess, type FrameFromDevice, type MatchedAction,
} from '../src/contract/index.ts';

const json = (value: unknown, kind = 1) => new Uint8Array([kind, ...new TextEncoder().encode(JSON.stringify(value))]);
const get = { type: 'request', id: 1, method: 'GET', path: '/api/state' };

test('a frame with anything unexpected in it is refused', () => {
    assert.deepEqual(parseFrameFromDevice(json(get)), get);
    for (const bytes of [
        json({ ...get, extra: true }), json({ ...get, id: -1 }), json({ ...get, id: 1.5 }), json({ ...get, method: 'PUT' }), json({ ...get, path: 'https://example.com/api/state' }),
        json({ ...get, type: 'response' }), json({ ...get, type: '__proto__' }), json({ ...get, proof: { signature: 'x' } }), json([get]), json(null),
        json(get, 3), new Uint8Array(), new Uint8Array([1]), new Uint8Array([1, 0xff, 0xfe]), new Uint8Array([2, 0, 0]),
    ]) assert.throws(() => parseFrameFromDevice(bytes), ProtocolError);
    for (const path of ['/api/../secret', '//example.com', '/other', '/api/a\\b', '/api/a b', '/api/%2e%2e/x', '/api/state#x', ''])
        assert.equal(isRequestPath(path), false, path);
});

test('a split body only counts when every piece is there, in order and unchanged', async () => {
    const frame: FrameFromDevice = { type: 'request', id: 7, method: 'POST', path: '/api/threads', body: { text: 'a'.repeat(200_000) } };
    const frames = await encodeWithBody(frame);
    assert.ok(frames.length > 3 && frames.every((bytes) => bytes.length <= MAX_FRAME_BYTES));
    const join = async (pieces: Uint8Array[]) => {
        const bodies = new BodyAssembler(1_000_000);
        const head = parseFrameFromDevice(frames[0]!);
        assert.ok(head.type === 'request' && head.split);
        bodies.begin(head.id, head.split);
        for (const piece of pieces) {
            const chunk = parseFrameFromDevice(piece);
            assert.ok(chunk.type === 'chunk');
            const whole = await bodies.add(chunk);
            if (whole) return whole.body;
        }
        return undefined;
    };
    const pieces = frames.slice(1);
    assert.deepEqual(await join(pieces), frame.body);
    assert.equal(await join(pieces.slice(0, -1)), undefined);
    await assert.rejects(join([pieces[1]!, pieces[0]!, ...pieces.slice(2)]), ProtocolError);
    await assert.rejects(join([pieces[0]!, pieces[0]!, ...pieces.slice(1)]), ProtocolError);
    const changed = pieces.map((piece) => piece.slice());
    changed[1]![500]! ^= 1;
    await assert.rejects(join(changed), ProtocolError);
    assert.throws(() => encodeFrame(frame));
});

test('offers, routes, linking messages, events and settings accept their own shape only', () => {
    const route = { provider: 'memory', version: 1, data: 'office' };
    const offer = { offerId: 'A'.repeat(22), route, endsAt: 1 };
    assert.ok(isRoute(route) && isLinkOffer(offer));
    for (const wrong of [{ ...route, extra: 1 }, { ...route, data: 'x'.repeat(2000) }, { ...route, version: '1' }, 'memory', null]) assert.equal(isRoute(wrong), false);
    for (const wrong of [{ ...offer, offerId: 'short' }, { ...offer, hostName: 'Office' }, { ...offer, route: {} }]) assert.equal(isLinkOffer(wrong), false);
    const hello = (deviceName: string) => new TextEncoder().encode(JSON.stringify({
        type: 'link.hello', offerId: offer.offerId, deviceName, sendingKey: { algorithm: 'ed25519', spki: 'A'.repeat(59) },
    }));
    assert.equal(parseLinkFromDevice(hello('Safari on iPad')).type, 'link.hello');
    for (const name of ['', 'a\nb', 'x'.repeat(500), 'abc‮def']) assert.throws(() => parseLinkFromDevice(hello(name)), ProtocolError);
    assert.ok(isApiEvent({ type: 'reset' }) && !isApiEvent({ type: 'reset', what: 'link' }) && !isApiEvent({ type: 'changed', what: 'keys' }));
    assert.ok(isDesktopSettingsChange({ keepAwake: false }));
    assert.ok(isDesktopSettingsChange({ quickChat: true, replyNotifications: 'never', notificationDetails: false }));
    assert.ok(isDesktopSettingsChange({ agentNotifications: true }));
    assert.equal(isDesktopSettingsChange({ agentNotifications: 'yes' }), false);
    assert.equal(isDesktopSettingsChange({ replyNotifications: true }), false);
    assert.equal(isDesktopSettingsChange({ quickChat: 'yes' }), false);
    assert.ok(isDesktopSettingsChange({ quickChatKey: 'option-space' }));
    assert.equal(isDesktopSettingsChange({ quickChatKey: 'unknown' }), false);
    for (const wrong of [{ siteOrigin: 'https://or3.example' }, { appVersion: '9' }, { shell: 'x' }])
        assert.equal(isDesktopSettingsChange(wrong), false);
    assert.ok(isSocketFromShell({ type: 'relay' }) && isSocketFromShell({ type: 'relay', url: 'https://relay.example.com', server: 'https://or3.example' }));
    assert.equal(isSocketFromShell({ type: 'relay', server: 'https://or3.example/path' }), false);
    assert.equal(isSocketFromShell({ type: 'request', id: 1, from: 'device', method: 'GET', path: '/api/state' }), false);
    assert.ok(isWorkspaceLook({ mode: 'dark' }) && isWorkspaceLook({ mode: 'light-high-contrast', theme: 'liquid-glass' }));
    for (const wrong of [null, 'dark', {}, { mode: 'dark url(x)' }, { mode: 'dark', theme: 'x;}' }, { mode: 'dark', theme: '../x' }, { mode: 'dark', css: 'x' }])
        assert.equal(isWorkspaceLook(wrong), false);
    assert.equal(findDesktopBridge({ __OR3_DESKTOP__: { version: 1, request() {} } }), undefined);
});

test('every class of action refuses a device by default', () => {
    const access: DeviceAccess = { agentIds: ['a'], unlocked: true, approvals: true, lockReading: false };
    const device = (change: Partial<DeviceAccess> = {}): Caller => ({ kind: 'device', deviceId: 'd', access: () => ({ ...access, ...change }) });
    const action = (method: string, path: string, body?: unknown) => matchAction(method, path, body)!;
    const send = action('POST', '/api/threads/t/messages');
    const openApp = action('POST', '/api/bindings/a/open-app');
    assert.equal(openApp.params.binding, 'a');
    assert.equal(refusal(device(), openApp, {}), 'signature_required');
    assert.equal(refusal(device({ unlocked: false }), openApp, { signed: true }), 'locked');
    assert.equal(refusal(device(), openApp, { signed: true }), undefined);
    const read = action('GET', '/api/state');
    const stop = action('POST', '/api/threads/t/turns/r/cancel');
    const approve = action('POST', '/api/approvals/a/resolve');
    assert.equal(matchAction('POST', '/api/state'), null);
    assert.equal(matchAction('GET', '/api/threads//messages'), null);
    assert.equal(action('POST', '/api/threads/t/models', { modelId: 'x' }).class, 'send');
    assert.equal(action('POST', '/api/threads/t/models', { modelId: 'x', permissionId: 'full' }).class, 'host');
    for (const [caller, what, proven, expected] of [
        [device(), read, {}, undefined], [device({ unlocked: false }), read, {}, undefined],
        [device({ unlocked: false, lockReading: true }), read, {}, 'locked'], [device({ unlocked: false, lockReading: true }), stop, {}, undefined],
        [device({ unlocked: false, needsSetup: true }), send, { signed: true }, 'setup_required'],
        [device({ unlocked: false, needsSetup: true, lockReading: true }), read, {}, 'setup_required'],
        [device(), send, {}, 'signature_required'], [device({ unlocked: false }), send, { signed: true }, 'locked'], [device(), send, { signed: true }, undefined],
        [device(), approve, { signed: true }, 'passkey_required'], [device(), approve, { approved: true }, 'signature_required'],
        [device({ approvals: false }), approve, { signed: true, approved: true }, 'approvals_off'], [device(), approve, { signed: true, approved: true }, undefined],
        [device(), action('POST', '/api/installs'), { signed: true, approved: true }, 'host_only'],
        [device(), { ...read, class: 'new' } as unknown as MatchedAction, { signed: true, approved: true }, 'host_only'],
        [{ kind: 'device', deviceId: 'd', access: () => undefined }, read, {}, 'removed'],
        [{ kind: 'someone' } as unknown as Caller, read, {}, 'removed'],
        [{ kind: 'local' }, action('GET', '/api/prompts'), {}, 'mac_app_required'],
        [{ kind: 'owner', from: 'window' }, action('GET', '/api/prompts'), {}, 'mac_app_required'],
        [{ kind: 'owner', from: 'shell' }, action('GET', '/api/prompts'), {}, undefined],
    ] as [Caller, MatchedAction, object, string | undefined][]) assert.equal(refusal(caller, what, proven), expected);
});
