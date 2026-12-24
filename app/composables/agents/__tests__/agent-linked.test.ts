/** What a linked device shows and does, against the pretend computer. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, reactive, ref } from 'vue';
import { PretendConnector } from '../../../../packages/agent-link/test-kit';
import { createLinkedSupport } from '../../../../packages/agent-link/src/secure/support';
import { lazyLinkedSupport } from '../linked/lazySupport';
import { useLinkedDevice } from '../linked/useLinkedDevice';
import { setLinkedSupport, useLinkedConnection } from '../linkedTransport';
import { useAgentComposer, type AgentComposerDraft } from '../useAgentComposer';
import { createAgentSession, setAgentSession } from '../useAgentSession';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
    setAgentSession(null);
    setLinkedSupport(undefined);
    localStorage.clear();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PIN = '493817';
async function setUp({ link = true } = {}) {
    const host = await new PretendConnector({ pace: 1, dialog: async () => true }).start();
    cleanups.push(() => host.stop());
    setLinkedSupport({ access: host.device(), offers: async () => host.offers(), passkey: async () => ({}) });
    const connection = useLinkedConnection()!;
    const session = createAgentSession({ transport: connection.transport, retryDelays: [5, 10] });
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
        // The real computer says nothing when the time runs out.
        connection.state.lock = { state: 'unlocked', method: 'pin', until: Date.now() + 20, remainingMs: 20 };
        await vi.waitFor(() => expect(view.lock).toEqual({ state: 'locked', method: 'pin' }));
        expect(view.covered).toBe(true);
        expect(await view.unlock(PIN)).toEqual({ ok: true });
        await vi.waitFor(() => expect(view.locked).toBe(false));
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

    it('lets typed words approve nothing from a device that may not approve', async () => {
        const { host, session, view, thread, deviceId } = await setUp();
        await session.sendMessage(thread, { text: 'approve this' });
        await vi.waitFor(() => expect(session.state.approvals.some(item => item.status === 'pending')).toBe(true));
        await session.openThread(thread);
        expect(view.answerElsewhere({ kind: 'approval' })).toBe('Answer this on Office Mac.');
        const { draft, controller, notify } = composer(thread, 'yes');
        await controller.send();
        expect(notify).toHaveBeenCalledWith('Answer this on Office Mac.');
        expect(draft.value.text).toBe('yes');
        expect(session.state.approvals[0]!.status).toBe('pending');
        expect(host.agents.received).toHaveLength(1);
        // Allowed to approve, but a PIN is not enough for it.
        host.change(deviceId, { approvals: true });
        session.disconnect();
        await session.connect();
        await vi.waitFor(() => expect(view.answerElsewhere({ kind: 'approval' }))
            .toBe('Approving needs a passkey. Answer this on Office Mac.'));
    });
});

describe('Send when it’s back', () => {
    it('waits, then sends once', async () => {
        const { host, session, view, thread } = await setUp();
        await host.sleep();
        await vi.waitFor(() => expect(view.problem).toBe('Office Mac is asleep.'));
        const { draft, controller } = composer(thread, 'When you wake');
        controller.sendWhenBack();
        expect(draft.value.text).toBe('');
        expect(session.state.held).toMatchObject({ threadId: thread, sending: false });
        expect(host.agents.received).toEqual([]);
        host.wake();
        await vi.waitFor(() => expect(host.agents.received).toHaveLength(1), 3000);
        await vi.waitFor(() => expect(session.state.held).toBeNull());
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
    const store = () => reactive({ get: vi.fn(async () => stored), delete: vi.fn(async () => {}) });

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
        const kept = store();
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
    });

    it('can be cancelled before they arrive, and tries again after a failed download', async () => {
        let fail = true;
        const load = vi.fn(async () => {
            if (fail) throw new Error('offline');
            return { createLinkedSupport, readLinkOffers: () => [] } as never;
        });
        const support = lazyLinkedSupport({ readOffers: async () => ({ offers: [] }) }, load, store() as never);
        const offer = { offerId: 'o', route: {} as never, endsAt: 1 };
        const cancelled = support.access.link(offer, 'x');
        cancelled.cancel();
        expect(await cancelled.outcome).toEqual({ allowed: false, reason: 'cancelled' });
        expect(await support.access.link(offer, 'x').outcome).toEqual({ allowed: false, reason: 'offer_unavailable' });
        fail = false;
        expect(await support.offers()).toEqual([]);
    });
});
