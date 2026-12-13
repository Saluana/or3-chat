import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setActiveWorkspaceDb, evictWorkspaceDb, type Or3DB } from '~/db/client';
import { createDocumentInDb, DocumentConflictError, getDocumentInDb, hardDeleteDocumentInDb, listDocuments, updateDocumentInDb } from '~/db/documents';
import { loadDocument, useDocumentState } from '~/composables/documents/useDocumentsStore';
import { prepareDocumentRevision, pruneDocumentRevisions, listCompleteDocumentRevisions } from '~/db/document-revisions';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';

let db: Or3DB;
let workspace: string;
let hooks: ReturnType<typeof createTypedHookEngine>;
const content = (text: string) => ({ type: 'doc' as const, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

beforeEach(async () => {
    vi.stubGlobal('Blob', NodeBlob);
    workspace = `editor-audit-${crypto.randomUUID()}`;
    db = setActiveWorkspaceDb(workspace);
    await db.open();
    hooks = createTypedHookEngine(createHookEngine());
    setHookEngine(hooks);
});
afterEach(async () => {
    hooks.removeAllCallbacks();
    setHookEngine(null);
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspace);
    await Dexie.delete(db.name);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('lists readable documents when another document cannot be read', async () => {
    const readable = await createDocumentInDb(db, { title: 'Readable', content: content('Fine') });
    const broken = await createDocumentInDb(db, { title: 'Broken', content: content('Lost?') });
    await db.posts.update(broken.id, { content: '{not json' });
    expect((await listDocuments()).map((doc) => doc.id)).toEqual([readable.id]);
    await expect(getDocumentInDb(db, broken.id)).rejects.toThrow(/cannot be read/);
    expect((await db.posts.get(broken.id))?.content).toBe('{not json');
});

it('refuses permanent deletion when a newer document edit commits during its hook', async () => {
    const document = await createDocumentInDb(db, { title: 'Keep this work', content: content('Original') });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    hooks.addAction('db.documents.delete:action:hard:before', async () => { entered(); await gate; });
    const deletion = hardDeleteDocumentInDb(db, document.id);
    await started;
    await updateDocumentInDb(db, document.id, { content: content('New edit in another pane') });
    release();
    await expect(deletion).rejects.toBeInstanceOf(DocumentConflictError);
    expect((await getDocumentInDb(db, document.id))?.content).toEqual(content('New edit in another pane'));
});

it('never deletes an unrelated post named by a malformed revision', async () => {
    const victim = await createDocumentInDb(db, { title: 'Unrelated document', content: content('Keep me') });
    const seed = await prepareDocumentRevision({ documentId: 'owner', title: 'Owner', content: content('Checkpoint'), source: 'manual' });
    await db.posts.bulkPut(seed.rows);
    const victimRow = (await db.posts.get(victim.id))!;
    await db.posts.delete(victim.id);
    const targetId = 'manifest-20:chunk:0';
    await db.posts.put({ ...victimRow, id: targetId });
    const row = seed.rows.at(-1)!;
    const now = Math.floor(Date.now() / 1000);
    await db.posts.bulkPut(Array.from({ length: 21 }, (_, i) => {
        const id = `manifest-${String(i).padStart(2, '0')}`;
        return { ...row, id, content: JSON.stringify({ ...seed.manifest, revisionId: id, createdAt: i === 20 ? now - 8 * 86400 : now - i, chunkIds: [`${id}:chunk:0`] }) };
    }));
    await pruneDocumentRevisions('owner', db);
    expect(await db.posts.get(targetId)).toMatchObject({ title: 'Unrelated document' });
    expect(await db.posts.get('manifest-20')).toBeUndefined();
});

it('preserves the last complete checkpoint when newer chunks are missing', async () => {
    const seed = await prepareDocumentRevision({ documentId: 'owner', title: 'Recoverable', content: content('Last usable checkpoint'), source: 'manual' });
    const now = Math.floor(Date.now() / 1000);
    seed.manifest.createdAt = now - 30;
    seed.rows.at(-1)!.content = JSON.stringify(seed.manifest);
    await db.posts.bulkPut(seed.rows);
    expect(await listCompleteDocumentRevisions('owner', db)).toHaveLength(1);
    const row = seed.rows.at(-1)!;
    await db.posts.bulkPut(Array.from({ length: 20 }, (_, i) => {
        const id = `incomplete-${i}`;
        return { ...row, id, content: JSON.stringify({ ...seed.manifest, revisionId: id, createdAt: now - i, chunkIds: [`${id}:chunk:0`] }) };
    }));
    await pruneDocumentRevisions('owner', db);
    expect(await listCompleteDocumentRevisions('owner', db)).toHaveLength(1);
    expect(await db.posts.get(seed.manifest.revisionId)).toBeDefined();
});

it.each(['create', 'update'] as const)('derives image ownership after %s content hooks run', async mode => {
    const image = { type: 'doc' as const, content: [{ type: 'or3Image', attrs: { hash: 'sha256:example' } }] };
    if (mode === 'create') hooks.addFilter('db.documents.create:filter:input', entity => ({ ...entity, content: JSON.stringify(image) }));
    else hooks.addFilter('db.documents.update:filter:input', payload => ({ ...payload, updated: { ...payload.updated, content: JSON.stringify(image) } }));
    const created = await createDocumentInDb(db, { title: 'Filtered image', content: content('Input') });
    if (mode === 'update') await updateDocumentInDb(db, created.id, { content: content('Updated input') });
    const row = await db.posts.get(created.id);
    expect(row?.content).toContain('sha256:example');
    expect(JSON.parse(row!.file_hashes!)).toEqual(['sha256:example']);
});

it('exposes a retryable load error when IndexedDB reading fails', async () => {
    vi.spyOn(db.posts, 'get').mockRejectedValueOnce(new Error('Synthetic read failure'));
    await loadDocument('failed-load', db);
    expect(useDocumentState('failed-load', db).status).toBe('error');
    expect(useDocumentState('failed-load', db).lastError).toBeInstanceOf(Error);
});

it('refuses malformed persisted JSON without replacing the raw content', async () => {
    const created = await createDocumentInDb(db, { title: 'Damaged', content: content('Original') });
    await db.posts.update(created.id, { content: '{truncated' });
    await expect(getDocumentInDb(db, created.id)).rejects.toThrow();
    expect((await db.posts.get(created.id))?.content).toBe('{truncated');
});

it('suspends pruning when gzip support is missing even with readable identity history', async () => {
    const old = await prepareDocumentRevision({ documentId: 'gzip', title: 'Old', content: content('long '.repeat(500)), source: 'manual' });
    expect(old.manifest.encoding).toBe('gzip-base64url');
    old.manifest.createdAt = 1;
    old.rows.at(-1)!.content = JSON.stringify(old.manifest);
    vi.stubGlobal('CompressionStream', undefined);
    const current = await prepareDocumentRevision({ documentId: 'gzip', title: 'New', content: content('short'), source: 'manual' });
    await db.posts.bulkPut([...old.rows, ...current.rows]);
    vi.stubGlobal('DecompressionStream', undefined);
    expect(await pruneDocumentRevisions('gzip', db)).toEqual({ removed: 0, overBudget: true });
    expect(await db.posts.get(old.manifest.revisionId)).toBeDefined();
    expect(await db.posts.get(old.manifest.chunkIds[0]!)).toBeDefined();
});

it('suspends destructive pruning after a transient chunk read failure', async () => {
    const seed = await prepareDocumentRevision({ documentId: 'io', title: 'Old', content: content('original'), source: 'manual' });
    await db.posts.bulkPut(seed.rows);
    vi.spyOn(db.posts, 'bulkGet').mockRejectedValueOnce(new Error('temporary read failure'));
    expect(await pruneDocumentRevisions('io', db)).toEqual({ removed: 0, overBudget: true });
    expect(await db.posts.get(seed.manifest.revisionId)).toBeDefined();
});

it('orders same-second checkpoints by locked sequence regardless of random id', async () => {
    const { createDocumentRevision, selectRevisionIdsForRetention } = await import('../document-revisions');
    vi.spyOn(Date, 'now').mockReturnValue(2_000_000_000_000);
    const input = { documentId: 'sequence', content: content('test'), source: 'manual' as const };
    const old = (await createDocumentRevision({ ...input, title: 'First' }, db))!;
    const row = (await db.posts.get(old.revisionId))!;
    old.sequence = old.sequence! + 100;
    await db.posts.put({ ...row, content: JSON.stringify(old) });
    const latest = (await createDocumentRevision({ ...input, title: 'Second' }, db))!;
    expect(latest.createdAt).toBe(old.createdAt);
    expect(latest.sequence).toBe(old.sequence + 1);
    expect((await listCompleteDocumentRevisions('sequence', db)).map(r => r.snapshot.title)).toEqual(['Second', 'First']);
    expect([...selectRevisionIdsForRetention([{ ...old, revisionId: 'z' }, { ...latest, revisionId: 'a' }], latest.createdAt, 1)]).toEqual(['a']);
});

it('defers cleanup for an unknown codec but reclaims confirmed checksum failures', async () => {
    const input = { documentId: 'unknown', content: content('same'), source: 'manual' as const };
    const good = await prepareDocumentRevision({ ...input, title: 'Good' });
    const damaged = await prepareDocumentRevision({ ...input, title: 'Bad' });
    const future = await prepareDocumentRevision({ ...input, title: 'Future' });
    damaged.rows.at(-1)!.content = JSON.stringify({ ...damaged.manifest, createdAt: 1, titleContentHash: '0'.repeat(64) });
    future.rows.at(-1)!.content = JSON.stringify({ ...future.manifest, createdAt: 1, encoding: 'future' });
    await db.posts.bulkPut([...good.rows, ...damaged.rows, ...future.rows]);
    expect((await pruneDocumentRevisions('unknown', db)).removed).toBe(0);
    expect(await db.posts.get(future.manifest.revisionId)).toBeDefined();
    await db.posts.delete(future.manifest.revisionId);
    expect((await pruneDocumentRevisions('unknown', db)).removed).toBe(1);
    expect(await db.posts.get(damaged.manifest.revisionId)).toBeUndefined();
    expect(await db.posts.get(good.manifest.revisionId)).toBeDefined();
});
