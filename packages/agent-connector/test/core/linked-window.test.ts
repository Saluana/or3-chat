/** The Mac app's workspace window: a website on this same Mac that may use the agents, and nothing more. */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { connectorApi } from '../../../../shared/agents/connector-api.ts';
import type { HostPrompt, PipeEnd } from '../../../agent-link/src/contract/index.ts';
import { createThisMacProvider, fromBase64, THIS_MAC_ROUTE, toBase64 } from '../../../agent-link/src/providers/this-mac/device.ts';
import { createLinkedAccess } from '../../../agent-link/src/secure/linked-access.ts';
import { owner } from './fixture.ts';
import { connect, linkedSetup, memoryStore, TestPasskey, until } from './linked-fixture.ts';

const site = 'https://chat.example.com';
let next = 1;
/** The shell's part: it alone says which address the page has. */
async function windowSetup(t: TestContext, options: Parameters<typeof linkedSetup>[1] = {}) {
    const f = await linkedSetup(t, { windowGoneMs: 40, ...options });
    const page = (origin = site, claims = origin, store = memoryStore()) => {
        const mac = {
            version: 1 as const, showAgents() {},
            openPipe(listener: { message(text: string): void; ended(reason: PipeEnd): void }) {
                const id = next++;
                if (!f.remote.window.open(id, origin, {
                    send: (frame) => void setImmediate(() => listener.message(toBase64(frame))),
                    close: () => void setImmediate(() => listener.ended('closed')),
                })) setImmediate(() => listener.ended('refused'));
                return {
                    send: async (text: string) => void setImmediate(() => f.remote.window.receive(id, fromBase64(text))),
                    close: () => void setImmediate(() => f.remote.window.end(id, 'closed')),
                };
            },
        };
        const access = createLinkedAccess({ provider: createThisMacProvider(mac), store, origin: claims, now: () => Date.now() + f.clock.passed });
        const link = () => access.link({ offerId: 'A'.repeat(22), route: THIS_MAC_ROUTE, endsAt: Date.now() + 60_000 }, 'whatever').outcome;
        return { access, link, store };
    };
    const kinds = () => f.prompts.map(({ kind }) => kind);
    const unlock = async (tab: Awaited<ReturnType<typeof connect>>) => {
        const { challengeId, options } = await tab.session.ask({ purpose: 'unlock' });
        assert.equal(options, undefined);
        return tab.session.answer(challengeId, { kind: 'mac' }) as Promise<{ ok: boolean; reason?: string }>;
    };
    const resolve = (card: ReturnType<typeof f.approval>, optionId = 'yes') => ({
        optionId, action: card.action, target: card.target, hostGeneration: card.hostGeneration, bindingGeneration: card.bindingGeneration,
    });
    return { ...f, page, kinds, unlock, resolve, get remote() { return f.remote; } };
}

test('someone who signed in to their server first never has to find another switch', async (t) => {
    const f = await windowSetup(t);
    f.store.setToggles({ userEnabled: false });
    f.app.allow = false;
    assert.equal((await f.page().link()).allowed, false);
    assert.equal(f.store.getHostState().userEnabled, false);
    f.app.allow = true;
    assert.equal((await f.page().link()).allowed, true);
    assert.equal(f.store.getHostState().userEnabled, true);
});

test('the shell only hands a chat to its authenticated, currently authorized window pipe', async (t) => {
    const f = await windowSetup(t);
    const page = f.page();
    const allowed = () => f.remote.chatPipe(site, f.thread.id);
    assert.equal(allowed(), undefined);
    assert.equal((await page.link()).allowed, true);
    assert.equal(allowed(), undefined, 'linking is not a reading session');
    const pipe = next;
    const tab = await connect(page.access);
    assert.equal(allowed(), pipe);
    assert.equal(f.remote.chatPipe('https://other.example.com', f.thread.id), undefined);
    assert.equal(f.remote.chatPipe(site, 'missing'), undefined);
    const [device] = (await f.owner('GET', '/api/devices')).devices;
    await f.owner('PATCH', connectorApi.device(device.deviceId), { lockReading: true });
    assert.equal(allowed(), undefined);
    await until(() => tab.seen.end === 'stopping');
    const replacement = next;
    const locked = await connect(page.access);
    assert.equal(allowed(), undefined);
    assert.equal((await f.unlock(locked)).ok, true);
    assert.equal(allowed(), replacement);
    f.store.createBinding({ ...f.store.getBinding(owner, 'binding'), id: 'other', profileId: 'other', displayName: 'Other' });
    assert.equal((await f.owner('PATCH', connectorApi.device(device.deviceId), { agentIds: ['other'] })).status, 200);
    assert.equal(allowed(), undefined, 'revocation takes effect even before the old pipe closes');
    await connect(page.access);
    assert.equal(allowed(), undefined, 'other agents are private');
});

test('allow once, unlock with macOS, send, approve, and lock when the window goes', async (t) => {
    const f = await windowSetup(t);
    const { access, link } = f.page();
    const outcome = await link();
    assert.equal(outcome.allowed, true);
    const [asked] = f.prompts;
    assert.deepEqual([asked!.kind, asked!.title, asked!.origin], ['allow_site', 'Let chat.example.com use the agents on this Mac?', site]);
    // Nothing was opened to other devices.
    assert.equal(f.store.getHostState().hostRemoteEnabled, false);
    const [device] = (await f.owner('GET', '/api/devices')).devices;
    assert.deepEqual([device.name, device.thisMac, device.approvals], ['OR3 on this Mac · chat.example.com', true, true]);

    const period = await f.owner('PATCH', connectorApi.device(device.deviceId), { unlockMinutes: 720 });
    assert.equal(period.device.unlockMinutes, 720);
    let tab = await connect(access);
    assert.deepEqual(tab.welcome.lock, { state: 'locked', method: 'mac' });
    assert.equal((await tab.ask('GET', f.messages)).status, 200);
    assert.equal((await tab.send('POST', f.messages, f.message('Too early'))).code, 'locked');
    f.app.allow = false;
    assert.equal((await f.unlock(tab)).reason, 'not_confirmed');
    f.app.allow = true;
    assert.equal((await f.unlock(tab)).ok, true);
    await until(() => tab.seen.locks.some(lock => lock.state === 'unlocked' && lock.remainingMs === 720 * 60_000));
    assert.equal((await tab.send('POST', f.messages, f.message('Hello'))).status, 200);

    const card = f.approval();
    const path = connectorApi.resolveApproval(card.approvalId);
    assert.equal((await tab.ask('POST', path, f.resolve(card))).code, 'passkey_required');
    f.app.allow = false;
    assert.equal((await tab.send('POST', path, f.resolve(card))).code, 'not_confirmed');
    assert.deepEqual(f.decided, []);
    f.app.allow = true;
    assert.equal((await tab.send('POST', path, f.resolve(card))).status, 200);
    assert.deepEqual(f.decided, ['yes']);
    const shown = f.prompts.at(-1)!;
    assert.deepEqual([shown.kind, shown.title, shown.confirm], ['approve', 'Private Agent asks for your approval', 'Allow once']);
    assert.equal(shown.message, 'Private Summary\n\nPrivate operation\n\nPrivate Target');

    // A reload comes straight back and stays unlocked. Closing the window doesn't.
    tab.session.close();
    tab = await connect(access);
    assert.equal(tab.welcome.lock.state, 'unlocked');
    await new Promise((done) => setTimeout(done, 80));
    assert.equal((await tab.send('POST', f.messages, f.message('Still here'))).status, 200);
    tab.session.close();
    await new Promise((done) => setTimeout(done, 80));
    tab = await connect(access);
    assert.equal(tab.welcome.lock.state, 'locked');
    assert.deepEqual(f.sent, ['Hello']);
});

test('the page can’t claim another address, answer for macOS, or do what belongs to the app', async (t) => {
    const f = await windowSetup(t);
    // Another address than the one the shell sees.
    assert.equal((await f.page(site, 'https://or3.chat').link()).allowed, false);
    assert.equal(f.prompts.length, 0);
    const { access, link } = f.page();
    await link();
    const tab = await connect(access);
    for (const [method, path, body] of [
        ['GET', '/api/prompts'], ['GET', '/api/devices'], ['GET', '/api/installs'], ['POST', '/api/installs', { agentKey: 'codex' }],
        ['POST', '/api/link'], ['PATCH', '/api/host/toggles', { hostRemoteEnabled: true }],
        ['POST', `/api/prompts/${f.prompts[0]!.id}/answer`, { allow: true }],
    ] as const) {
        const answer = await tab.send(method, path, body);
        assert.ok(['host_only', 'unknown_action'].includes(answer.code), path + ' ' + answer.code);
    }
    // A passkey or PIN is no way in here.
    const { challengeId } = await tab.session.ask({ purpose: 'unlock' });
    assert.equal((await tab.session.answer(challengeId, { kind: 'pin', pin: '802417' }) as any).reason, 'passkey_required');
    await assert.rejects(tab.session.ask({ purpose: 'setup' }), { code: 'setup_required' });
    await assert.rejects(tab.session.ask({ purpose: 'approve', request: 'A'.repeat(43) }), { code: 'passkey_required' });
    // Its words can't stand in for a button.
    f.approval();
    assert.equal((await f.unlock(tab)).ok, true);
    assert.equal((await tab.send('POST', f.messages, f.message('yes'))).code, 'answer_request');
    assert.deepEqual(f.sent, []);
});

test('copied browser data opens nothing on another computer, another server or another way in', async (t) => {
    const f = await windowSetup(t);
    const { link, store } = f.page();
    await link();
    await f.linkNew();
    // The same keys over the network, as on another computer.
    const stolen = createLinkedAccess({ provider: f.network.device, store, origin: site });
    const saved = { ...(await stolen.saved())!, route: { provider: 'memory', version: 1, data: 'office' } as const };
    await assert.rejects(connect(stolen, saved), { end: 'removed' });
    // The same keys in the window of another server.
    await assert.rejects(connect(f.page('https://elsewhere.example', site, store).access), { end: 'removed' });
    assert.equal((await connect(f.page(site, site, store).access)).welcome.lock.state, 'locked');
});

test('a device that isn’t this window can’t use macOS to unlock', async (t) => {
    const f = await windowSetup(t);
    const { access } = await f.linkNew();
    const tab = await connect(access);
    const key = new TestPasskey();
    await tab.passkey(key, 'setup');
    f.pass(16 * 60_000);
    const before = f.prompts.length;
    assert.equal((await (async () => {
        const { challengeId } = await tab.session.ask({ purpose: 'unlock' });
        return tab.session.answer(challengeId, { kind: 'mac' });
    })() as { reason?: string }).reason, 'passkey_failed');
    assert.equal(f.prompts.length, before);
});

test('questions can’t pile up or be repeated for ever', async (t) => {
    const f = await windowSetup(t);
    const { access, link } = f.page();
    await link();
    const tab = await connect(access);
    let answer!: (allow: boolean) => void;
    f.app.allow = (_prompt: HostPrompt) => new Promise<boolean>((resolve) => (answer = resolve));
    const first = f.unlock(tab);
    await until(() => f.kinds().includes('unlock'));
    assert.equal((await f.unlock(tab)).reason, 'not_confirmed');
    answer(false);
    assert.equal((await first).ok, false);
    f.app.allow = false;
    await f.unlock(tab);
    await f.unlock(tab);
    const asked = f.prompts.length;
    f.app.allow = true;
    assert.equal((await f.unlock(tab)).reason, 'not_confirmed');
    assert.equal(f.prompts.length, asked);
    f.pass(60_000);
    assert.equal((await f.unlock(tab)).ok, true);
});

test('a new account replaces the old one, removing it works at once, and new agents just appear', async (t) => {
    const f = await windowSetup(t);
    const first = f.page();
    await first.link();
    const old = await connect(first.access);
    const second = f.page();
    await second.link();
    await until(() => old.seen.end === 'removed');
    const tab = await connect(second.access);
    f.store.createBinding({ ...f.store.getBinding(owner, 'binding'), id: 'later', profileId: 'later', displayName: 'Later Agent' });
    assert.deepEqual((await tab.ask('GET', '/api/state')).bindings.map((b: any) => b.id).sort(), ['binding', 'later']);
    const { devices } = await f.owner('GET', '/api/devices');
    assert.equal(devices.length, 1);
    await f.owner('PATCH', connectorApi.device(devices[0].deviceId), { agentIds: ['binding'] });
    await until(() => tab.seen.end === 'stopping');
    const narrowed = await connect(second.access);
    assert.deepEqual((await narrowed.ask('GET', '/api/state')).bindings.map((b: any) => b.id), ['binding']);
    await f.owner('DELETE', connectorApi.device(devices[0].deviceId));
    await until(() => narrowed.seen.end === 'removed');
});

test('an approval shows every character that matters, or isn’t asked here at all', async (t) => {
    const f = await windowSetup(t);
    const { access, link } = f.page();
    await link();
    const tab = await connect(access);
    const card = f.approval();
    const change = (over: object) => {
        const get = f.store.getApproval.bind(f.store);
        f.store.getApproval = ((...args: Parameters<typeof get>) => ({ ...get(...args), ...over })) as typeof get;
        return () => { f.store.getApproval = get; };
    };
    let back = change({ summary: 'Run', action: 'rm ‮txt.exe\u0007', target: 'a​b' });
    f.app.allow = false;
    await tab.send('POST', connectorApi.resolveApproval(card.approvalId), f.resolve(card));
    assert.equal(f.prompts.at(-1)!.message, 'Run\n\nrm �txt.exe�\n\na�b');
    back();
    const before = f.prompts.length;
    back = change({ target: 'x'.repeat(3_001) });
    assert.equal((await tab.send('POST', connectorApi.resolveApproval(card.approvalId), f.resolve(card))).code, 'host_only');
    assert.equal(f.prompts.length, before);
    back();
    // No is always possible, without a dialog.
    assert.equal((await tab.send('POST', connectorApi.resolveApproval(card.approvalId), f.resolve(card, 'no'))).status, 200);
    assert.deepEqual(f.decided, ['no']);
});

test('an unlock that macOS finishes too late opens nothing', async (t) => {
    const f = await windowSetup(t);
    const { access, link } = f.page();
    await link();
    const tab = await connect(access);
    f.app.allow = () => {
        f.clock.ticks += 61_000;
        return true;
    };
    assert.equal((await f.unlock(tab)).reason, 'challenge_expired');
    assert.equal((await tab.send('POST', f.messages, f.message('Too late'))).code, 'locked');
    assert.deepEqual(f.sent, []);
});

test('without a relay no device can be linked, and one that arrives, moves or goes keeps every link', async (t) => {
    const f = await windowSetup(t, { provider: undefined });
    assert.equal((await f.owner('GET', '/api/link')).available, false);
    assert.equal((await f.owner('POST', '/api/link')).code, 'no_relay');
    assert.equal((await f.page().link()).allowed, true);
    f.remote.relay('http://not-a-relay.example/');
    assert.equal((await f.owner('GET', '/api/link')).available, false);
    f.remote.relay('https://relay.example.com');
    assert.equal((await f.owner('GET', '/api/link')).available, true);
    f.remote.relay(undefined);
    assert.equal((await f.owner('GET', '/api/link')).available, false);
    assert.equal(f.store.linkedDevices().length, 1);
});
