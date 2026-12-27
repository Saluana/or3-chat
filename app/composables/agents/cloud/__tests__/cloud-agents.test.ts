import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLOUD_REQUEST_TIMEOUT, deliveryOffline, endsAt, PATIENCE_MS } from '../cloudAgents';
import { cloudAgentRow, fakeCloud, refuse } from './fake-cloud';

const lost = () => { throw new Error('Failed to fetch'); };
const A = 'grok-1';

describe('sending', () => {
    it('keeps a newer draft through an older tab’s refresh and read receipt', async () => {
        const { server, open } = fakeCloud();
        const writer = open();
        const reader = open();
        await reader.refresh(A);
        writer.setDraft(A, 'New text');
        await reader.refresh(A);
        expect(open().chat(A).draft).toBe('New text');
        server.answer(server.add('From another device').requestId, 'A reply');
        await reader.refresh(A);
        reader.markSeen(A);
        const restored = open().chat(A);
        expect(restored.draft).toBe('New text');
        expect(restored.seen).toBeGreaterThan(0);
    });

    it('does not overwrite an unconfirmed receipt from another tab or include its files', async () => {
        const { server, open, drafts } = fakeCloud();
        const sender = open();
        const other = open();
        await other.refresh(A);
        server.before = lost;
        sender.setDraft(A, 'Sending');
        sender.chat(A).files.push({ name: 'file.txt', mimeType: 'text/plain', data: 'never persist this' });
        await sender.send(A);
        server.before = undefined;
        await other.refresh(A);
        other.setDraft(A, 'New draft');
        expect(await other.send(A)).toBe(false);
        expect(server.calls.filter(c => c.startsWith('POST'))).toHaveLength(1);
        expect([...drafts.values.values()].join()).not.toContain('never persist this');
        const restored = open();
        expect(restored.chat(A)).toMatchObject({ draft: 'New draft', outgoing: { clientId: 'client-1', unsure: true } });
        await restored.check(A);
        expect(open().chat(A).draft).toBe('Sending\n\nNew draft');
    });

    it('patches only the matching receipt on delayed acknowledgement', async () => {
        const { server, open } = fakeCloud();
        const sender = open();
        const other = open();
        await other.refresh(A);
        sender.setDraft(A, 'Sending');
        server.after = method => { if (method === 'POST') other.setDraft(A, 'A different draft'); };
        expect(await sender.send(A)).toBe(true);
        expect(open().chat(A)).toMatchObject({ draft: 'A different draft', outgoing: undefined });
    });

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

    it('keeps Muse awake while backup checks are still reaching OR3', () => {
        const muse = cloudAgentRow({
            provider: 'muse', delivery: { kind: 'hook', ready: false, url: 'https://example.test/signal' },
            lastContactAt: Date.now() - 60 * 60_000, lastBackupAt: Date.now(),
        });
        expect(deliveryOffline(muse)).toBe(false);
        vi.advanceTimersByTime(46 * 60_000);
        expect(deliveryOffline(muse)).toBe(true);
    });

    it('can recover a closed tab’s receipt without resending its message or dropping a new draft', async () => {
        const { server, open } = fakeCloud();
        const other = open();
        await other.refresh(A);
        const sender = open();
        sender.setDraft(A, 'First');
        server.before = lost;
        await sender.send(A);
        server.before = undefined;
        await vi.advanceTimersByTimeAsync(CLOUD_REQUEST_TIMEOUT);
        other.setDraft(A, 'Next');
        expect(await other.send(A)).toBe(false);
        expect(other.chat(A).outgoing?.unsure).toBe(true);
        await other.check(A);
        expect(other.chat(A).draft).toBe('First\n\nNext');
        expect(server.calls.filter(c => c.startsWith('POST'))).toHaveLength(1);
    });

    it('detects a change while an earlier transcript read is still in flight', async () => {
        const { server, open } = fakeCloud({ agents: [cloudAgentRow({ revision: 0 })] });
        const cloud = open();
        await cloud.load();
        const stop = cloud.followPresence();
        server.after = async (_, path) => {
            if (!path.includes('/turns')) return;
            server.after = undefined;
            cloud.setDraft(A, 'One');
            await cloud.send(A);
            await cloud.stopWaiting(A);
            server.answer('r1', 'Late', true);
            server.setAgent(A, { revision: server.change });
            await cloud.load();
        };
        try {
            await cloud.refresh(A);
            expect(cloud.chat(A).turns[0]?.state).toBe('stopped');
            await vi.advanceTimersByTimeAsync(60_001);
            expect(cloud.chat(A).turns[0]?.reply?.late).toBe(true);
            expect(cloud.unread(A)).toBe(true);
        } finally { stop(); }
    });

    it('tracks pending and late replies from the shared list even with no open pane', async () => {
        const { server, open } = fakeCloud({ agents: [
            cloudAgentRow({ revision: 0, provider: 'muse', delivery: { kind: 'manual' } }),
            cloudAgentRow({ id: 'idle', revision: 0 }),
        ] });
        const cloud = open();
        await cloud.load();
        await cloud.refresh(A);
        await cloud.refresh('idle');
        const stop = cloud.followPresence();
        try {
            cloud.setDraft(A, 'One');
            await cloud.send(A);
            server.answer('r1', 'Hi');
            server.setAgent(A, { revision: server.change });
            server.calls.length = 0;
            await vi.advanceTimersByTimeAsync(10_001);
            expect(cloud.waitingTurn(A)).toBeUndefined();
            expect(cloud.unread(A)).toBe(true);
            expect(reads(server.calls)).toBe(1);
            cloud.markSeen(A);
            cloud.setDraft(A, 'Two');
            await cloud.send(A);
            await cloud.stopWaiting(A);
            server.answer('r2', 'Late', true);
            server.setAgent(A, { revision: server.change });
            server.calls.length = 0;
            await vi.advanceTimersByTimeAsync(120_001);
            expect(cloud.chat(A).turns.at(-1)?.reply?.late).toBe(true);
            expect(cloud.unread(A)).toBe(true);
            expect(reads(server.calls)).toBe(1);
        } finally { stop(); }
    });

    it('rotates bounded background reads without revisions and retries failed reads', async () => {
        const agents = Array.from({ length: 6 }, (_, i) => cloudAgentRow({ id: `agent-${i}` }));
        const { server, open } = fakeCloud({ agents });
        const cloud = open();
        await cloud.load();
        for (const { id } of agents) {
            const { requestId } = server.add('Waiting', {}, id);
            await cloud.refresh(id);
            server.update(requestId, { state: 'replied', reply: { text: 'Answer', at: Date.now(), late: false } }, id);
        }
        server.calls.length = 0;
        server.before = (_, path) => { if (path.startsWith('/agent-0/')) lost(); };
        const stop = cloud.followPresence();
        try {
            await vi.advanceTimersByTimeAsync(10_001);
            expect(reads(server.calls)).toBe(4);
            expect(cloud.unread('agent-0')).toBe(false);
            server.before = undefined;
            await vi.advanceTimersByTimeAsync(10_001);
            expect(agents.every(a => cloud.unread(a.id))).toBe(true);
            expect(reads(server.calls)).toBe(7);
        } finally { stop(); }
    });

    it('refreshes delivery once per visible page and keeps the last known state on a failed check', async () => {
        const { server, open } = fakeCloud({ agents: ['first', 'second'].map(id =>
            cloudAgentRow({ id, provider: 'chatgpt', delivery: { kind: 'events', ready: true } })) });
        const cloud = open();
        await cloud.load();
        server.calls.length = 0;
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        const stop = cloud.followPresence();
        try {
            await vi.advanceTimersByTimeAsync(120_000);
            expect(server.calls).toHaveLength(0);
            server.before = lost;
            hidden.mockReturnValue(false);
            document.dispatchEvent(new Event('visibilitychange'));
            await vi.advanceTimersByTimeAsync(1);
            expect(server.calls).toHaveLength(1);
            expect(cloud.agent('first')?.delivery).toEqual({ kind: 'events', ready: true });
            server.before = undefined;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(server.calls).toHaveLength(2);
            expect(cloud.state.error).toBe('');
            cloud.reset();
            await vi.advanceTimersByTimeAsync(60_000);
            window.dispatchEvent(new Event('focus'));
            expect(server.calls).toHaveLength(2);
        } finally { stop(); }
    });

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
    it('includes the full date even when a connection expires many weeks later', () => {
        const at = new Date(2027, 1, 18, 9, 30).getTime();
        expect(endsAt(at)).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(at));
    });

    it('cancels only unfinished setup and leaves a chat activated on another device intact', async () => {
        const { server, open, codes } = fakeCloud({ agents: [] });
        const cloud = open();
        const { id } = await cloud.invite('grok', 'Chat');
        expect(await cloud.forget(id!)).toEqual({ ok: true });
        expect(codes.values.size).toBe(0);
        expect(cloud.agent(id!)).toBeUndefined();
        const next = await cloud.invite('grok', 'Chat');
        server.setAgent(next.id!, { status: 'active' });
        server.add('From another device', {}, next.id);
        server.calls.length = 0;
        expect(await cloud.forget(next.id!)).toMatchObject({ ok: false });
        expect(server.calls).toEqual([`DELETE /${next.id}/setup`, 'GET ']);
        expect(cloud.agent(next.id!)?.status).toBe('active');
        expect(server.agents[0]?.status).toBe('active');
        expect(server.turns[next.id!]![0]?.text).toBe('From another device');
    });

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

    it('preserves returned drafts across tabs, keeps reattach warnings after reload, clears stale contention errors and skips empty turn rebuilds', async () => {
        const { server, open } = fakeCloud();
        const tabA = open();
        const tabB = open();
        await tabA.load();
        await tabB.load();
        await tabB.refresh(A);

        // 1) Empty incremental refresh keeps turns array identity stable (no wasted render thrash).
        const turnsBefore = tabB.chat(A).turns;
        await tabB.refresh(A);
        expect(tabB.chat(A).turns).toBe(turnsBefore);

        // 2) Tab A rejects with files -> Tab B typing merges returned text instead of overwriting it, and reload keeps warning.
        server.before = method => { if (method === 'POST') throw refuse(429, 'limited'); };
        tabA.setDraft(A, 'First');
        tabA.chat(A).files.push({ name: 'doc.txt', mimeType: 'text/plain', data: 'abc' });
        tabB.setDraft(A, 'Second');
        await tabA.send(A);
        tabB.setDraft(A, 'Second edited');
        expect(tabB.chat(A).draft).toBe('First\n\nSecond edited');
        expect(open().chat(A).sendError).toContain('Attach the files again');

        // 3) Stale another-tab contention error clears once the accepted turn arrives.
        server.before = undefined;
        let releasePost!: () => void;
        const postDone = new Promise<void>(r => { releasePost = r; });
        const tabC = open();
        const tabD = open();
        await tabC.load();
        await tabD.load();
        await tabD.refresh(A);
        tabC.setDraft(A, 'Live send');
        server.before = async method => { if (method === 'POST') await postDone; };
        const sending = tabC.send(A);
        await Promise.resolve();
        tabD.setDraft(A, 'Other draft');
        expect(await tabD.send(A)).toBe(false);
        expect(tabD.chat(A).sendError).toContain('Another tab is sending');
        releasePost();
        await sending;
        await tabD.refresh(A);
        expect(tabD.chat(A).sendError).toBe('');
    });

    it('does not resurrect a discarded returned draft in another tab and clears deleted chats on 404 missing', async () => {
        const { server, open } = fakeCloud();
        const tabA = open();
        const tabB = open();
        await tabA.load();
        await tabB.load();

        server.before = method => { if (method === 'POST') throw refuse(400, 'invalid'); };
        tabA.setDraft(A, 'Discarded');
        tabA.chat(A).files.push({ name: 'doc.txt', mimeType: 'text/plain', data: 'abc' });
        await tabA.send(A);
        tabA.setDraft(A, '');
        tabB.setDraft(A, 'Fresh message');
        expect(tabB.chat(A).draft).toBe('Fresh message');
        expect(tabB.chat(A).sendError).toBe('');

        server.before = undefined;
        await tabA.disconnect(A);
        await tabB.refresh(A);
        await tabA.deleteHistory(A);
        expect(await tabB.refresh(A)).toBe(false);
        expect(tabB.agent(A)).toBeUndefined();
        expect(tabB.state.chats[A]).toBeUndefined();
    });
});
