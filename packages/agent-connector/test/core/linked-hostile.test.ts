/** An OR3 server, and an OR3 page, in the wrong hands. The promise they are held to is in the plan and in SECURITY-DESIGN.md. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { connectorApi } from '../../../../shared/agents/connector-api.ts';
import { actions, type HostPrompt, type LinkOffer, type RequestMethod } from '../../../agent-link/src/contract/index.ts';
import { createLinkedSupport } from '../../../agent-link/src/secure/support.ts';
import { owner } from './fixture.ts';
import { connect, linkedSetup, memoryStore, origin, until } from './linked-fixture.ts';

type Setup = Awaited<ReturnType<typeof linkedSetup>>;
const asServed = ({ offerId, route, endsAt }: LinkOffer) => ({ offerId, route, expiresAt: endsAt });

test('an OR3 server that swaps, replays, invents, hides or misdelivers offers links nobody', async (t) => {
    const home = await linkedSetup(t);
    // Someone else's computer, reachable over the same network.
    const other = await linkedSetup(t, { provider: () => home.network.host('elsewhere') });
    /** The person allows only the numbers they see on their own device. */
    let mine = '';
    const careful = async (prompt: HostPrompt) => {
        await until(() => mine, 200).catch(() => {});
        return mine !== '' && prompt.message.startsWith(mine);
    };
    home.app.allow = other.app.allow = careful;
    let served: unknown;
    const browser = () => {
        const store = memoryStore();
        return { store, ...createLinkedSupport({ provider: home.network.device, store, origin, readOffers: async () => served }) };
    };
    const linkWith = async (device: ReturnType<typeof browser>, isMine = true) => {
        const [offer] = await device.offers();
        if (!offer) return 'nothing offered';
        const attempt = device.access.link(offer, 'Safari on iPad');
        const code = await attempt.code.catch(() => '');
        if (isMine) mine = code;
        const outcome = await attempt.outcome;
        mine = '';
        return outcome.allowed ? 'linked' : outcome.reason;
    };
    const nobody = (what: string) => {
        assert.deepEqual([home.store.linkedDevices(), other.store.linkedDevices()], [[], []], what);
        assert.deepEqual([home.sent, other.sent], [[], []], what);
    };

    const [here, there] = [await home.offer(), await other.offer()];
    served = { offers: [asServed({ ...here, route: there.route })] };
    assert.equal(await linkWith(browser()), 'offer_unavailable', 'the other computer’s address');
    served = { offers: [asServed({ ...there, route: here.route })] };
    assert.equal(await linkWith(browser()), 'offer_unavailable', 'the other computer’s offer');
    assert.deepEqual([home.prompts, other.prompts], [[], []]);
    nobody('swapped');

    // Invented. Odd ones never reach a provider, and well-formed ones open nothing.
    const later = Date.now() + 60_000;
    const good = asServed(here);
    for (const offers of [undefined, null, 'offers', { 0: good }, [null, 1, 'x', []], [{ ...good, offerId: '../..' }], [{ ...good, route: null }],
        [{ ...good, route: { ...here.route, provider: 'javascript' } }], [{ ...good, route: { ...here.route, data: 'x'.repeat(2000) } }],
        [{ ...good, route: { ...here.route, extra: 1 } }], [{ ...good, expiresAt: 'soon' }]]) {
        served = { offers };
        assert.deepEqual(await browser().offers(), [], JSON.stringify(offers));
    }
    served = { offers: [{ offerId: 'A'.repeat(22), route: here.route, expiresAt: later }] };
    assert.equal(await linkWith(browser()), 'offer_unavailable');
    served = { offers: [{ ...good, route: { provider: 'memory', version: 1, data: 'nobody' } }] };
    assert.equal(await linkWith(browser()), 'offer_unavailable');
    served = { offers: [] };
    assert.equal(await linkWith(browser()), 'nothing offered');
    nobody('invented or hidden');

    // Handed to another account's browser first. The person sees numbers that aren't theirs.
    served = { offers: [good] };
    assert.equal(await linkWith(browser(), false), 'link_refused');
    assert.equal(home.prompts.length, 1);
    assert.equal(await linkWith(browser()), 'offer_unavailable');
    nobody('misdelivered');

    // None of that stops the next honest one, which then can't be used again.
    const device = browser();
    served = { offers: [asServed(await home.offer())] };
    assert.equal(await linkWith(device), 'linked');
    assert.equal(await linkWith(browser()), 'offer_unavailable', 'replayed');
    const used = served;
    const next = await home.offer();
    assert.equal(await linkWith(browser()), 'offer_unavailable', 'replayed while a new one is open');
    served = { offers: [asServed(next)] };
    assert.equal(await linkWith(browser()), 'linked');

    // The server's database from before the device was removed.
    const link = (await device.access.saved())!;
    await home.owner('DELETE', connectorApi.device(link.deviceId));
    served = used;
    assert.equal(await linkWith(device), 'offer_unavailable');
    await assert.rejects(connect(device.access), { end: 'removed' });
    assert.equal(home.store.linkedDevices().length, 1);
    assert.deepEqual(other.store.linkedDevices(), []);
    assert.deepEqual([home.sent, other.sent], [[], []]);
});

/** A linked, unlocked device whose page does whatever the attacker likes, signatures included. */
async function hacked(f: Setup) {
    f.store.createBinding({ ...f.store.getBinding(owner, 'binding'), id: 'hidden', profileId: 'hidden', displayName: 'Hidden Agent' });
    const { access, link } = await f.linkNew();
    const bystander = await f.linkNew('Bystander');
    let tab = await connect(access);
    assert.equal((await tab.pin('802417', 'setup')).ok, true);
    await f.owner('PATCH', connectorApi.device(link.deviceId), { agentIds: ['binding'] });
    await until(() => tab.seen.end);
    tab = await connect(access);
    assert.equal(tab.welcome.lock.state, 'unlocked');
    /** The code of the answer, `ended` when the connection didn't survive asking, or the status when it worked. */
    const attempt = async (method: string, path: string, body?: unknown) => {
        try {
            const { status, code } = await tab.send(method as RequestMethod, path, body);
            return (code ?? status) as string | number;
        } catch {
            tab = await connect(access);
            return 'ended';
        }
    };
    return { access, link, bystander, attempt, get tab() { return tab; } };
}

test('a hacked page can’t reach anything that belongs to the computer, by any spelling', async (t) => {
    const f = await linkedSetup(t);
    const page = await hacked(f);
    const { id: hidden } = f.store.createThread(owner, { bindingId: 'hidden', title: 'Hidden Thread' });
    const asked = f.approval();
    const prompts = f.prompts.length;
    const picture = () => {
        const { hostGeneration, paused, userEnabled, hostRemoteEnabled, instanceEnabled } = f.store.getHostState();
        const devices = f.store.linkedDevices().map(({ lastUsedAt: _lastUsedAt, ...device }) => device);
        return JSON.stringify([
            hostGeneration, paused, userEnabled, hostRemoteEnabled, instanceEnabled, devices, f.store.listBindings(owner),
            f.store.getThread(owner, f.thread.id), f.store.getThread(owner, hidden), f.api.link!.status(),
        ]);
    };
    const before = picture();
    const ids: Record<string, string> = {
        ':thread': f.thread.id, ':binding': 'binding', ':device': page.link.deviceId, ':agent': 'codex', ':prompt': 'x', ':approval': asked.approvalId,
    };
    const everything = {
        ...f.generations(), agentIds: ['binding', 'hidden'], approvals: true, lockReading: false, allow: true, agentKey: 'codex', profileId: 'default',
        hostRemoteEnabled: false, choice: 'choose', permissionId: 'full', caller: { kind: 'owner', from: 'shell' }, title: 'Mine',
    };
    const refused = ['host_only', 'unknown_action', 'invalid_request', 'ended'];
    let tried = 0;
    for (const [name, action] of Object.entries(actions)) {
        if (action.class !== 'host') continue;
        const body = action.method === 'GET' ? undefined : everything;
        const path = action.path.replace(/:\w+/g, (part) => ids[part]!);
        assert.equal(await page.attempt(action.method, path, body), 'host_only', name);
        for (const spelling of [`${path}/`, `/${path}`, `${path}?from=shell`, path.toUpperCase(), path.replace('/api/', '/api/./'),
            path.replace('/api/', '/api/%2e/'), path.replace('/api/', `/api/threads/${f.thread.id}/../../`), `${path}#x`, `http://localhost${path}`]) {
            const result = await page.attempt(action.method, spelling, body);
            assert.ok(refused.includes(String(result)), `${name} ${spelling}: ${result}`);
            tried++;
        }
        assert.equal(picture(), before, name);
    }
    assert.ok(tried > 150);
    // Another device's record, and the ways in that exist only for a browser on this computer.
    for (const [method, path] of [
        ['PATCH', connectorApi.device(page.bystander.link.deviceId)], ['DELETE', connectorApi.device(page.bystander.link.deviceId)],
        ['POST', connectorApi.exchange()], ['POST', connectorApi.challenge()], ['POST', connectorApi.resumeSession()],
        ['POST', connectorApi.eventTicket()], ['GET', connectorApi.events('x')], ['GET', '/'], ['GET', '/etc/passwd'],
    ] as const) assert.notEqual(await page.attempt(method, path, method === 'GET' ? undefined : everything), 200, path);
    assert.equal(picture(), before);
    assert.equal(f.prompts.length, prompts);
    // Being unlocked is no approval.
    assert.equal(await page.attempt('POST', connectorApi.resolveApproval(asked.approvalId),
        { ...f.generations(), optionId: 'yes', action: asked.action, target: asked.target }), 'approvals_off');
    assert.deepEqual([f.sent, f.decided], [[], []]);
});

test('a hacked page can’t reach another agent’s files, messages or work through a chat of its own', async (t) => {
    const f = await linkedSetup(t);
    const page = await hacked(f);
    const files = { supported: true, maxBytes: 5_000_000, allowedMimeTypes: ['image/png'] };
    const { capabilities } = f.store.getBinding(owner, 'hidden');
    f.store.createBinding({ ...f.store.getBinding(owner, 'hidden'), id: 'artist', profileId: 'artist', capabilities: { ...capabilities, attachments: files } });
    const { id: secret } = f.store.createThread(owner, { bindingId: 'artist', title: 'Secret' });
    const body = { ...f.message('Hidden picture'), attachments: [{ name: 'a.png', mimeType: 'image/png', dataBase64: Buffer.from('secret pixels').toString('base64') }] };
    const sent = await f.owner('POST', connectorApi.messages(secret), body);
    assert.equal(sent.status, 200, JSON.stringify(sent));
    const [message] = f.store.listMessages(owner, secret);
    const mediaId = message!.media![0]!.id;
    assert.ok(f.store.readMedia(owner, secret, mediaId));
    f.store.enqueue(owner, secret, { id: 'waiting', text: 'Hidden words', files: [], state: 'held' });
    const mine = f.thread.id;
    const [turn] = f.store.listTurns(owner, secret);
    const turnId = turn!.requestId;

    for (const id of [mediaId, '..', '../../state', `${mediaId}/../../../${secret}/media/${mediaId}`, '%2e%2e%2fowner.key', 'owner.key'])
        assert.notEqual(await page.attempt('GET', `/api/threads/${mine}/media/${id}`), 200, id);
    assert.equal((await page.tab.ask('GET', connectorApi.sendOutcome(mine, body.idempotencyKey))).outcome, 'none');
    for (const [method, path, what] of [
        ['POST', connectorApi.sendQueued(mine, 'waiting'), f.generations()], ['DELETE', connectorApi.queued(mine, 'waiting'), {}],
        ['POST', connectorApi.checkTurn(mine, turnId), {}], ['POST', connectorApi.cancelTurn(mine, turnId), f.generations()],
        ['POST', connectorApi.acknowledgeTurn(mine, turnId), f.generations()],
        ['POST', connectorApi.fork(mine), { ...f.generations(), messageId: message!.messageId }],
    ] as const) assert.notEqual(await page.attempt(method, path, what), 200, path);
    assert.equal(f.store.getQueued(owner, secret, 'waiting')?.text, 'Hidden words');
    const all = JSON.stringify([
        await page.tab.ask('GET', connectorApi.state()), await page.tab.ask('GET', connectorApi.messages(mine)),
        await page.tab.ask('GET', connectorApi.search('Hidden')), await page.tab.ask('GET', connectorApi.search('Secret')),
    ]);
    for (const word of ['Hidden', 'Secret', secret, mediaId]) assert.ok(!all.includes(word), word);
    assert.deepEqual(f.sent, ['Hidden picture']);
});

test('a hacked page can’t stay unlocked without sending, or stay at all', async (t) => {
    const f = await linkedSetup(t);
    const page = await hacked(f);
    for (let minutes = 0; minutes < 15; minutes += 5) {
        assert.equal(await page.attempt('GET', connectorApi.messages(f.thread.id)), 200);
        assert.equal(await page.attempt('PATCH', connectorApi.thread(f.thread.id), { title: `Renamed ${minutes}` }), 200);
        f.pass(5 * 60_000);
    }
    assert.equal(await page.attempt('POST', f.messages, f.message('Quietly')), 'locked');
    assert.equal(await page.attempt('PATCH', connectorApi.thread(f.thread.id), { title: 'Again' }), 'locked');
    // Everything it signed while unlocked is worth nothing once the device is removed.
    await page.tab.pin('802417');
    const body = f.message('Kept for later');
    const proof = await page.tab.prove('POST', f.messages, body);
    const { tab } = page;
    await f.owner('DELETE', connectorApi.device(page.link.deviceId));
    await assert.rejects(tab.ask('POST', f.messages, body, { proof }));
    await assert.rejects(connect(page.access), { end: 'removed' });
    const next = await connect(page.bystander.access);
    assert.equal((await next.pin('802417', 'setup')).ok, true);
    assert.equal((await next.ask('POST', f.messages, body, { proof })).code, 'signature_required');
    assert.deepEqual(f.sent, []);
});
