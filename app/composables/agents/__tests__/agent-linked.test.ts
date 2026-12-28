/** What a linked device shows and does, against the pretend computer. */
import 'fake-indexeddb/auto';
import { browserStore, type StoredLink } from '../../../../packages/agent-link/src/secure/device-store';
import { linkedOutbox, type LinkedOutbox } from '../linked/outbox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, reactive, ref } from 'vue';
import { PretendConnector } from '../../../../packages/agent-link/test-kit';
import { createLinkedSupport } from '../../../../packages/agent-link/src/secure/support';
import { lazyLinkedSupport } from '../linked/lazySupport';
import { useLinkedDevice } from '../linked/useLinkedDevice';
import { setLinkedSupport, useLinkedConnection } from '../linkedTransport';
import { resetAgentPolicyCache } from '../useAgentAccess';
import { useAgentComposer, type AgentComposerDraft } from '../useAgentComposer';
import { createAgentSession, setAgentSession } from '../useAgentSession';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
    setAgentSession(null);
    setLinkedSupport(undefined);
    resetAgentPolicyCache();
    localStorage.clear();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PIN = '493817';
async function setUp({ link = true, outbox = undefined }: { link?: boolean; outbox?: () => LinkedOutbox | undefined } = {}) {
    const host = await new PretendConnector({ pace: 1, dialog: async () => true }).start();
    cleanups.push(() => host.stop());
    setLinkedSupport({ access: host.device(), offers: async () => host.offers(), passkey: async () => ({}) });
    const connection = useLinkedConnection()!;
    const session = createAgentSession({ transport: connection.transport, retryDelays: [5, 10], outbox });
    setAgentSession(session);
    cleanups.push(() => session.disconnect());
    const view = useLinkedDevice()!;
    if (!link) return { host, connection, session, view, thread: '', deviceId: '' };
    await host.startLink();
    await view.lookForOffer();
    view.startLinking();
    await vi.waitFor(() => expect(session.state.status).toBe('ready'));
    expect(await view.setUp(PIN)).toEqual({ ok: true });
    await vi.waitFor(() => expect(view.lock?.state).toBe('unlocked'));
    const thread = session.state.threads[0]!.id;
    return { host, connection, session, view, thread, deviceId: host.devices()[0]!.deviceId };
}

function composer(thread: string, text = '') {
    const draft = ref<AgentComposerDraft>({ text, attachments: [], largeTexts: [] });
    const notify = vi.fn();
    const scope = effectScope();
    cleanups.push(() => scope.stop());
    const controller = scope.run(() => useAgentComposer({
        threadId: () => thread,
        read: () => draft.value,
        write: value => { draft.value = value; },
        maxFiles: 5,
        largePasteWords: 500,
        notify,
    }))!;
    return { draft, controller, notify };
}

describe('linking', () => {
    it('distinguishes a failed check from an empty list and recovers on the next check', async () => {
        const { connection, view } = await setUp({ link: false });
        const lookup = vi.spyOn(connection, 'offers').mockRejectedValueOnce(new Error('offline'));
        expect(view.offerStatus).toBe('checking');
        await Promise.all([view.lookForOffer(), view.lookForOffer()]);
        expect(lookup).toHaveBeenCalledOnce();
        expect(view.offerStatus).toBe('unavailable');
        await view.lookForOffer();
        expect(view.offerStatus).toBe('ready');
        expect(view.offer).toBeNull();
    });

    it('forgets an old refusal when an offer appears and does not restore it when that offer ends', async () => {
        const { host, connection, view } = await setUp({ link: false });
        view.linking = { step: 'failed', reason: 'link_refused', message: 'Refused' };
        await host.startLink();
        await view.lookForOffer();
        expect(view.offer).not.toBeNull();
        vi.spyOn(connection, 'offers').mockResolvedValueOnce([]);
        await view.lookForOffer();
        expect(view.offer).toBeNull();
        expect(view.linking.step).toBe('ready');
    });

    it('ignores a delayed offer after the lookup was cancelled', async () => {
        const { connection, view, host } = await setUp({ link: false });
        const offer = await host.startLink();
        let finish!: () => void;
        vi.spyOn(connection, 'offers').mockImplementationOnce(() => new Promise(resolve => {
            finish = () => resolve([offer]);
        }));
        const pending = view.lookForOffer();
        view.cancelLinking();
        finish();
        await pending;
        expect(view.offer).toBeNull();
    });

    it('shows the code, then connects once the computer allows it', async () => {
        const { host, session, view } = await setUp({ link: false });
        await vi.waitFor(() => expect(view.saved).toBeNull());
        await view.lookForOffer();
        expect(view.offer).toBeNull();
        await host.startLink();
        await view.lookForOffer();
        view.startLinking();
        await vi.waitFor(() => expect(session.state.status).toBe('ready'));
        expect(view.saved).toMatchObject({ hostName: 'Office Mac' });
        expect(view.lock).toEqual({ state: 'setup' });
    });
});

describe('the lock', () => {
    it('counts the unlocked time down itself, and unlocks again', async () => {
        const { connection, view } = await setUp();
        // Display this browser's deadline, even if the host clock is a day behind.
        connection.state.lock = { state: 'unlocked', method: 'pin', until: Date.now() - 86_400_000, remainingMs: 86_400_000 };
        expect(view.lockTime).toContain(' on ');
        // The real computer says nothing when the time runs out.
        connection.state.lock = { state: 'unlocked', method: 'pin', until: Date.now() + 20, remainingMs: 20 };
        await vi.waitFor(() => expect(view.lock).toEqual({ state: 'locked', method: 'pin' }));
        expect(view.covered).toBe(true);
        expect(view.lockTime).toBe('');
        expect(await view.unlock(PIN)).toEqual({ ok: true });
        await vi.waitFor(() => expect(view.locked).toBe(false));
        expect(view.lockTime).toBeTruthy();
    });

    it('takes what was read off the screen when reading locks too, and keeps the draft', async () => {
        const { host, session, view, thread, deviceId } = await setUp();
        await session.sendMessage(thread, { text: 'Hello' });
        await vi.waitFor(() => expect(session.activeTurn(thread)).toBeUndefined());
        const unwritten = { text: 'Half written', attachments: [], largeTexts: [] };
        session.setDraft(thread, unwritten);
        host.change(deviceId, { lockReading: true });
        host.lockAll();
        await vi.waitFor(() => expect(session.state.readingLocked).toBe(true));
        expect(session.state.threads).toEqual([]);
        expect(session.state.messages).toEqual({});
        expect(session.draft(thread)).toEqual(unwritten);
        expect(await view.unlock(PIN)).toEqual({ ok: true });
        await vi.waitFor(() => expect(session.state.status).toBe('ready'));
        expect(session.state.readingLocked).toBe(false);
        expect(session.state.threads.some(item => item.id === thread)).toBe(true);
    });

    it('takes an open chat off the screen when reading runs out with the computer away', async () => {
        const { host, connection, session, view, thread, deviceId } = await setUp();
        host.change(deviceId, { lockReading: true });
        session.disconnect();
        await session.connect();
        await vi.waitFor(() => expect([connection.state.lockReading, session.state.status]).toEqual([true, 'ready']));
        await session.openThread(thread);
        connection.state.lock = { state: 'unlocked', method: 'pin', until: Date.now() + 400, remainingMs: 400 };
        await host.sleep();
        await vi.waitFor(() => expect(connection.state.lock).toBeNull());
        expect(session.state.threads).not.toEqual([]);
        await vi.waitFor(() => expect(session.state.readingLocked).toBe(true));
        expect(session.state.threads).toEqual([]);
        // It goes on looking for the computer, and says why it can't.
        expect(view.problem).toContain('Office Mac');
        host.wake();
        await vi.waitFor(() => expect(view.lock).toBeTruthy(), 3000);
    });

    it('lets typed words approve nothing from a device that may not approve', async () => {
        const { host, connection, session, view, thread, deviceId } = await setUp();
        await session.sendMessage(thread, { text: 'approve this' });
        await vi.waitFor(() => expect(session.state.approvals.some(item => item.status === 'pending')).toBe(true));
        await session.openThread(thread);
        // A PIN device is told right away that approving needs a passkey, even before enabling approvals on the Mac.
        const pinMessage = 'Approving needs a passkey. Answer this on Office Mac. In agent settings, choose Connection → Use a passkey.';
        expect(view.answerElsewhere({ kind: 'approval' })).toBe(pinMessage);
        const { draft, controller, notify } = composer(thread, 'yes');
        await controller.send();
        expect(notify).toHaveBeenCalledWith(pinMessage);
        expect(draft.value.text).toBe('yes');
        expect(session.state.approvals[0]!.status).toBe('pending');
        expect(host.agents.received).toHaveLength(1);
        // A passkey device with approvals off is pointed to the exact Mac setting.
        connection.state.lock = { state: 'unlocked', method: 'passkey', until: Date.now() + 60_000, remainingMs: 60_000 };
        expect(view.answerElsewhere({ kind: 'approval' }))
            .toBe('Answer this on Office Mac. To approve from here, open Agents → Your devices on the Mac and turn on approvals for this device.');
        // Allowed to approve on the Mac: still blocked for a PIN after reconnecting.
        host.change(deviceId, { approvals: true });
        session.disconnect();
        await session.connect();
        await vi.waitFor(() => expect(view.answerElsewhere({ kind: 'approval' })).toBe(pinMessage));
    });
});

describe('Send when it’s back', () => {
    it('rechecks a waiting message when an earlier attachment finishes after wake', async () => {
        const { host, session, view, thread } = await setUp();
        let rejectRead!: () => void;
        const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function (this: FileReader) {
            rejectRead = () => this.dispatchEvent(new ProgressEvent('error'));
        });
        try {
            const pending = session.sendMessage(thread, { text: 'First', files: [new File(['one'], 'one.txt', { type: 'text/plain' })] });
            expect(read).toHaveBeenCalledOnce();
            await host.sleep();
            await vi.waitFor(() => expect(view.problem).toBe('Office Mac is asleep.'));
            composer(thread, 'Second').controller.sendWhenBack();
            host.wake();
            await vi.waitFor(() => expect(session.state.status).toBe('ready'), 3000);
            await vi.waitFor(() => expect(view.locked).toBe(false));
            expect(session.state.held?.sending).toBe(false);
            rejectRead();
            expect((await pending).outcome).toBe('rejected');
            await vi.waitFor(() => expect(host.agents.received).toHaveLength(1));
            await vi.waitFor(() => expect(session.state.held).toBeNull());
        } finally {
            read.mockRestore();
        }
    });

    it('recovers one explicit message after reconnect and unlock, even with the original tab gone', async () => {
        const store = browserStore('outbox-reload');
        let box: LinkedOutbox | undefined;
        const { host, session, thread, view, deviceId } = await setUp({ outbox: () => box });
        await store.put('link', { link: { deviceId } } as StoredLink);
        box = linkedOutbox(deviceId, 'current', store);
        await host.sleep();
        await vi.waitFor(() => expect(session.state.status).toBe('reconnecting'));
        composer(thread, 'Still here').controller.sendWhenBack();
        await vi.waitFor(() => expect(session.state.held?.saved).toBe(true));
        expect((await box.read())?.message.text).toBe('Still here');
        session.disconnect();
        expect(session.state.held).toBeNull();
        host.lockAll();
        host.wake();
        await session.connect();
        await vi.waitFor(() => expect(view.locked).toBe(true), 3000);
        expect(host.agents.received).toEqual([]);
        await view.unlock(PIN);
        await vi.waitFor(() => expect(host.agents.received).toHaveLength(1), 3000);
        await vi.waitFor(async () => expect(await box!.read()).toBeUndefined());
    });

    it.each(['host', 'agent', 'two restarts'])('keeps a draft for review after a change of %s', async change => {
        const { host, session, view, thread } = await setUp();
        await host.sleep();
        await vi.waitFor(() => expect(view.problem).toBe('Office Mac is asleep.'));
        const { draft, controller } = composer(thread, 'Check first');
        controller.sendWhenBack();
        const target = session.bindingFor(thread)!;
        if (change === 'host') target.hostGeneration++;
        else if (change === 'agent') target.bindingGeneration++;
        else {
            target.restartedFrom = target.bindingGeneration + 1;
            target.bindingGeneration += 2;
        }
        await session.sendHeld(() => true);
        expect(session.state.held).toBeNull();
        expect(draft.value.text).toBe('Check first');
        expect(host.agents.received).toEqual([]);
    });

    it('waits, then sends once', async () => {
        const { host, session, view, thread } = await setUp();
        await host.sleep();
        await vi.waitFor(() => expect(view.problem).toBe('Office Mac is asleep.'));
        const { draft, controller } = composer(thread, 'When you wake');
        controller.sendWhenBack();
        expect(draft.value.text).toBe('');
        expect(session.state.held).toMatchObject({ threadId: thread, sending: false });
        expect(session.heldPreview(thread)).toBe('When you wake');
        expect(session.heldPreview('other')).toBe('');
        expect(host.agents.received).toEqual([]);
        host.wake();
        await vi.waitFor(() => expect(host.agents.received).toHaveLength(1), 3000);
        await vi.waitFor(() => expect(session.state.held).toBeNull());
        expect(session.heldPreview(thread)).toBe('');
        host.network.cut();
        await vi.waitFor(() => expect(session.state.status).toBe('ready'), 3000);
        expect(host.agents.received).toHaveLength(1);
    });

    it('waits for an unlock rather than send from a locked device', async () => {
        const { host, session, view, thread } = await setUp();
        await host.sleep();
        await vi.waitFor(() => expect(session.state.status).toBe('reconnecting'));
        composer(thread, 'Later').controller.sendWhenBack();
        host.lockAll();
        host.wake();
        await vi.waitFor(() => expect(view.locked).toBe(true), 3000);
        await vi.waitFor(() => expect(session.state.status).toBe('ready'), 3000);
        expect(host.agents.received).toEqual([]);
        await view.unlock(PIN);
        await vi.waitFor(() => expect(host.agents.received).toHaveLength(1), 3000);
    });

    it('never lets a command that needs a yes wait', async () => {
        const { host, session, thread } = await setUp();
        await host.sleep();
        await vi.waitFor(() => expect(session.state.status).toBe('reconnecting'));
        const { draft, controller, notify } = composer(thread, '/undo');
        controller.sendWhenBack();
        expect(notify).toHaveBeenCalledWith('/undo can’t wait here', expect.any(String));
        expect(session.state.held).toBeNull();
        expect(draft.value.text).toBe('/undo');
    });

    it('asks for a reload when the relay moved, with the message back in the box', async () => {
        const { host, session, view, thread } = await setUp();
        await host.sleep();
        await vi.waitFor(() => expect(session.state.status).toBe('reconnecting'));
        const { draft, controller } = composer(thread, 'Unsent');
        controller.sendWhenBack();
        resetAgentPolicyCache({ relayUrl: 'https://new-relay.example.com/' } as never);
        const refuse = (blockedURI: string) => document.dispatchEvent(Object.assign(new Event('securitypolicyviolation'), { blockedURI }));
        refuse('inline');
        refuse('https://ads.example.com/');
        expect([view.mustReload, view.retryLabel]).toEqual([false, 'Try again']);
        refuse('wss://new-relay.example.com/relay');
        await nextTick();
        expect([view.retryLabel, view.problem]).toEqual(['Reload', 'This page can’t reach Office Mac any more. Copy any unsent message, then reload.']);
        expect(session.state.held).toBeNull();
        expect(draft.value.text).toBe('Unsent');
        const reload = vi.fn();
        vi.stubGlobal('location', { ...window.location, reload });
        await view.tryAgain();
        expect(reload).toHaveBeenCalledOnce();
        vi.unstubAllGlobals();
    });

    it('gives the message back when cancelled', async () => {
        const { host, session, thread } = await setUp();
        await host.sleep();
        await vi.waitFor(() => expect(session.state.status).toBe('reconnecting'));
        const { draft, controller } = composer(thread, 'Never mind');
        controller.sendWhenBack();
        session.cancelHeld();
        await nextTick();
        expect(draft.value.text).toBe('Never mind');
        host.wake();
        await vi.waitFor(() => expect(session.state.status).toBe('ready'), 3000);
        expect(host.agents.received).toEqual([]);
    });

    it('waits until wake instead of sending immediately into a sleeping Mac', async () => {
        const { host, connection, session, thread } = await setUp();
        connection.state.asleep = true;
        await nextTick();
        const { controller } = composer(thread, 'Wait for wake');
        controller.sendWhenBack();
        await nextTick();
        expect(session.state.held?.sending).toBe(false);
        expect(host.agents.received).toEqual([]);
        connection.state.asleep = false;
        await vi.waitFor(() => expect(host.agents.received).toHaveLength(1), 3000);
    });

    it('hides approval and question controls while asleep or disconnected and clears stale card errors on wake', async () => {
        const { connection, session, view } = await setUp();
        connection.state.approvals = true;
        session.state.decisionErrors['approval-1'] = 'Office Mac is asleep.';
        connection.state.asleep = true;
        await nextTick();
        expect(view.answerElsewhere({ kind: 'approval' })).toBe('Waiting for Office Mac to reconnect.');
        expect(view.answerElsewhere({ kind: 'question' })).toBe('You can answer when Office Mac is back.');

        connection.state.asleep = false;
        await nextTick();
        expect(session.state.decisionErrors['approval-1']).toBeUndefined();

        connection.state.lock = null;
        expect(view.answerElsewhere({ kind: 'approval' })).toBe('Waiting for Office Mac to reconnect.');
    });

    it('surfaces an offline problem and resumes reconnect when lockReading is active and the host stops', async () => {
        const { connection, session, view } = await setUp();
        const connectSpy = vi.spyOn(session, 'connect').mockResolvedValue(false);
        session.state.readingLocked = true;
        session.state.status = 'unavailable';
        connection.state.connection = 'open';
        await nextTick();
        connection.state.end = 'stopping';
        connection.state.lock = null;
        connection.state.connection = 'closed';
        await nextTick();
        expect(view.problem).toBe('OR3 isn’t open on Office Mac.');
        expect(connectSpy).toHaveBeenCalled();
    });
});

it('drops everything read from a computer that removes it', async () => {
    const { host, session, view, thread, deviceId } = await setUp();
    session.setDraft(thread, { text: 'x', attachments: [], largeTexts: [] });
    host.remove(deviceId);
    await vi.waitFor(() => expect(view.removed).toBe(true));
    await vi.waitFor(() => expect(view.saved).toBeNull());
    expect(session.state.threads).toEqual([]);
    expect(session.draft(thread)).toBeUndefined();
});

describe('in the Mac app’s window', () => {
    it('asks macOS instead of a passkey or a PIN', async () => {
        const { connection, view } = await setUp();
        connection.state.lock = { state: 'locked', method: 'mac' };
        // The pretend computer has no macOS to ask, and only says so to that kind of answer.
        expect(await view.unlock()).toEqual({ ok: false, reason: 'not_confirmed' });
        expect(view.answerElsewhere({ kind: 'approval' })).toMatch(/^Answer this on/);
        connection.state.approvals = true;
        expect(view.answerElsewhere({ kind: 'approval' })).toBeUndefined();
    });

    it('needs no offer from the site, and says plainly when it is not allowed', async () => {
        const thisMac = { version: 1 as const, showAgents: vi.fn(), openPipe: vi.fn() };
        const support = lazyLinkedSupport({ thisMac, readOffers: async () => { throw new Error('never asked'); } });
        const [offer] = await support.offers();
        expect(offer).toMatchObject({ route: { provider: 'this-mac' } });
        expect(support.needsRelay).toBe(false);
        setLinkedSupport({
            ...support,
            access: { ...support.access, saved: async () => undefined, link: () => ({
                code: new Promise(() => {}), outcome: Promise.resolve({ allowed: false, reason: 'link_refused' }), cancel() {},
            }) },
        });
        setAgentSession(createAgentSession({ transport: null }));
        const view = useLinkedDevice()!;
        expect(view.hostName).toBe('this Mac');
        await view.lookForOffer();
        view.startLinking();
        await vi.waitFor(() => expect(view.linking).toMatchObject({ step: 'failed', message: expect.stringContaining('Not allowed') }));
        view.showAgents!();
        expect(thisMac.showAgents).toHaveBeenCalled();
    });
});

describe('the parts fetched when first used', () => {
    const stored = { link: { deviceId: 'd', hostName: 'Office Mac', route: {}, linkedAt: 1 } };
    const store = (kept: object = stored) => reactive({ get: vi.fn(async () => kept), delete: vi.fn(async () => {}) });

    it('reads and forgets the saved link without them', async () => {
        const load = vi.fn();
        const kept = store();
        const { access } = lazyLinkedSupport({ readOffers: async () => ({}) }, load, kept as never);
        expect(await access.saved()).toBe(stored.link);
        await access.forget();
        expect(kept.delete).toHaveBeenCalledWith('link');
        expect(load).not.toHaveBeenCalled();
    });

    it('forgets the computer when someone else signs in here', async () => {
        const kept = store({ ...stored, account: 'ann' });
        let account: string | undefined;
        const { access } = lazyLinkedSupport({ account: () => account, readOffers: async () => ({}) }, vi.fn(), kept as never);
        expect(await access.saved()).toBe(stored.link);
        account = 'ann';
        expect(await access.saved()).toBe(stored.link);
        account = undefined;
        expect(await access.saved()).toBe(stored.link);
        account = 'ben';
        expect(await access.saved()).toBeUndefined();
        expect(kept.delete).toHaveBeenCalledWith('link');
        // Nobody's name is on it, so nobody may take it over.
        expect(await lazyLinkedSupport({ account: () => 'ben', readOffers: async () => ({}) }, vi.fn(), store() as never).access.saved()).toBeUndefined();
    });

    it('can be cancelled before they arrive, and tries again after a failed download', async () => {
        let fail = true;
        const load = vi.fn(async () => {
            if (fail) throw new Error('offline');
            return { createLinkedSupport, readLinkOffers: () => [] } as never;
        });
        const remove = vi.fn(async () => {});
        vi.stubGlobal('$fetch', remove);
        const support = lazyLinkedSupport({ readOffers: async () => ({ offers: [] }) }, load, store() as never);
        const offer = { offerId: 'o', route: {} as never, endsAt: 1 };
        const cancelled = support.access.link(offer, 'x');
        cancelled.cancel();
        expect(await cancelled.outcome).toEqual({ allowed: false, reason: 'cancelled' });
        expect(await support.access.link(offer, 'x').outcome).toEqual({ allowed: false, reason: 'offer_unavailable' });
        // A given-up offer is taken down. One that never got through may be tried again.
        expect(remove).toHaveBeenCalledOnce();
        vi.unstubAllGlobals();
        fail = false;
        expect(await support.offers()).toEqual([]);
    });
});
