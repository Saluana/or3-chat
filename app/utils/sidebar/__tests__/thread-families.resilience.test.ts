import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Or3DB } from '~/db/client';
import type { Thread } from '~/db/schema';
import { createFamilyFallback, latestFamilyCompaction, readFamilyMembers, readFamilyPage } from '../thread-families';

let db: Or3DB;
const thread = (id: string, overrides: Partial<Thread> = {}): Thread => ({
    id, title: 'Match', status: 'ready', created_at: 1, updated_at: 1, deleted: false,
    pinned: true, forked: false, clock: 1, ...overrides,
});
const rejectIndex = (): never => { throw new DOMException('Index unavailable', 'DataError'); };

beforeEach(async () => {
    db = new Or3DB('families-resilience-' + crypto.randomUUID());
    await db.open();
});
afterEach(async () => { vi.restoreAllMocks(); await db.delete(); });

it.each(['first', 'continuation'])('recovers a rejected %s activity page across multiple chunks', async page => {
    await db.threads.bulkAdd(Array.from({ length: 214 }, (_, i) => thread('chat-' + i, {
        updated_at: Math.floor(i / 5), created_at: i % 2,
    })));
    await db.threads.put(thread('missing-key', { updated_at: 999 }));
    await db.threads.update('missing-key', { created_at: undefined });
    const scan = vi.spyOn(db.threads, 'each');
    const read = () => readFamilyPage(db, { type: 'thread', filter: {}, limit: 211 });
    const expected = await read();
    expect(expected.items).toHaveLength(211);
    expect(expected.hasMore).toBe(true);
    expect(scan).not.toHaveBeenCalled();

    if (page === 'first') vi.spyOn(db.threads, 'orderBy').mockImplementationOnce(rejectIndex);
    else vi.spyOn(db.WhereClause.prototype, 'below').mockImplementationOnce(rejectIndex);
    expect(await read()).toEqual(expected);
    expect(scan).toHaveBeenCalledTimes(1);
});

it.each(['cursor', 'hydration'])('keeps chats and matching documents together after a large catalog %s failure', async failure => {
    await db.threads.add(thread('chat', { updated_at: 200 }));
    await db.posts.bulkAdd(Array.from({ length: 110 }, (_, i) => ({
        id: 'doc-' + i, title: i < 6 ? 'Match' : 'Other', postType: 'doc', content: '{}',
        updated_at: i < 6 ? 1 : 100, created_at: i, clock: 1, deleted: i === 5,
    })));
    const reads = vi.fn(row => row);
    db.posts.hook('reading', reads);
    const read = () => readFamilyPage(db, { type: 'all', limit: 3, filter: { query: 'Match' } });
    const expected = await read();
    expect(expected.items.map(item => item.id)).toEqual(['chat', 'doc-4', 'doc-3']);
    expect(reads).toHaveBeenCalledTimes(5);

    reads.mockClear();
    if (failure === 'cursor') vi.spyOn(IDBIndex.prototype, 'openKeyCursor').mockImplementation(rejectIndex);
    else vi.spyOn(db.posts, 'bulkGet').mockRejectedValueOnce(new Error('bulk read'));
    expect(await read()).toEqual(expected);
    expect(reads).toHaveBeenCalledTimes(110);
});

it('keeps ambiguous legacy owners out of a project after a multi-range failure', async () => {
    await db.threads.bulkAdd([thread('legacy'), thread('shared'), thread('explicit', { project_id: 'p' })]);
    const project = { id: 'p', name: 'Project', created_at: 1, updated_at: 1, clock: 1, deleted: false };
    await db.projects.bulkAdd([
        { ...project, data: ['legacy', 'shared'] },
        { ...project, id: 'q', data: ['shared'] },
    ]);
    const scan = vi.spyOn(db.projects, 'toArray');
    const read = () => readFamilyPage(db, { type: 'thread', filter: { projectId: 'p' }, limit: 5 });
    const expected = await read();
    expect(expected.items.map(row => row.id)).toEqual(['legacy', 'explicit']);
    expect(scan).not.toHaveBeenCalled();

    vi.spyOn(db.WhereClause.prototype, 'anyOf').mockImplementationOnce(rejectIndex);
    expect(await read()).toEqual(expected);
    expect(scan).toHaveBeenCalledTimes(1);
});

async function seedFamily() {
    const branch = { root_thread_id: 'root', parent_thread_id: 'root', branch_mode: 'compacted' } as const;
    await db.threads.bulkAdd([
        thread('root'), thread('indexed', { ...branch, updated_at: 10, created_at: 4 }),
        thread('latest', { ...branch, title: 'No hit', created_at: 5 }),
        thread('legacy', { parent_thread_id: 'indexed', updated_at: 6, created_at: 3, branch_mode: 'compacted' }),
        thread('unpinned', { ...branch, pinned: false, updated_at: 11, created_at: 6 }),
        thread('deleted', { ...branch, deleted: true, updated_at: 12, created_at: 7 }),
        thread('wrong-root', { ...branch, parent_thread_id: 'other', updated_at: 13, created_at: 8 }),
        thread('other'),
    ]);
}

async function readFamily() {
    const filter = { pinned: true, query: 'Match' };
    const fallback = createFamilyFallback(db, filter);
    return {
        page: await readFamilyMembers(db, 'root', 2, filter, fallback),
        full: await readFamilyMembers(db, 'root', 10, filter, fallback),
        latest: await latestFamilyCompaction(db, 'root', filter, fallback),
    };
}

it('recovers after a full page of filtered compactions without repeating earlier members', async () => {
    await seedFamily();
    await db.threads.bulkAdd(Array.from({ length: 50 }, (_, index) => thread('hidden-' + index, {
        parent_thread_id: 'root', root_thread_id: 'root', branch_mode: 'compacted',
        updated_at: 100 + index, created_at: 100 + index, pinned: false,
    })));
    const where = vi.spyOn(db.threads, 'where');
    const rootReads = () => where.mock.calls.filter(([field]) => String(field) === 'root_thread_id');
    const expected = await readFamily();
    expect(expected.latest).toBe('latest');
    expect(rootReads()).toHaveLength(1); // Shared legacy membership query only.

    where.mockClear();
    const between = db.WhereClause.prototype.between;
    const fault = vi.spyOn(db.WhereClause.prototype, 'between').mockImplementation(function (this: typeof db.WhereClause.prototype, ...args) {
        const upper = args[1];
        if (Array.isArray(upper) && upper.length === 4) rejectIndex();
        return between.apply(this, args);
    });
    expect(await readFamily()).toEqual(expected);
    expect(fault).toHaveBeenCalledTimes(6);
    expect(rootReads()).toHaveLength(4);
});

it.each(['root keys', 'parent keys', 'parent range', 'compound', 'compound and root'])(
    'preserves family membership and latest compaction after failure of %s', async failure => {
        await seedFamily();
        const activity = vi.spyOn(db.threads, 'orderBy');
        const getAll = IDBIndex.prototype.getAll;
        const values = vi.spyOn(IDBIndex.prototype, 'getAll');
        const rootReads = () => values.mock.contexts.filter(index => index instanceof IDBIndex && index.name === 'root_thread_id');
        const expected = await readFamily();
        expect(expected.page.members.map(row => row.id)).toEqual(['indexed', 'legacy']);
        expect(expected.page.hasMore).toBe(true);
        expect(expected.full.members.map(row => row.id)).toEqual(['indexed', 'legacy', 'root']);
        expect(expected.full.hasMore).toBe(false);
        expect(expected.latest).toBe('latest');
        expect(activity).not.toHaveBeenCalled();
        expect(rootReads()).toHaveLength(0);

        if (failure === 'root keys') {
            vi.spyOn(db.Collection.prototype, 'primaryKeys').mockImplementationOnce(rejectIndex);
        } else if (failure === 'parent keys') {
            vi.spyOn(IDBIndex.prototype, 'openKeyCursor').mockImplementation(rejectIndex);
        } else if (failure === 'parent range') {
            vi.spyOn(db.WhereClause.prototype, 'anyOf').mockImplementationOnce(rejectIndex);
        } else {
            vi.spyOn(db.WhereClause.prototype, 'between').mockImplementation(rejectIndex);
            if (failure === 'compound and root') {
                values.mockImplementation(function (this: IDBIndex, ...args) {
                    if (this.name === 'root_thread_id') rejectIndex();
                    return getAll.apply(this, args);
                });
            }
        }
        expect(await readFamily()).toEqual(expected);
        if (failure.startsWith('compound')) expect(rootReads()).toHaveLength(3);
        if (failure === 'compound') expect(activity).not.toHaveBeenCalled();
        else expect(activity).toHaveBeenCalledWith('[updated_at+created_at+id]');
    }
);

it('resolves mixed legacy memberships once per snapshot and follows parent links over stale roots', async () => {
    const project = { id: 'p', name: 'Project', created_at: 1, updated_at: 1, clock: 1, deleted: false };
    await db.threads.bulkAdd([
        thread('local'), thread('shared'), thread('gone', { deleted: true }),
        thread('foreign', { project_id: 'q', title: 'Private' }),
        thread('explicit', { project_id: 'p' }),
        thread('branch', { parent_thread_id: 'foreign', root_thread_id: 'local', updated_at: 2 }),
    ]);
    await db.projects.bulkAdd([
        { ...project, data: JSON.stringify([
            ' local ', { id: 'local', kind: ' CHAT ' }, 'branch', 'shared', 'missing', 'gone',
            'foreign', 'explicit', null, 7, { id: 4 }, { kind: 'plugin', id: 'shared' },
        ]) },
        { ...project, id: 'q', data: ['shared', 'shared', 'explicit', { kind: 'doc', id: 'local' }] },
        { ...project, id: 'deleted', deleted: true, data: ['local', 'branch'] },
    ]);
    const read = () => readFamilyPage(db, { type: 'thread', filter: { projectId: 'p' }, limit: 10 });
    const { items } = await read();
    expect(items.map(item => item.id)).toEqual(['branch', 'local', 'explicit']);
    expect(items[0]).toMatchObject({ title: 'Match', family: { rootId: 'foreign', originalId: undefined } });

    await db.projects.update('q', { data: ['local'] });
    expect((await read()).items.map(item => item.id)).toEqual(['branch', 'shared', 'explicit']);
});

it('only parses malformed owner data during fallback when a live unassigned chat needs it', async () => {
    const project = { id: 'p', name: 'Project', created_at: 1, updated_at: 1, clock: 1, deleted: false };
    await db.projects.bulkAdd([{ ...project, data: ['chat'] }, { ...project, id: 'q', data: '{' }]);
    await db.threads.add(thread('chat', { project_id: 'p' }));
    const read = () => readFamilyPage(db, { type: 'thread', filter: { projectId: 'p' }, limit: 5 });
    const index = vi.spyOn(db.projects, 'where').mockImplementation(rejectIndex);
    expect((await read()).items.map(item => item.id)).toEqual(['chat']);
    expect(index).not.toHaveBeenCalled();
    await db.threads.update('chat', { project_id: null });
    await expect(read()).rejects.toThrow(SyntaxError);
    expect(index).toHaveBeenCalledExactlyOnceWith('chat_ids');
});

it('queries owners only for live unassigned chats and skips the lookup for explicit membership', async () => {
    await db.threads.bulkAdd([
        thread('explicit', { project_id: 'p' }), thread('foreign', { project_id: 'q' }),
        thread('gone', { deleted: true }), thread('candidate', { project_id: 'p' }),
    ]);
    await db.projects.add({
        id: 'p', name: 'Project', created_at: 1, updated_at: 1, clock: 1, deleted: false,
        data: ['explicit', 'foreign', 'missing', 'gone', 'candidate', ' candidate '],
    });
    const index = vi.spyOn(db.projects, 'where');
    const scan = vi.spyOn(db.projects, 'toArray');
    const ranges = vi.spyOn(db.WhereClause.prototype, 'anyOf');
    const read = () => readFamilyPage(db, { type: 'thread', filter: { projectId: 'p' }, limit: 5 });
    const explicit = await read();
    expect(explicit.items.map(item => item.id)).toEqual(['explicit', 'candidate']);
    expect(index).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();

    await db.threads.update('candidate', { project_id: null });
    ranges.mockClear();
    expect((await read()).items.map(item => item.id)).toEqual(['explicit', 'candidate']);
    expect(index).toHaveBeenCalledExactlyOnceWith('chat_ids');
    expect(ranges).toHaveBeenNthCalledWith(1, ['candidate']);
    expect(scan).not.toHaveBeenCalled();
});
