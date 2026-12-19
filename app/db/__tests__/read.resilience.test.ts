import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { evictWorkspaceDb, setActiveWorkspaceDb, type Or3DB } from '../client';
import { dbRead } from '../read';
import { dbRequired } from '../dbTry';
import { messagesByThread } from '../messages';
import { reportError } from '~/utils/errors';

const filter = vi.hoisted(() => vi.fn(async (_name: string, value: unknown) => value));
vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({ applyFilters: filter, doAction: vi.fn(async () => {}) }) }));
const lost = () => new DOMException('Connection to Indexed Database server lost', 'UnknownError');
const tags = { op: 'read', entity: 'messages', action: 'byThread' } as const;
let db: Or3DB;
let workspace: string;

beforeEach(async () => {
    workspace = crypto.randomUUID();
    db = setActiveWorkspaceDb(workspace);
    await db.open();
    vi.clearAllMocks();
});
afterEach(async () => {
    vi.restoreAllMocks();
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspace);
    await Dexie.delete(db.name);
});

it('recovers a suspended chat query before filtering or reporting', async () => {
    await db.messages.put({
        id: 'm', thread_id: 't', role: 'user', data: { content: 'test' }, index: 1,
        order_key: 'a', created_at: 1, updated_at: 1, deleted: false, clock: 1,
    });
    const before = db.backendDB();
    const where = vi.spyOn(db.messages, 'where').mockImplementationOnce(() => { throw lost(); });
    await expect(messagesByThread('t')).resolves.toMatchObject([{ id: 'm' }]);
    expect(where).toHaveBeenCalledTimes(2);
    expect(db.backendDB()).not.toBe(before);
    expect(filter).toHaveBeenCalledTimes(1);
    expect(reportError).not.toHaveBeenCalled();
});

it('does not close a replacement connection on a late failure from the old one', async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<number>((_, fail) => { reject = fail; });
    const read = vi.fn().mockReturnValueOnce(pending).mockImplementation(() => db.messages.count());
    const first = dbRead(db, read, tags);
    const second = vi.fn().mockRejectedValueOnce(lost()).mockImplementation(() => db.messages.count());
    await expect(dbRead(db, second, tags)).resolves.toBe(0);
    const replacement = db.backendDB();
    reject(lost());
    await expect(first).resolves.toBe(0);
    expect(db.backendDB()).toBe(replacement);
    expect(reportError).not.toHaveBeenCalled();
});

it('drops a late result from the old workspace even when the first attempt succeeded', async () => {
    let finish!: (value: number) => void;
    const pending = dbRead(db, () => new Promise<number>(resolve => { finish = resolve; }), tags);
    setActiveWorkspaceDb(null);
    setActiveWorkspaceDb(workspace);
    finish(42);
    await expect(pending).resolves.toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
});

it('discards interrupted reads even on switch away and back', async () => {
    const read = vi.fn().mockRejectedValueOnce(new DOMException('Interrupted', 'AbortError')).mockResolvedValue(42);
    const pending = dbRead(db, read, tags);
    await new Promise(resolve => setTimeout(resolve, 5));
    setActiveWorkspaceDb(null);
    setActiveWorkspaceDb(workspace);
    await expect(pending).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(reportError).not.toHaveBeenCalled();
});

it('reports persistent interruption once without closing a healthy connection', async () => {
    const before = db.backendDB();
    const read = vi.fn().mockRejectedValue(new DOMException('Interrupted', 'AbortError'));
    await expect(dbRead(db, read, tags)).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(3);
    expect(db.backendDB()).toBe(before);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith(expect.objectContaining({
        source: 'storage', code: 'ERR_DB_READ_FAILED',
    }), { toast: true });
});

it('does not replay a write, a transaction, or a non-transient error', async () => {
    const before = db.backendDB();
    const write = vi.fn().mockRejectedValue(lost());
    await expect(dbRequired(write, { op: 'write' })).rejects.toMatchObject({ name: 'UnknownError' });
    const tx = vi.fn().mockRejectedValue(lost());
    await db.transaction('r', db.messages, () => dbRead(db, tx, tags));
    const invalid = vi.fn().mockRejectedValue(new DOMException('Invalid key', 'DataError'));
    await dbRead(db, invalid, tags);
    for (const task of [write, tx, invalid]) expect(task).toHaveBeenCalledTimes(1);
    expect(db.backendDB()).toBe(before);
});

it('reports one incident when eight queries exhaust retries together', async () => {
    const read = vi.fn().mockRejectedValue(lost());
    await Promise.all(Array.from({ length: 8 }, () => dbRead(db, read, tags)));
    expect(read).toHaveBeenCalledTimes(24);
    expect(reportError).toHaveBeenCalledTimes(1);
});

it('shares a transient reopen and leaves migration recovery clear', async () => {
    const { databaseRecovery } = await import('../client');
    db.close({ disableAutoOpen: false });
    const open = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => { throw lost(); });
    await Promise.all([db.open(), db.open(), db.open()]);
    expect(open).toHaveBeenCalledTimes(2);
    expect(databaseRecovery.value).toBeNull();
    expect(db.isOpen()).toBe(true);
});

it('fences direct mutations on an inactive captured workspace and retires replaced handles permanently', async () => {
    const { getHookBridge } = await import('~/core/sync/hook-bridge');
    const { rebindWorkspaceDb } = await import('../client');
    const { setKvByName } = await import('../kv');
    getHookBridge(db).start();
    const other = crypto.randomUUID();
    setActiveWorkspaceDb(other);
    try {
        await expect(db.kv.put({ id: 'k', name: 'k', value: 'late', clock: 1,
            deleted: false, created_at: 1, updated_at: 1 })).rejects.toMatchObject({ name: 'AbortError' });
        expect(await db.kv.count()).toBe(0);
        setActiveWorkspaceDb(workspace);
        const old = db;
        db = await rebindWorkspaceDb(workspace, old);
        await expect(old.open()).rejects.toMatchObject({ name: 'AbortError' });
        await expect(setKvByName('k', 'late', old)).rejects.toBeDefined();
        expect(old.isOpen()).toBe(false);
        expect(await db.kv.count()).toBe(0);
        await setKvByName('k', 'normal', db);
        expect(await db.pending_ops.count()).toBe(1);
    } finally {
        evictWorkspaceDb(other, { force: true });
    }
});

it('resubscribes on foreground after exhaustion and unregisters the listener on disposal', async () => {
    const { retryLiveQuery } = await import('~/utils/db/live-query-retry');
    const error = vi.fn(), next = vi.fn();
    const read = vi.fn().mockRejectedValueOnce(lost()).mockResolvedValue(10);
    const sub = retryLiveQuery(read, db, () => true, []).subscribe({ next, error });
    try {
        await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
        window.dispatchEvent(new Event('pageshow'));
        await vi.waitFor(() => expect(next).toHaveBeenCalledWith(10));
    } finally { sub.unsubscribe(); }
    window.dispatchEvent(new Event('focus'));
    expect(read).toHaveBeenCalledTimes(2);
});
