import 'fake-indexeddb/auto';
import Dexie, { type Transaction } from 'dexie';
import { effectScope, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine, useHooks } from '~/core/hooks/useHooks';
import { evictWorkspaceDb, getWorkspaceDb, setActiveWorkspaceDb, type Or3DB } from '~/db/client';
import { useMessageEditing } from '../useMessageEditing';
import type { SessionContext } from '~/core/hooks/hook-types';

const auth = vi.hoisted(() => ({ cloud: false, session: null as SessionContext | null }));
vi.mock('#imports', async original => ({
    ...await original<typeof import('#imports')>(),
    useRuntimeConfig: () => ({ public: { ssrAuthEnabled: auth.cloud } }),
}));
vi.mock('~/composables/auth/useSessionContext', () => ({ getCachedSessionContext: () => auth.session }));

const databases: Array<{ id: string; db: Or3DB }> = [];
beforeEach(() => {
    auth.cloud = false; auth.session = null;
    setHookEngine(createTypedHookEngine(createHookEngine()));
});
afterEach(async () => {
    vi.restoreAllMocks();
    setActiveWorkspaceDb(null);
    for (const { id, db } of databases.splice(0)) {
        evictWorkspaceDb(id);
        await Dexie.delete(db.name);
    }
    setHookEngine(null);
});

async function fixture(label: string) {
    const id = `message-edit-${label}-${crypto.randomUUID()}`;
    const db = getWorkspaceDb(id);
    databases.push({ id, db });
    await db.threads.put({ id: 'thread', title: label, created_at: 1, updated_at: 1,
        deleted: false, clock: 1, status: 'ready', pinned: false, forked: false });
    await db.messages.put({ id: 'message', thread_id: 'thread', role: 'user',
        data: { content: label, plugin: 'original' }, index: 1, order_key: 'order',
        created_at: 1, updated_at: 1, deleted: false, clock: 1 });
    return { id, db };
}

function edit(content = 'A') {
    const message = ref({ id: 'message', content });
    const editor = useMessageEditing(message);
    editor.beginEdit();
    editor.draft.value = 'edited';
    return { message, editor };
}

function holdPreparation() {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    useHooks().addFilter('db.messages.upsert:filter:input', async row => {
        entered(); await gate; return row;
    });
    return { release, reached };
}

describe('message editor persistence ownership', () => {
    it('restores a scoped dirty draft with its original revision and guards unload until resolved', async () => {
        const a = await fixture('A'); setActiveWorkspaceDb(a.id);
        const message = { id: 'message', sourceThreadId: 'thread', content: 'A' };
        const scope = effectScope();
        const first = scope.run(() => useMessageEditing(message))!;
        first.beginEdit(); first.draft.value = 'mine';
        const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
        expect(unload()).toBe(false);
        scope.stop();
        expect(unload()).toBe(true);
        await a.db.messages.update('message', { clock: 2, data: { content: 'theirs' } });
        const other = useMessageEditing({ ...message, sourceThreadId: 'other' });
        other.beginEdit(); expect(other.draft.value).toBe('A'); other.cancelEdit();
        const editor = useMessageEditing({ ...message, content: 'theirs' });
        editor.beginEdit();
        expect(editor.draft.value).toBe('mine');
        await expect(editor.saveEdit()).rejects.toMatchObject({ code: 'ERR_STALE_MESSAGE_EDIT' });
        expect(editor.conflict.value?.content).toBe('theirs');
        expect(editor.draft.value).toBe('mine');
        expect(unload()).toBe(false);
        editor.confirmVersion();
        expect(await editor.saveEdit()).toBe('saved');
        expect(unload()).toBe(true);
        const reopened = useMessageEditing({ ...message, content: 'latest' });
        reopened.beginEdit(); expect(reopened.draft.value).toBe('latest');
        reopened.draft.value = 'discard'; reopened.cancelEdit();
        reopened.beginEdit(); expect(reopened.draft.value).toBe('latest');
        reopened.cancelEdit();
    });

    it('does not let a delayed baseline replace a newer draft in another tab', async () => {
        const a = await fixture('A'); setActiveWorkspaceDb(a.id);
        const message = { id: 'message', thread_id: 'thread', content: 'A' };
        const prefix = 'or3:message-edit:v1:' + JSON.stringify([null, a.db.name, 'thread', 'message']).slice(0, -1);
        const editor = useMessageEditing(message);
        editor.beginEdit();
        editor.draft.value = 'first tab';
        const key = Object.keys(localStorage).find(k => k.startsWith(prefix))!;
        const newer = JSON.stringify({ text: 'second tab', original: 'A' });
        localStorage.setItem(key, newer);
        // A following read completes after the edit-entry read.
        await a.db.messages.get('message');
        expect(localStorage.getItem(key)).toBe(newer);
        editor.cancelEdit();
        expect(localStorage.getItem(key)).toBe(newer);
        localStorage.removeItem(key);
    });

    it('does not recreate a cleared draft on a late blur after account change', async () => {
        const a = await fixture('A'); setActiveWorkspaceDb(a.id);
        auth.session = { authenticated: true, user: { id: 'one' }, workspace: { id: a.id, name: 'A' }, role: 'owner' };
        const editor = useMessageEditing({ id: 'message', thread_id: 'thread', content: 'A' });
        const prefix = 'or3:message-edit:v1:' + JSON.stringify(['one', a.db.name, 'thread', 'message']).slice(0, -1);
        editor.beginEdit();
        editor.draft.value = 'private';
        const key = Object.keys(localStorage).find(k => k.startsWith(prefix))!;
        expect(localStorage.getItem(key)).toContain('private');
        auth.session = null;
        localStorage.removeItem(key);
        editor.draft.value = 'private late blur';
        expect(Object.keys(localStorage).some(k => k.startsWith(prefix))).toBe(false);
        editor.cancelEdit();
    });

    it('isolates drafts by account and workspace, and restores the clock even when text is unchanged', async () => {
        const a = await fixture('A'); const b = await fixture('A');
        setActiveWorkspaceDb(a.id);
        auth.session = { authenticated: true, user: { id: 'one' }, workspace: { id: a.id, name: 'A' }, role: 'owner' };
        const message = { id: 'message', thread_id: 'thread', content: 'A' };
        const open = () => {
            const editor = useMessageEditing(message);
            editor.beginEdit();
            return editor;
        };
        const first = effectScope();
        const initial = first.run(open)!;
        initial.draft.value = 'private';
        await a.db.messages.update('message', { clock: 2 });
        first.stop();
        auth.session.user = { id: 'two' };
        const otherAccount = open();
        expect(otherAccount.draft.value).toBe('A'); otherAccount.cancelEdit();
        auth.session.user = { id: 'one' };
        setActiveWorkspaceDb(b.id);
        const otherWorkspace = open();
        expect(otherWorkspace.draft.value).toBe('A'); otherWorkspace.cancelEdit();
        setActiveWorkspaceDb(a.id);
        const restored = open();
        expect(restored.draft.value).toBe('private');
        await expect(restored.saveEdit()).rejects.toMatchObject({ code: 'ERR_STALE_MESSAGE_EDIT' });
        restored.cancelEdit();
    });

    it.each([{ data: { content: 'remote' } }, { clock: 3 }, { updated_at: 2 }])('checks the edit baseline after hooks (%j)', async change => {
        const a = await fixture('A'); setActiveWorkspaceDb(a.id);
        const { editor } = edit(); const hold = holdPreparation();
        const saving = editor.saveEdit(); await hold.reached;
        await a.db.messages.update('message', change);
        hold.release();
        await expect(saving).rejects.toMatchObject({ code: 'ERR_STALE_MESSAGE_EDIT' });
        expect(await a.db.messages.get('message')).toMatchObject(change);
        expect(editor.editing.value).toBe(true);
        expect(editor.draft.value).toBe('edited');
        editor.cancelEdit();
    });

    it.each(['account', 'permission', 'revision', 'expired'] as const)('rejects a change in %s while preparation waits', async change => {
        const a = await fixture('A'); setActiveWorkspaceDb(a.id);
        auth.cloud = true;
        auth.session = { authenticated: true, user: { id: 'user-A' }, workspace: { id: a.id, name: 'A' }, role: 'owner', authorizationRevision: 1 };
        const { editor, message } = edit(); const hold = holdPreparation();
        const saving = editor.saveEdit().catch(error => error); await hold.reached;
        if (change === 'account') auth.session.user = { id: 'user-B' };
        if (change === 'permission') auth.session.role = 'viewer';
        if (change === 'revision') auth.session.authorizationRevision = 2;
        if (change === 'expired') auth.session.expiresAt = '2000-01-01T00:00:00Z';
        hold.release(); expect(await saving).toBeInstanceOf(Error);
        expect((await a.db.messages.get('message'))?.data).toMatchObject({ content: 'A' });
        expect(message.value.content).toBe('A');
    });

    it.each(['switch', 'return'] as const)('refuses a save after its workspace changes (%s)', async transition => {
        const a = await fixture('A'); const b = await fixture('B');
        setActiveWorkspaceDb(a.id);
        const { editor, message } = edit();
        const get = a.db.messages.get.bind(a.db.messages);
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const reached = new Promise<void>(resolve => { entered = resolve; });
        vi.spyOn(a.db.messages, 'get').mockImplementationOnce(((key: string) => get(key).then(row => {
            entered(); return Dexie.Promise.resolve(gate).then(() => row);
        })) as typeof a.db.messages.get);
        const saving = editor.saveEdit().catch(error => error);
        await reached;
        setActiveWorkspaceDb(b.id);
        if (transition === 'return') setActiveWorkspaceDb(a.id);
        release(); await saving;
        expect((await b.db.messages.get('message'))?.data).toMatchObject({ content: 'B' });
        expect((await a.db.messages.get('message'))?.data).toMatchObject({ content: 'A' });
        expect(message.value.content).toBe('A');
    });

    it('merges edited content into fresh metadata after asynchronous preparation', async () => {
        const a = await fixture('A'); setActiveWorkspaceDb(a.id);
        const { editor } = edit(); const hold = holdPreparation();
        const saving = editor.saveEdit(); await hold.reached;
        await a.db.messages.update('message', { data: { content: 'A', plugin: 'new metadata' }, clock: 8 });
        hold.release(); expect(await saving).toBe('saved');
        expect((await a.db.messages.get('message'))?.data).toEqual({ content: 'edited', edit_id: expect.any(String), plugin: 'new metadata' });
        expect((await a.db.messages.get('message'))?.clock).toBeGreaterThan(8);
    });

    it.each(['message deleted', 'message missing', 'thread deleted', 'thread missing'] as const)('does not resurrect data when %s during preparation', async failure => {
        const a = await fixture('A'); setActiveWorkspaceDb(a.id);
        const { editor, message } = edit(); const hold = holdPreparation();
        const saving = editor.saveEdit().catch(error => error); await hold.reached;
        if (failure === 'message deleted') await a.db.messages.update('message', { deleted: true });
        if (failure === 'message missing') await a.db.messages.delete('message');
        if (failure === 'thread deleted') await a.db.threads.update('thread', { deleted: true });
        if (failure === 'thread missing') await a.db.threads.delete('thread');
        hold.release(); expect(await saving).toBeInstanceOf(Error);
        const row = await a.db.messages.get('message');
        expect(row?.data).not.toMatchObject({ content: 'edited' });
        if (failure === 'message deleted') expect(row?.deleted).toBe(true);
        if (failure === 'message missing') expect(row).toBeUndefined();
        expect(message.value.content).toBe('A');
    });

    it('does not publish a completed edit into a replacement presentation row', async () => {
        const a = await fixture('A'); setActiveWorkspaceDb(a.id);
        const { editor, message } = edit(); const hold = holdPreparation();
        const old = message.value;
        const saving = editor.saveEdit().catch(error => error); await hold.reached;
        message.value = { id: 'other', content: 'other' };
        hold.release(); await saving;
        expect(message.value.content).toBe('other');
        expect(old.content).toBe('A');
    });
});

describe('independent message edits', () => {
    function open(content = 'A', report?: (error: unknown) => void) {
        const scope = effectScope();
        const editor = scope.run(() => useMessageEditing({ id: 'message', thread_id: 'thread', content }, undefined, report))!;
        editor.beginEdit();
        return { scope, editor };
    }

    async function abortSave(db: Or3DB, editor: ReturnType<typeof useMessageEditing>) {
        const abort = vi.fn((_changes: unknown, _key: unknown, _old: unknown, tx: Transaction) => {
            tx.idbtrans.abort();
        });
        db.messages.hook('updating', abort);
        try {
            await expect(editor.saveEdit()).rejects.toBeTruthy();
            expect(abort).toHaveBeenCalledOnce();
            expect(editor.editing.value).toBe(true);
        } finally {
            db.messages.hook('updating').unsubscribe(abort);
        }
    }

    it('recovers after an aborted save, peer typing and cancellation, and a second abort', async () => {
        const { id, db } = await fixture('A');
        setActiveWorkspaceDb(id);
        const initial = await db.messages.get('message');
        const first = open();
        const peer = open();
        first.editor.draft.value = 'correction';
        await abortSave(db, first.editor);
        first.scope.stop();
        peer.editor.draft.value = 'tentative';
        peer.editor.cancelEdit();
        peer.scope.stop();
        const retry = open();
        expect(retry.editor.draft.value).toBe('correction');
        await abortSave(db, retry.editor);
        retry.scope.stop();
        expect(await db.messages.get('message')).toEqual(initial);
        const recovered = open();
        expect(recovered.editor.draft.value).toBe('correction');
        expect(await recovered.editor.saveEdit()).toBe('saved');
        recovered.scope.stop();
        expect((await db.messages.get('message'))?.data).toMatchObject({ content: 'correction' });
    });

    it('keeps a still-open pane’s correction when a later pane edits and cancels', async () => {
        const { id, db } = await fixture('A');
        setActiveWorkspaceDb(id);
        const first = open();
        first.editor.draft.value = 'correction';
        await abortSave(db, first.editor);

        const later = open();
        later.editor.draft.value = 'tentative';
        later.editor.cancelEdit();
        later.scope.stop();
        first.scope.stop();

        const recovered = open();
        expect(recovered.editor.draft.value).toBe('correction');
        recovered.editor.cancelEdit();
        recovered.scope.stop();
    });

    it('offers both drafts through Edit and requires review after the first save', async () => {
        const { id, db } = await fixture('A');
        setActiveWorkspaceDb(id);
        const first = open();
        const peer = open();
        first.editor.draft.value = 'one';
        peer.editor.draft.value = 'two';
        await db.messages.get('message');
        first.scope.stop();
        peer.scope.stop();

        const recovered = open();
        const saved = recovered.editor.draft.value;
        expect(['one', 'two']).toContain(saved);
        expect(await recovered.editor.saveEdit()).toBe('saved');
        recovered.scope.stop();
        const remaining = open(saved);
        expect(remaining.editor.draft.value).toBe(saved === 'one' ? 'two' : 'one');
        await expect(remaining.editor.saveEdit()).rejects.toMatchObject({ code: 'ERR_STALE_MESSAGE_EDIT' });
        expect(remaining.editor.conflict.value?.content).toBe(saved);
        expect((await db.messages.get('message'))?.data).toMatchObject({ content: saved });
        remaining.editor.confirmVersion();
        await abortSave(db, remaining.editor);
        remaining.scope.stop();
        const last = open(saved);
        expect(last.editor.draft.value).toBe(remaining.editor.draft.value);
        expect(await last.editor.saveEdit()).toBe('saved');
        last.scope.stop();
    });

    it('forks two edits resumed from the same legacy snapshot', async () => {
        const { id, db } = await fixture('A');
        setActiveWorkspaceDb(id);
        const key = 'or3:message-edit:v1:' + JSON.stringify([null, db.name, 'thread', 'message']);
        const raw = JSON.stringify({ text: 'older', original: 'A' });
        localStorage.setItem(key, raw);
        const first = open();
        const peer = open();
        expect(first.editor.draft.value).toBe('older');
        expect(peer.editor.draft.value).toBe('older');
        expect(localStorage.getItem(key)).toBe(raw);
        await db.messages.get('message');
        expect(localStorage.getItem(key)).toContain('older');
        first.editor.draft.value = 'keep';
        peer.editor.draft.value = 'discard';
        peer.editor.cancelEdit();
        first.scope.stop();
        peer.scope.stop();
        const recovered = open();
        expect(recovered.editor.draft.value).toBe('keep');
        recovered.editor.cancelEdit();
        recovered.scope.stop();
        expect(localStorage.getItem(key)).toBeNull();
    });

    it.each(['save', 'cancel', 'peer changed', 'legacy'])('resolves a shared baseline refresh on %s', async mode => {
        const { id, db } = await fixture('A');
        setActiveWorkspaceDb(id);
        const legacy = 'or3:message-edit:v1:' + JSON.stringify([null, db.name, 'thread', 'message']);
        if (mode === 'legacy') {
            localStorage.setItem(legacy, JSON.stringify({ text: 'first attempt', original: 'A' }));
        } else {
            const seed = open();
            seed.editor.draft.value = 'first attempt';
            seed.scope.stop(); // Leave before the initial revision read completes.
        }
        await db.messages.get('message');
        const peer = open();
        const writer = open();
        await db.messages.get('message');
        expect(peer.editor.draft.value).toBe('first attempt');
        expect(writer.editor.draft.value).toBe('first attempt');
        if (mode === 'peer changed') peer.editor.draft.value = 'still pending';
        peer.scope.stop();

        if (mode === 'cancel') writer.editor.cancelEdit();
        else {
            writer.editor.draft.value = 'revised';
            expect(await writer.editor.saveEdit()).toBe('saved');
        }
        writer.scope.stop();
        const stored = mode === 'cancel' ? 'A' : 'revised';
        expect((await db.messages.get('message'))?.data).toMatchObject({ content: stored });
        const fresh = open(stored);
        expect(fresh.editor.draft.value).toBe(mode === 'peer changed' ? 'still pending' : stored);
        expect(localStorage.getItem(legacy)).toBeNull();
        fresh.editor.cancelEdit();
        fresh.scope.stop();
    });

    it('preserves a peer refresh with identical text but a different revision', async () => {
        const { id, db } = await fixture('A');
        setActiveWorkspaceDb(id);
        const key = 'or3:message-edit:v1:' + JSON.stringify([null, db.name, 'thread', 'message']);
        const draft = { text: 'same correction', original: 'A' };
        localStorage.setItem(key, JSON.stringify(draft));
        const reader = open();
        const newer = JSON.stringify({ ...draft, baseline: { clock: 2, updated_at: 1, thread_id: 'thread', content: 'A' } });
        localStorage.setItem(key, newer);
        await db.messages.get('message');
        reader.editor.cancelEdit();
        reader.scope.stop();
        expect(localStorage.getItem(key)).toBe(newer);
        localStorage.removeItem(key);
    });

    it('keeps a peer draft when its thread is discovered after typing', async () => {
        const { id, db } = await fixture('A');
        setActiveWorkspaceDb(id);
        const first = open();
        first.editor.draft.value = 'correction';
        await db.messages.get('message');
        first.scope.stop();
        const peer = useMessageEditing({ id: 'message', content: 'A' });
        peer.beginEdit();
        peer.draft.value = 'early typing';
        await db.messages.get('message');
        expect(peer.draft.value).toBe('early typing');
        peer.cancelEdit();
        const recovered = open();
        expect(recovered.editor.draft.value).toBe('correction');
        recovered.editor.cancelEdit();
        recovered.scope.stop();
    });

    it('reports quota failure once and keeps the recovered copy and unload guard', async () => {
        const { id, db } = await fixture('A');
        setActiveWorkspaceDb(id);
        const first = open();
        first.editor.draft.value = 'recoverable';
        await db.messages.get('message');
        first.scope.stop();
        const report = vi.fn();
        const retry = open('A', report);
        const quota = new DOMException('Full', 'QuotaExceededError');
        const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw quota; });
        retry.editor.draft.value = 'new';
        retry.editor.draft.value = 'newer';
        expect(report).toHaveBeenCalledExactlyOnceWith(quota);
        expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
        await abortSave(db, retry.editor);
        expect(retry.editor.draft.value).toBe('newer');
        retry.scope.stop();
        writes.mockRestore();
        const recovered = open();
        expect(recovered.editor.draft.value).toBe('recoverable');
        recovered.editor.cancelEdit();
        recovered.scope.stop();
    });
});
