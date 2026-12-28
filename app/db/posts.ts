/**
 * @module app/db/posts
 *
 * Purpose:
 * CRUD helpers for posts stored in the local database.
 *
 * Responsibilities:
 * - Validate and persist post rows
 * - Emit hook events for post lifecycle operations
 *
 * Non-responsibilities:
 * - Rendering or formatting post content
 * - Handling document or prompt specific logic
 */
import { getDb, type Or3DB } from './client';

import { dbRequired } from './dbTry';
import { dbRead } from './read';
import { useHooks } from '../core/hooks/useHooks';
import { nowSec, parseOrThrow, nextClock, getWriteTxTableNames } from './util';
import {
    PostSchema,
    PostCreateSchema,
    type Post,
    type PostCreate,
} from './schema';
import type { PostEntity } from '../core/hooks/hook-types';

interface PostWriteScope { readonly db: Or3DB; assertCurrent(): void; expectedClock?: number }
import { changeFileRefRows, notifyFileRefChanges, type FileRefNotification } from './files';
import { parseFileHashes } from './files-util';
import { isInternalPostType } from '~~/shared/posts/visibility';
export { INTERNAL_POST_TYPES } from '~~/shared/posts/visibility';

/** Prepared plugin records and their captured sync operations share one local commit.
 * This provides local atomicity only; remote record delivery is still LWW.
 */
export async function commitPreparedPostBatch(input: {
    db: ReturnType<typeof getDb>;
    assertCurrent: () => void;
    expected: { id: string; content: string | null };
    expectedRecords?: { id: string; content: string | null }[];
    posts: Post[];
    immutableIds: string[];
}): Promise<void> {
    input.assertCurrent();
    if (input.posts.length > 515 || new Set(input.posts.map(p => p.id)).size !== input.posts.length) {
        throw new Error('POST_BATCH_LIMIT: Invalid prepared batch.');
    }
    const hooks = useHooks();
    const prepared: Post[] = [];
    for (const post of input.posts) {
        const filtered = await hooks.applyFilters('db.posts.upsert:filter:input', structuredClone(post));
        const value = PostSchema.parse(filtered);
        if (value.id !== post.id || value.postType !== post.postType || value.content !== post.content || value.file_hashes !== post.file_hashes) {
            throw new Error('POST_BATCH_FILTER: A host filter changed an immutable prepared payload.');
        }
        if (new TextEncoder().encode(JSON.stringify(value)).length > 192 * 1024) throw new Error('POST_BATCH_SIZE: Split this document into smaller parts.');
        prepared.push(value);
        await hooks.doAction('db.posts.upsert:action:before', { entity: toPostEntity(value), tableName: 'posts' });
    }
    const immutable = new Set(input.immutableIds);
    const referenceChanges: FileRefNotification[] = [];
    await input.db.transaction('rw', getWriteTxTableNames(input.db, ['posts', 'file_meta']), async () => {
        input.assertCurrent();
        for (const expected of [input.expected, ...(input.expectedRecords ?? [])]) {
            const head = await input.db.posts.get(expected.id);
            if ((head?.content ?? null) !== expected.content || head?.deleted) throw new Error('STALE_REVISION: The project changed. Reload or preserve a copy.');
        }
        for (const value of prepared) {
            const previous = await input.db.posts.get(value.id);
            if (previous && immutable.has(value.id)) throw new Error('IMMUTABLE_RECORD: This content version already exists.');
            const oldHashes = new Set(parseFileHashes(previous?.file_hashes));
            const newHashes = new Set(parseFileHashes(value.file_hashes));
            for (const hash of newHashes) if (!oldHashes.has(hash)) {
                const meta = await input.db.file_meta.get(hash);
                if (!meta || meta.deleted) throw new Error(`MISSING_FILE: ${hash}`);
                const changed = await changeFileRefRows(hash, 1, input.db);
                if (changed) referenceChanges.push(changed.notification);
            }
            for (const hash of oldHashes) if (!newHashes.has(hash)) {
                const changed = await changeFileRefRows(hash, -1, input.db);
                if (changed) referenceChanges.push(changed.notification);
            }
            await input.db.posts.put({ ...value, clock: nextClock(previous?.clock ?? value.clock) });
        }
        input.assertCurrent();
    });
    await notifyFileRefChanges(referenceChanges);
    // A notification failure cannot turn a committed transaction into a failed save.
    for (const post of prepared) {
        try { await hooks.doAction('db.posts.upsert:action:after', { entity: toPostEntity(post), tableName: 'posts' }); }
        catch (error) { console.warn('[posts] Prepared batch committed; after-commit notification failed', error); }
    }
}

function isPublicPost(post: Post): boolean {
    return !isInternalPostType(post.postType);
}

// Convert Post schema type to PostEntity for hooks (where applicable)
function toPostEntity(post: Post): PostEntity {
    return {
        id: post.id,
        title: post.title,
        body: undefined, // Post schema doesn't have body
        created_at: post.created_at,
        updated_at: post.updated_at,
    };
}

// Normalize meta to stored string form (JSON) regardless of input shape
// Rejects unserialisable objects by returning undefined
function normalizeMeta(meta: unknown): string | null | undefined {
    if (meta === null) return null; // keep null as-is
    if (meta === undefined) return undefined; // preserve undefined (omit column)
    if (typeof meta === 'string') return meta; // assume already JSON or raw string

    // Reject functions, symbols, and other non-serializable types
    if (typeof meta === 'function' || typeof meta === 'symbol') {
        console.warn(
            '[posts] Meta contains non-serializable type, dropping value'
        );
        return undefined;
    }

    try {
        const serialized = JSON.stringify(meta);
        // Verify it round-trips to catch edge cases
        JSON.parse(serialized);
        return serialized;
    } catch (e) {
        console.warn('[posts] Failed to serialize meta, dropping value:', e);
        return undefined; // fallback: drop invalid meta
    }
}

/**
 * Purpose:
 * Create a post row in the local database.
 *
 * Behavior:
 * Applies filters, normalizes input, validates schemas, and writes to Dexie.
 *
 * Constraints:
 * - Throws on validation errors.
 *
 * Non-Goals:
 * - Does not attach files or metadata beyond the post schema.
 */
export async function createPost(input: PostCreate, scope?: PostWriteScope): Promise<Post> {
    const db = scope?.db ?? getDb();
    scope?.assertCurrent();
    const hooks = useHooks();
    const filtered: unknown = await hooks.applyFilters(
        'db.posts.create:filter:input',
        input
    );
    // Ensure title present & trimmed early (schema will enforce non-empty)
    const mutable = filtered as Record<string, unknown>;
    if (typeof mutable.title === 'string') {
        mutable.title = mutable.title.trim();
    }
    if (mutable.meta !== undefined) {
        mutable.meta = normalizeMeta(mutable.meta);
    }
    const prepared = parseOrThrow(PostCreateSchema, filtered);
    const value = parseOrThrow(PostSchema, prepared);
    const next = { ...value, clock: nextClock(value.clock) };
    await hooks.doAction('db.posts.create:action:before', {
        entity: toPostEntity(next),
        tableName: 'posts',
    });
    scope?.assertCurrent();
    await db.transaction('rw', getWriteTxTableNames(db, 'posts'), async () => {
        await dbRequired(
            () => { scope?.assertCurrent(); return db.posts.put(next); },
            { op: 'write', entity: 'posts', action: 'create' }
        );
    });
    await hooks.doAction('db.posts.create:action:after', {
        entity: toPostEntity(next),
        tableName: 'posts',
    });
    scope?.assertCurrent();
    return next;
}

/**
 * Purpose:
 * Upsert a post row with updated clocks.
 *
 * Behavior:
 * Validates the post, updates clock values, and writes to Dexie.
 *
 * Constraints:
 * - Requires a fully shaped `Post` value.
 *
 * Non-Goals:
 * - Does not merge partial updates.
 */
export async function upsertPost(value: Post, scope?: PostWriteScope): Promise<void> {
    const db = scope?.db ?? getDb();
    scope?.assertCurrent();
    const hooks = useHooks();
    const filtered: unknown = await hooks.applyFilters(
        'db.posts.upsert:filter:input',
        value
    );
    const mutable = filtered as Record<string, unknown>;
    if (typeof mutable.title === 'string') {
        mutable.title = mutable.title.trim();
    }
    if (mutable.meta !== undefined) {
        mutable.meta = normalizeMeta(mutable.meta);
    }
    scope?.assertCurrent();
    const validated = parseOrThrow(PostSchema, filtered);
    await hooks.doAction('db.posts.upsert:action:before', {
        entity: toPostEntity(validated),
        tableName: 'posts',
    });
    const saved = await db.transaction('rw', getWriteTxTableNames(db, 'posts'), async () => {
        scope?.assertCurrent();
        const existing = await dbRequired(() => db.posts.get(validated.id), {
            op: 'read',
            entity: 'posts',
            action: 'get',
        });
        if (scope?.expectedClock !== undefined &&
            (!existing || existing.deleted || existing.clock !== scope.expectedClock))
            throw Error('This post changed while you were editing it.');
        const next = {
            ...validated,
            clock: nextClock(existing?.clock ?? validated.clock),
        };
        await dbRequired(
            () => { scope?.assertCurrent(); return db.posts.put(next); },
            { op: 'write', entity: 'posts', action: 'upsert' }
        );
        return next;
    });
    await hooks.doAction('db.posts.upsert:action:after', {
        entity: toPostEntity(saved),
        tableName: 'posts',
    });
}

/**
 * Purpose:
 * Fetch a post by id with hook filtering.
 *
 * Behavior:
 * Reads the row and applies output filters.
 *
 * Constraints:
 * - Returns undefined when missing or filtered out.
 *
 * Non-Goals:
 * - Does not parse content beyond stored string.
 */
export function getPost(id: string) {
    const hooks = useHooks();
    return dbRead(getDb(), db => db.posts.get(id), {
        op: 'read',
        entity: 'posts',
        action: 'get',
    }).then((res) =>
        res && !isInternalPostType(res.postType)
            ? hooks.applyFilters('db.posts.get:filter:output', res)
            : undefined
    );
}

/**
 * Purpose:
 * List all posts.
 *
 * Behavior:
 * Reads the full posts table and applies output filters.
 *
 * Constraints:
 * - Intended for small data sets.
 *
 * Non-Goals:
 * - Does not support pagination.
 */
export function allPosts() {
    const hooks = useHooks();
    return dbRead(getDb(), db => db.posts.filter(isPublicPost).toArray(), {
        op: 'read',
        entity: 'posts',
        action: 'all',
    }).then((res) =>
        res ? hooks.applyFilters('db.posts.all:filter:output', res) : []
    );
}

/**
 * Purpose:
 * Search posts by title substring.
 *
 * Behavior:
 * Performs a case-insensitive substring match and applies output filters.
 *
 * Constraints:
 * - Uses in-memory filtering.
 *
 * Non-Goals:
 * - Does not provide full-text search.
 */
export function searchPosts(term: string) {
    const q = term.toLowerCase();
    const hooks = useHooks();
    return dbRead(
        getDb(),
        db =>
            db.posts
                .filter(
                    (p) =>
                        isPublicPost(p) && p.title.toLowerCase().includes(q)
                )
                .toArray(),
        { op: 'read', entity: 'posts', action: 'search' }
    ).then((res) =>
        res ? hooks.applyFilters('db.posts.search:filter:output', res) : []
    );
}

/**
 * Purpose:
 * Soft delete a post by marking it deleted.
 *
 * Behavior:
 * Updates the deleted flag and timestamps with hook emission.
 *
 * Constraints:
 * - No-op if the post does not exist.
 *
 * Non-Goals:
 * - Does not remove the row permanently.
 */
export async function softDeletePost(id: string, scope?: PostWriteScope): Promise<void> {
    const db = scope?.db ?? getDb();
    scope?.assertCurrent();
    const hooks = useHooks();
    const existing = await dbRequired(() => db.posts.get(id), { op: 'read', entity: 'posts', action: 'get' });
    if (!existing || existing.deleted) return;
    if (scope?.expectedClock !== undefined && existing.clock !== scope.expectedClock)
        throw Error('Post changed before deletion.');
    const payload = { entity: toPostEntity(existing), id, tableName: 'posts' };
    await hooks.doAction('db.posts.delete:action:soft:before', payload);
    await db.transaction('rw', getWriteTxTableNames(db, 'posts', { includeTombstones: true }), async () => {
        if (JSON.stringify(await db.posts.get(id)) !== JSON.stringify(existing))
            throw new Error('Post changed before deletion.');
        scope?.assertCurrent();
        await db.posts.put({ ...existing, deleted: true, updated_at: nowSec(), clock: nextClock(existing.clock) });
    });
    await hooks.doAction('db.posts.delete:action:soft:after', payload);
}

/**
 * Purpose:
 * Hard delete a post row by id.
 *
 * Behavior:
 * Deletes the row and emits delete hooks.
 *
 * Constraints:
 * - No-op if the post does not exist.
 *
 * Non-Goals:
 * - Does not clean up related data.
 */
export async function hardDeletePost(id: string): Promise<void> {
    const hooks = useHooks();
    const db = getDb();
    const existing = await dbRequired(() => db.posts.get(id), { op: 'read', entity: 'posts', action: 'get' });
    if (!existing) return;
    const payload = { entity: toPostEntity(existing), id, tableName: 'posts' };
    await hooks.doAction('db.posts.delete:action:hard:before', payload);
    await db.transaction('rw', getWriteTxTableNames(db, 'posts', { includeTombstones: true }), async () => {
        if (JSON.stringify(await db.posts.get(id)) !== JSON.stringify(existing))
            throw new Error('Post changed before deletion.');
        await db.posts.delete(id);
    });
    await hooks.doAction('db.posts.delete:action:hard:after', payload);
}
