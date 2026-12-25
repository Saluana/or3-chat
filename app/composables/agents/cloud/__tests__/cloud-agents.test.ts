import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PATIENCE_MS } from '../cloudAgents';
import { cloudAgentRow, fakeCloud, refuse } from './fake-cloud';

const lost = () => { throw new Error('Failed to fetch'); };
const A = 'grok-1';

describe('sending', () => {
    it('keeps the words as written and shows the waiting turn', async () => {
        const { server, open } = fakeCloud();
        const cloud = open();
        await cloud.load();
        cloud.setDraft(A, '  Hello\n there ');
        expect(await cloud.send(A)).toBe(true);
        expect(server.turns[A]![0]!.text).toBe('  Hello\n there ');
        expect(cloud.chat(A)).toMatchObject({ draft: '', outgoing: undefined });
        expect(cloud.waitingTurn(A)?.state).toBe('queued');
    });

    it('sends nothing blank, too long, or while an answer is expected, and keeps the draft', async () => {
        const { server, open } = fakeCloud();
        const cloud = open();
        await cloud.load();
        for (const text of ['  \n', 'é'.repeat(8193)]) {
            cloud.setDraft(A, text);
            expect(await cloud.send(A)).toBe(false);
            expect(cloud.chat(A).draft).toBe(text);
        }
        cloud.setDraft(A, 'One');
        await cloud.send(A);
        cloud.setDraft(A, 'Two');
        expect(await cloud.send(A)).toBe(false);
        expect(cloud.chat(A).draft).toBe('Two');
        expect(server.turns[A]).toHaveLength(1);
    });

    it('gives a refused message back before what was written since', async () => {
        const { server, open } = fakeCloud();
        const cloud = open();
        await cloud.load();
        server.add('From my phone');
        cloud.setDraft(A, 'First');
        server.before = method => { if (method === 'POST') cloud.setDraft(A, 'Second'); };
        expect(await cloud.send(A)).toBe(false);
        expect(cloud.chat(A).draft).toBe('First\n\nSecond');
        expect(cloud.chat(A).sendError).toContain('still waiting');
    });

    it('finds out what became of a message whose answer was lost, without sending it twice', async () => {
        const { server, open } = fakeCloud();
        const cloud = open();
        await cloud.load();
        server.after = method => { if (method === 'POST') lost(); };
        cloud.setDraft(A, 'Hello');
        expect(await cloud.send(A)).toBe(true);
        expect(server.calls.filter(c => c.startsWith('POST'))).toHaveLength(1);
        expect(cloud.waitingTurn(A)?.text).toBe('Hello');
    });

    it('sends a message that never arrived again only when asked, under the same ID', async () => {
        const { server, open } = fakeCloud();
        const cloud = open();
        await cloud.load();
        server.before = method => { if (method === 'POST') lost(); };
        cloud.setDraft(A, 'Hello');
        expect(await cloud.send(A)).toBe(false);
        expect(cloud.chat(A)).toMatchObject({ draft: 'Hello', outgoing: undefined });
        expect(server.turns[A]).toEqual([]);
        server.before = undefined;
        await cloud.send(A);
        expect(server.turns[A]![0]!.clientId).toBe('client-1');
    });

    it('is still unsure after a reload while offline, and settles once the server answers', async () => {
        const { server, open } = fakeCloud();
        const cloud = open();
        await cloud.load();
        cloud.setDraft(A, 'Hello');
        server.after = lost;
        server.before = method => { if (method === 'GET') lost(); };
        await cloud.send(A);
        expect(cloud.chat(A).outgoing).toMatchObject({ text: 'Hello', unsure: true });

        server.after = server.before = undefined;
        const later = open();
        await later.load();
        expect(later.chat(A).outgoing?.unsure).toBe(true);
        await later.check(A);
        expect(later.chat(A).outgoing).toBeUndefined();
        expect(server.turns[A]).toHaveLength(1);
    });
});

describe('the chat', () => {
    it('reads newest first, then older pages, in one stable order', async () => {
        const { server, open } = fakeCloud({ pageSize: 25 });
        for (let i = 1; i <= 60; i++) server.answer(server.add(`Q${i}`).requestId, `A${i}`);
        const cloud = open();
        await cloud.load();
        await cloud.refresh(A);
        expect(cloud.chat(A).turns.map(t => t.order)).toEqual(Array.from({ length: 25 }, (_, i) => 36 + i));
        await cloud.loadOlder(A);
        await cloud.loadOlder(A);
        expect(cloud.chat(A).turns.map(t => t.order)).toEqual(Array.from({ length: 60 }, (_, i) => 1 + i));
        expect(cloud.chat(A).older).toBeUndefined();
    });

    it('takes every changed page, and starts over when its place is gone', async () => {
        const { server, open } = fakeCloud({ pageSize: 2 });
        const cloud = open();
        await cloud.load();
        await cloud.refresh(A);
        for (let i = 1; i <= 5; i++) server.answer(server.add(`Q${i}`).requestId, 'ok');
        await cloud.refresh(A);
        expect(cloud.chat(A).turns).toHaveLength(5);
        cloud.chat(A).cursor = 'gone';
        await cloud.refresh(A);
        expect(cloud.chat(A).turns.map(t => t.text)).toEqual(['Q4', 'Q5']);
        expect(cloud.chat(A).older).toBe('4');
    });

    it('frees the box after Stop waiting, and puts a late answer on its own turn', async () => {
        const { server, open } = fakeCloud();
        const cloud = open();
        await cloud.load();
        cloud.setDraft(A, 'One');
        await cloud.send(A);
        await cloud.stopWaiting(A);
        cloud.setDraft(A, 'Two');
        expect(await cloud.send(A)).toBe(true);
        server.answer('r1', 'Late', true);
        await cloud.refresh(A);
        expect(cloud.chat(A).turns.map(t => t.reply?.text)).toEqual(['Late', undefined]);
        expect(cloud.waitingTurn(A)?.text).toBe('Two');
    });

    it('never takes an answer away because an older read came in last', async () => {
        const { server, open } = fakeCloud({ pageSize: 1 });
        server.answer(server.add('Q1').requestId, 'A1');
        server.answer(server.add('Q2').requestId, 'A2');
        const cloud = open();
        await cloud.load();
        await cloud.refresh(A);
        server.update('r1', { state: 'fetched', reply: undefined });
        server.after = () => { cloud.chat(A).turns.unshift({ requestId: 'r1', clientId: 'c1', text: 'Q1', state: 'replied', alert: 'accepted', createdAt: 1, order: 1, reply: { text: 'A1', at: 1, late: false } }); };
        await cloud.loadOlder(A);
        expect(cloud.chat(A).turns[0]!.reply?.text).toBe('A1');
    });

    it('marks an answer as new until it has been on the screen', async () => {
        const { server, open } = fakeCloud();
        server.answer(server.add('Q').requestId, 'Old');
        const cloud = open();
        await cloud.load();
        await cloud.refresh(A);
        expect(cloud.unread(A)).toBe(false);
        server.update(server.add('Q2').requestId, { state: 'replied', reply: { text: 'New', at: Date.now() + 5, late: false } });
        await cloud.refresh(A);
        expect(cloud.unread(A)).toBe(true);
        cloud.markSeen(A);
        expect(cloud.unread(A)).toBe(false);
    });
});

describe('looking for an answer', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
    const reads = (calls: string[]) => calls.filter(c => c.includes('/turns')).length;

    it('asks only while something is expected and the page is visible', async () => {
        const { server, open } = fakeCloud();
        const cloud = open();
        await cloud.load();
        const following = cloud.followChat(A);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(reads(server.calls)).toBe(0);

        cloud.setDraft(A, 'Hello');
        await cloud.send(A);
        following.plan();
        server.calls.length = 0;
        await vi.advanceTimersByTimeAsync(5100);
        expect(reads(server.calls)).toBe(2);

        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
        server.calls.length = 0;
        await vi.advanceTimersByTimeAsync(PATIENCE_MS);
        expect(reads(server.calls)).toBe(0);

        hidden.mockReturnValue(false);
        server.answer('r1', 'Hi');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(cloud.chat(A).turns[0]!.reply?.text).toBe('Hi');
        expect(reads(server.calls)).toBe(1);
        following.stop();
    });

    it('slows down after a minute and while the server doesn’t answer', async () => {
        const { server, open } = fakeCloud();
        server.add('Hello', { createdAt: Date.now() - PATIENCE_MS });
        const cloud = open();
        await cloud.load();
        await cloud.refresh(A);
        const following = cloud.followChat(A);
        following.plan();
        server.calls.length = 0;
        await vi.advanceTimersByTimeAsync(20_100);
        expect(reads(server.calls)).toBe(2);
        server.before = lost;
        await vi.advanceTimersByTimeAsync(70_000);
        expect(reads(server.calls)).toBe(5);
        following.stop();
    });
});

describe('whose it is', () => {
    it('clears everything on a switch, ignores answers that were under way, and gives the draft back to its owner', async () => {
        const { server, open } = fakeCloud();
        const cloud = open();
        await cloud.load();
        cloud.setDraft(A, 'Private');
        let release!: () => void;
        server.before = () => new Promise(resolve => { release = resolve; });
        const reading = cloud.refresh(A);
        server.scope = 'other|workspace';
        cloud.reset();
        release();
        expect(await reading).toBe(false);
        expect(cloud.state).toMatchObject({ agents: [], chats: {}, loaded: false });
        expect(cloud.chat(A).draft).toBe('');

        server.scope = 'owner|workspace';
        cloud.reset();
        expect(cloud.chat(A).draft).toBe('Private');
    });

    it('reads nothing while nobody is signed in', async () => {
        const { server, open } = fakeCloud({ scope: null });
        expect(await open().load()).toBe(false);
        expect(server.calls).toEqual([]);
    });

    it('keeps agents in the order they were added', async () => {
        const { open } = fakeCloud({ agents: [cloudAgentRow({ id: 'b', createdAt: 2 }), cloudAgentRow({ id: 'a', createdAt: 1 })] });
        const cloud = open();
        await cloud.load();
        expect(cloud.state.agents.map(a => a.id)).toEqual(['a', 'b']);
    });
});

describe('setting up', () => {
    it('shows the same code after a reload in this tab, and forgets it once it was used', async () => {
        const { server, open, codes, drafts } = fakeCloud({ agents: [] });
        const cloud = open();
        const { id } = await cloud.invite('grok', ' My Grok ');
        expect(cloud.agent(id!)?.name).toBe('My Grok');
        expect([...drafts.values.values()].join()).not.toContain('CODEXYZ1');
        const later = open();
        await later.load();
        expect(later.state.invitations[id!]?.code).toBe('CODEXYZ1');
        server.setAgent(id!, { status: 'confirm', challenge: '4821' });
        await later.load();
        expect(later.state.invitations).toEqual({});
        expect(codes.values.size).toBe(0);
    });

    it('replaces a used up code, and only once there is a new one', async () => {
        const { server, open } = fakeCloud({ agents: [] });
        const cloud = open();
        const { id } = await cloud.invite('grok', 'Grok');
        server.before = method => { if (method === 'POST') throw refuse(429, 'limited'); };
        expect(await cloud.inviteAgain(id!)).toMatchObject({ ok: false });
        expect(cloud.agent(id!)).toBeDefined();
        server.before = undefined;
        const next = await cloud.inviteAgain(id!);
        expect(cloud.state.agents.map(a => a.id)).toEqual([next.id]);
    });

    it('never keeps the address or key of the routine', async () => {
        const { open, codes, drafts } = fakeCloud();
        const cloud = open();
        await cloud.load();
        await cloud.setRoutine(A, 'https://routine.example.test/x', 'made-up-key');
        const kept = JSON.stringify([cloud.state, [...codes.values], [...drafts.values]]);
        expect(kept).not.toContain('made-up-key');
        expect(kept).not.toContain('routine.example.test');
    });

    it('keeps the chat after disconnecting, and removes it only when asked', async () => {
        const { server, open } = fakeCloud();
        server.answer(server.add('Q').requestId, 'A');
        const cloud = open();
        await cloud.load();
        await cloud.refresh(A);
        await cloud.disconnect(A);
        expect(cloud.agent(A)?.status).toBe('revoked');
        expect(cloud.chat(A).turns).toHaveLength(1);
        await cloud.deleteHistory(A);
        expect(cloud.agent(A)).toBeUndefined();
    });
});
