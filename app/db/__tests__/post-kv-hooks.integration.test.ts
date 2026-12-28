import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setActiveWorkspaceDb, evictWorkspaceDb, type Or3DB } from '../client';
import { upsertPost, softDeletePost, hardDeletePost } from '../posts';
import { upsertKv, setKvByName, hardDeleteKv, hardDeleteKvByName, tombstoneKvByName } from '../kv';

const hooks = vi.hoisted(() => ({
    applyFilters: async (_name: string, entity: unknown) => entity,
    doAction: vi.fn(async (_name: string) => {}),
}));
vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => hooks }));

let db: Or3DB;
let workspace: string;
beforeEach(async () => {
    workspace = crypto.randomUUID();
    db = setActiveWorkspaceDb(workspace);
    await db.open();
    hooks.doAction.mockReset();
});
afterEach(async () => {
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspace);
    await Dexie.delete(db.name);
});

const post = { id: 'p', title: 'Post', postType: 'markdown', content: '', meta: '', created_at: 1, updated_at: 1, deleted: false, clock: 1 };

it('refuses reviewed writes when the post changed or disappeared after reading it', async () => {
    await upsertPost(post);
    const scope = { db, assertCurrent: () => {}, expectedClock: (await db.posts.get(post.id))!.clock };
    await upsertPost({ ...post, title: 'Renamed' });
    await expect(upsertPost(post, scope)).rejects.toThrow('changed');
    await expect(softDeletePost(post.id, scope)).rejects.toThrow('changed');
    expect((await db.posts.get(post.id))?.title).toBe('Renamed');
    await hardDeletePost(post.id);
    await expect(upsertPost(post, scope)).rejects.toThrow('changed');
    expect(await db.posts.get(post.id)).toBeUndefined();
});

it('runs delayed KV and post actions outside IndexedDB write transactions', async () => {
    const observed: string[] = [];
    hooks.doAction.mockImplementation(async name => {
        expect(Dexie.currentTransaction).toBeFalsy();
        await new Promise(resolve => setTimeout(resolve, 5));
        observed.push(name);
    });
    await upsertPost(post);
    await softDeletePost(post.id);
    expect(await db.posts.get(post.id)).toMatchObject({ deleted: true, clock: 3 });
    await hardDeletePost(post.id);
    expect(await db.posts.get(post.id)).toBeUndefined();
    const kv = await setKvByName('key', 'v');
    await upsertKv({ ...kv, value: 'changed' });
    await tombstoneKvByName('key', db, { ifClock: 2 });
    expect(await db.kv.get(kv.id)).toMatchObject({ deleted: true, clock: 3 });
    await hardDeleteKvByName('key');
    expect(await db.kv.get(kv.id)).toBeUndefined();
    const next = await setKvByName('next', 'value');
    await hardDeleteKv(next.id);
    expect(await db.kv.get(next.id)).toBeUndefined();
    expect(observed.filter(name => name.endsWith(':after'))).toHaveLength(9);
});

it('refuses stale deletes and rechecks revocation after asynchronous hooks', async () => {
    await db.posts.put(post);
    const kv = await setKvByName('key', 'v');
    const controller = new AbortController();
    hooks.doAction.mockImplementation(async name => {
        if (name === 'db.posts.delete:action:soft:before') await db.posts.update(post.id, { title: 'Newer' });
        if (name === 'db.kv.delete:action:hard:before') await db.kv.update(kv.id, { clock: 5 });
        if (name === 'db.kv.deleteByName:action:hard:before') controller.abort();
    });
    await expect(softDeletePost(post.id)).rejects.toThrow(/changed/);
    await expect(hardDeleteKv(kv.id)).rejects.toMatchObject({ rpcCode: 'conflict' });
    await expect(tombstoneKvByName('key', db, { signal: controller.signal })).rejects.toMatchObject({ rpcCode: 'cancelled' });
    expect(await db.posts.get(post.id)).toMatchObject({ title: 'Newer', deleted: false });
    expect(await db.kv.get(kv.id)).toMatchObject({ deleted: false, clock: 5 });
});
