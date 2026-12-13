import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { setActiveWorkspaceDb, getDb, evictWorkspaceDb } from '../client';
import { ThreadSchema, MessageSchema } from '../schema';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine, useHooks } from '~/core/hooks/useHooks';
import { softDeleteMessage, hardDeleteMessage, moveMessage, copyMessage, insertMessageAfter, normalizeThreadIndexes } from '../messages';
import { forkThread, softDeleteThread, hardDeleteThread, updateThreadSystemPrompt, upsertThread } from '../threads';

let workspace: string;
beforeEach(async () => {
    workspace = `chat-hooks-${crypto.randomUUID()}`;
    const db = setActiveWorkspaceDb(workspace); await db.open();
    setHookEngine(createTypedHookEngine(createHookEngine()));
    await db.threads.bulkPut(['source', 'target'].map(id => ThreadSchema.parse({ id, created_at: 1, updated_at: 1, clock: 1 })));
    await db.messages.bulkPut(['first', 'second'].map((id, index) => MessageSchema.parse({ id, thread_id: 'source', role: 'user',
        index: index + 1, data: { content: id }, created_at: 1, updated_at: 1, clock: 1 })));
    useHooks().addAction('db.*', async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
});
afterEach(async () => { setActiveWorkspaceDb(null); setHookEngine(null); evictWorkspaceDb(workspace); await Dexie.delete(`or3-db-${workspace}`); });

const cases = [
    ['soft message delete', async () => { await softDeleteMessage('first'); expect((await getDb().messages.get('first'))?.deleted).toBe(true); }],
    ['hard message delete', async () => { await hardDeleteMessage('first'); expect(await getDb().messages.get('first')).toBeUndefined(); }],
    ['message move', async () => { await moveMessage('first', 'target'); expect((await getDb().messages.get('first'))?.thread_id).toBe('target'); }],
    ['message copy', async () => { await copyMessage('first', 'target'); expect(await getDb().messages.where('thread_id').equals('target').count()).toBe(1); }],
    ['message insert with normalization', async () => { await insertMessageAfter('first', { id: 'inserted', thread_id: 'source', role: 'user' }); expect((await getDb().messages.get('inserted'))?.index).toBe(1500); }],
    ['message normalization', async () => { await normalizeThreadIndexes('source'); expect((await getDb().messages.get('first'))?.index).toBe(1000); }],
    ['thread upsert', async () => { const row = (await getDb().threads.get('source'))!; await upsertThread({ ...row, title: 'Changed' }); expect((await getDb().threads.get('source'))?.title).toBe('Changed'); }],
    ['soft thread delete', async () => { await softDeleteThread('source'); expect((await getDb().threads.get('source'))?.deleted).toBe(true); }],
    ['hard thread delete', async () => { await hardDeleteThread('source'); expect(await getDb().threads.get('source')).toBeUndefined(); expect(await getDb().messages.count()).toBe(0); }],
    ['thread system prompt', async () => { await updateThreadSystemPrompt('source', 'prompt'); expect((await getDb().threads.get('source'))?.system_prompt_id).toBe('prompt'); }],
] as const;
it.each(cases)('commits %s with real asynchronous plugin actions', async (_name, run) => { await run(); });

it('counts each copied attachment once per live message in both fork paths', async () => {
    const db = getDb();
    const hash = `sha256:${'f'.repeat(64)}`;
    await db.file_meta.put({ hash, kind: 'file', name: 'file', mime_type: 'text/plain', size_bytes: 1, ref_count: 2,
        created_at: 1, updated_at: 1, clock: 1, deleted: false });
    await db.messages.toCollection().modify({ file_hashes: JSON.stringify([...Array(100).fill('historical'), hash, hash]) });
    const branching = await import('../branching');
    const branch = await branching.forkThread({ sourceThreadId: 'source', anchorMessageId: 'second', mode: 'copy' });
    expect((await db.file_meta.get(hash))?.ref_count).toBe(4);
    await db.messages.update('first', { pending: true });
    await expect(forkThread('source', {}, { copyMessages: true })).rejects.toThrow(/streaming/);
    expect(await db.threads.count()).toBe(3);
    await db.messages.update('first', { deleted: true });
    const copy = await forkThread('source', {}, { copyMessages: true });
    expect(await db.messages.where('thread_id').equals(copy.id).count()).toBe(1);
    expect((await db.file_meta.get(hash))?.ref_count).toBe(5);
    await hardDeleteThread(copy.id);
    expect((await db.file_meta.get(hash))?.ref_count).toBe(4);
    await hardDeleteThread(branch.thread.id);
    expect((await db.file_meta.get(hash))?.ref_count).toBe(2);
});

it('removes only the deleted conversation from legacy project membership', async () => {
    const db = getDb();
    const retained = { kind: 'chat', id: 'target', name: 'Keep' };
    await db.projects.put({ id: 'p', name: 'Project', data: [retained, { kind: 'chat', id: 'source' }],
        created_at: 1, updated_at: 1, clock: 1, deleted: false });
    await softDeleteThread('source');
    await hardDeleteThread('source');
    expect((await db.projects.get('p'))?.data).toEqual([retained]);
    expect(await db.projects.where('chat_ids').equals('source').count()).toBe(0);
});

it.each(['branch', 'copy'])('keeps attachment bytes readable in a %s when deleting the original', async mode => {
    const db = getDb();
    const hash = `sha256:${'a'.repeat(64)}`;
    await db.file_meta.put({ hash, kind: 'file', name: 'shared.txt', mime_type: 'text/plain', size_bytes: 6,
        ref_count: 1, created_at: 1, updated_at: 1, clock: 1, deleted: false });
    await db.file_blobs.put({ hash, blob: new NodeBlob(['shared']) as Blob });
    await db.messages.update('first', { file_hashes: JSON.stringify([hash]) });
    let destination = 'target';
    if (mode === 'branch') {
        const branching = await import('../branching');
        const branch = await branching.forkThread({ sourceThreadId: 'source', anchorMessageId: 'second', mode: 'copy' });
        destination = branch.thread.id;
    } else {
        await copyMessage('first', destination);
    }
    await softDeleteThread('source');
    if (mode === 'branch') {
        await expect(hardDeleteThread('source')).rejects.toMatchObject({ name: 'ThreadHasDescendantsError' });
    } else {
        await hardDeleteThread('source');
        expect(await db.threads.get('source')).toBeUndefined();
    }
    const rows = await db.messages.where('thread_id').equals(destination).toArray();
    expect(rows.some(row => row.file_hashes === JSON.stringify([hash]))).toBe(true);
    expect((await db.file_meta.get(hash))?.ref_count).toBe(mode === 'branch' ? 2 : 1);
    expect(await (await db.file_blobs.get(hash))?.blob.text()).toBe('shared');
});
