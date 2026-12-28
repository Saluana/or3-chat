import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { connectorApi } from '~~/shared/agents/connector-api';
import { createAgentSession } from '../useAgentSession';
import { fakeConnector, THREAD } from './fake-connector';
import { browserStore, type StoredLink } from '../../../../packages/agent-link/src/secure/device-store';
import { linkedOutbox, type HeldMessage } from '../linked/outbox';

const message: HeldMessage = {
    id: 'id', threadId: 'thread', bindingId: 'agent', hostGeneration: 2, bindingGeneration: 1,
    createdAt: Date.now(), text: 'For the Mac', attachments: [{ name: 'test.txt', mimeType: 'text/plain', dataBase64: 'aGk=' }],
};
const yes = () => true;
async function tabs() {
    const store = browserStore('outbox-' + crypto.randomUUID());
    await store.put('link', { link: { deviceId: 'd' } } as StoredLink);
    const tab = (device = 'd', scope = 'me|home') => linkedOutbox(device, scope, store);
    return { store, tab, a: tab(), b: tab() };
}

describe('linked-device delivery', () => {
    it('binds the encrypted message and files to one workspace and link', async () => {
        const { store, tab, a } = await tabs();
        expect(await a.save(message, yes)).toBe(true);
        const raw = Object.values((await store.get('link'))!.outbox!)[0]!;
        expect(raw.key.extractable).toBe(false);
        expect(new TextDecoder().decode(raw.bytes)).not.toContain(message.text);
        expect((await a.read())?.message).toEqual(message);
        expect(await tab('d', 'me|work').read()).toBeUndefined();
        expect(await tab('other').read()).toBeUndefined();
        await store.changeLink(link => ({ ...link }));
        expect((await a.read())?.message).toEqual(message);
        await store.delete('link');
        expect(await a.read()).toBeUndefined();
        expect(await a.claim(message.id, yes)).toBe(false);
        expect(await a.save(message, yes)).toBe(false);
    });

    it('claims only once across tabs, including after interruption', async () => {
        const { a, b } = await tabs();
        expect(await a.save(message, yes)).toBe(true);
        expect(await b.save({ ...message, id: 'other' }, yes)).toBe(false);
        expect(await a.claim(message.id, () => false)).toBe(false);
        expect((await Promise.all([a.claim(message.id, yes), b.claim(message.id, yes)])).sort()).toEqual([false, true]);
        expect((await b.read())?.attemptedAt).toBeGreaterThan(0);
        expect(await b.claim(message.id, yes)).toBe(false);
        expect(await b.remove(message.id)).toBe(false);
        expect(await a.remove(message.id, true)).toBe(true);
    });

    it('never dispatches a cancelled message or overwrites the next one', async () => {
        const { a, b } = await tabs();
        expect(await a.save(message, () => false)).toBe(false);
        expect(await a.save(message, yes)).toBe(true);
        expect(await b.remove(message.id)).toBe(true);
        expect(await b.save({ ...message, id: 'next' }, yes)).toBe(true);
        expect(await a.claim(message.id, yes)).toBe(false);
        expect(await a.remove(message.id)).toBe(false);
        expect((await a.read())?.message.id).toBe('next');
    });
});

describe('delivery after a reload', () => {
    const current = { ...message, threadId: THREAD, bindingId: 'binding-1', hostGeneration: 1 };

    it('retains the encrypted draft when an agent disappears while its queued message is still saving', async () => {
        const { a } = await tabs();
        const connector = fakeConnector();
        const session = createAgentSession({ transport: connector.transport, outbox: () => a });
        await session.connect();
        const draft = { text: 'Review first', attachments: [], largeTexts: [] };
        expect(session.holdMessage(THREAD, { text: draft.text, files: [], draft })).toBe(true);
        expect(session.state.held?.saving).toBe(true);
        connector.snapshot.bindings = [];
        connector.snapshot.threads = [];
        await session.refresh();
        await vi.waitFor(() => expect(session.state.held?.saved).toBe(true));
        expect((await a.read())?.message.text).toBe(draft.text);
        expect(connector.calls.every(call => call.method === 'GET')).toBe(true);
        session.disconnect();
    });

    it('retains a message until the binding returns, including across a lock after claim', async () => {
        const { a } = await tabs();
        await a.save(current, yes);
        const connector = fakeConnector();
        const bindings = connector.snapshot.bindings;
        connector.snapshot.bindings = [];
        const session = createAgentSession({ transport: connector.transport, outbox: () => a });
        await session.connect();
        await session.restoreHeld(yes);
        expect(session.state.held).toBeNull();
        expect((await a.read())?.message).toEqual(current);
        connector.snapshot.bindings = bindings;
        await session.refresh();
        await session.restoreHeld(yes);
        let unlocked = true;
        const claim = a.claim;
        vi.spyOn(a, 'claim').mockImplementationOnce(async (id, wanted) => {
            const claimed = await claim(id, wanted);
            unlocked = false;
            return claimed;
        });
        await session.sendHeld(() => unlocked);
        expect(session.state.held?.error).toBeTruthy();
        expect((await a.read())?.attemptedAt).toBeGreaterThan(0);
        await session.sendHeld(yes);
        expect(connector.calls.every(call => call.method === 'GET')).toBe(true);
        session.disconnect();
        expect((await a.read())?.message).toEqual(current);
    });

    it('keeps the saved message in its workspace when switching during recovery', async () => {
        const { a, tab } = await tabs();
        const elsewhere = tab('d', 'me|other');
        await a.save(current, yes);
        await a.claim(current.id, yes);
        const connector = fakeConnector();
        let box = a;
        const session = createAgentSession({
            transport: connector.transport, outbox: () => box, now: () => Date.now() + 65_000,
        });
        connector.on('GET ' + connectorApi.sendOutcome(THREAD, current.id), () => {
            session.disconnect('scope');
            box = elsewhere;
            return { outcome: 'none' };
        });
        await session.connect();
        await session.restoreHeld(yes);
        expect(box).toBe(elsewhere);
        expect(session.state.held).toBeNull();
        expect(session.draft(THREAD)).toBeFalsy();
        expect(await elsewhere.read()).toBeUndefined();
        expect((await a.read())?.message).toEqual(current);
    });

    it.each(['sent', 'queued', 'none'])('reconciles an interrupted attempt (%s) without sending twice', async outcome => {
        const { a, b } = await tabs();
        await a.save(current, yes);
        await a.claim(current.id, yes);
        const connector = fakeConnector();
        connector.on('GET ' + connectorApi.sendOutcome(THREAD, current.id), () => ({ outcome }));
        const session = createAgentSession({
            transport: connector.transport, outbox: () => b, now: () => Date.now() + 65_000,
        });
        await session.connect();
        await session.restoreHeld(yes);
        if (outcome === 'none') {
            expect(session.state.held?.error).toContain('unconfirmed');
            await session.sendHeld(yes);
            expect((await b.read())?.message).toEqual(current);
            await session.cancelHeld();
        }
        expect(session.state.held).toBeNull();
        expect(session.draft(THREAD)?.text).toBe(outcome === 'none' ? current.text : undefined);
        expect(connector.calls.every(call => call.method === 'GET')).toBe(true);
        expect(await b.read()).toBeUndefined();
        session.disconnect();
    });

    it.each([{ bindingGeneration: 0 }, { createdAt: Date.now() - 25 * 3_600_000 }])(
        'returns a stale message for review with the file intact (%o)', async patch => {
            const { a } = await tabs();
            await a.save({ ...current, ...patch }, yes);
            const connector = fakeConnector();
            const session = createAgentSession({ transport: connector.transport, outbox: () => a });
            await session.connect();
            await session.restoreHeld(yes);
            await session.sendHeld(yes);
            expect(session.state.held?.error).toBeTruthy();
            expect((await a.read())?.message.text).toBe(current.text);
            await session.cancelHeld();
            expect(session.state.held).toBeNull();
            expect(session.draft(THREAD)).toMatchObject({ text: current.text, attachments: [{ name: 'test.txt' }] });
            expect(connector.calls.every(call => call.method === 'GET')).toBe(true);
            expect(await a.read()).toBeUndefined();
            session.disconnect();
        });
});
