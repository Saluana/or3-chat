import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceOperationScope } from '../workspace-access';
import { readVisibleWorkspaceProjectEntries } from '../workspace-projects';

const db = new Dexie('workspace-project-members');
db.version(1).stores({ projects: 'id', threads: 'id,project_id', posts: 'id', file_meta: 'hash' });
afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete();
});

async function fixture(data: unknown) {
    await db.open();
    const base = { id: 'p', name: 'Project', data, created_at: 1, updated_at: 1, clock: 1, deleted: false };
    await db.table('projects').put(base);
    const assertCurrent = vi.fn();
    const scope: WorkspaceOperationScope = {
        db: db as WorkspaceOperationScope['db'], assertCurrent,
        workspaceId: 'local', generation: 1, subject: null,
        signal: new AbortController().signal, writable: false,
    };
    const gets = vi.spyOn(scope.db.threads, 'get');
    return { read: () => readVisibleWorkspaceProjectEntries(scope, base), gets, assertCurrent };
}

it('keeps pointer order, appends indexed chats and only fetches absent IDs', async () => {
    const { read, gets } = await fixture([
        'z:1', { kind: 'doc', id: 'z:1' }, 'legacy', 'z:1', { kind: 'file', id: 'file' },
        'deleted', 'trashed', 'broken', 'foreign', 'missing', { kind: 'extension', id: 'ignored' },
        { kind: 'file', id: 'removed' }, { kind: 'doc', id: 'file' },
    ]);
    await db.table('threads').bulkPut([
        { id: 'a', project_id: 'p' }, { id: 'z:1', project_id: 'p' },
        { id: 'legacy', project_id: null }, { id: 'foreign', project_id: 'other' },
        { id: 'deleted', project_id: 'p', deleted: true },
        { id: 'trashed', project_id: 'p', meta: { 'or3.workspace-item': { version: 1, trashed_at: 1 } } },
        { id: 'broken', project_id: 'p', meta: '{' },
    ]);
    await db.table('posts').bulkPut([
        { id: 'z:1', postType: 'doc' },
        { id: 'file', postType: 'or3:file', file_hashes: '["ok"]' },
        { id: 'removed', postType: 'or3:file', file_hashes: '["gone"]' },
    ]);
    await db.table('file_meta').bulkPut([{ hash: 'ok' }, { hash: 'gone', deleted: true }]);

    expect(await read()).toEqual([
        { kind: 'chat', id: 'z:1' }, { kind: 'document', id: 'z:1' },
        { kind: 'chat', id: 'legacy' }, { kind: 'file', id: 'file' }, { kind: 'chat', id: 'a' },
    ]);
    expect(gets.mock.calls).toEqual([['legacy'], ['foreign'], ['missing']]);
});

it('rechecks membership on every read, including moves and legacy-only projects', async () => {
    const { read, gets } = await fixture(['chat']);
    const threads = db.table('threads');
    await threads.put({ id: 'chat', project_id: 'p' });
    expect(await read()).toEqual([{ kind: 'chat', id: 'chat' }]);
    expect(gets).not.toHaveBeenCalled();
    await threads.update('chat', { project_id: 'other' });
    expect(await read()).toEqual([]);
    await threads.update('chat', { project_id: null });
    expect(await read()).toEqual([{ kind: 'chat', id: 'chat' }]);
    expect(gets.mock.calls).toEqual([['chat'], ['chat']]);
});

it('rejects a changed workspace after the index read and a stale project', async () => {
    const { read, assertCurrent } = await fixture([]);
    assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => {})
        .mockImplementationOnce(() => { throw new Error('Workspace changed'); });
    await expect(read()).rejects.toThrow('Workspace changed');
    await db.table('projects').update('p', { clock: 2 });
    await expect(read()).rejects.toThrow('This project changed');
});
