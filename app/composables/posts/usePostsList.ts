import { ref, computed, onScopeDispose, getCurrentScope } from 'vue';
import { liveQuery, type Subscription } from 'dexie';
import { getDb } from '~/db/client';
import { privateCacheEpoch, subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import type { Post } from '~/db/schema';
import { isInternalPostType } from '~~/shared/posts/visibility';

export interface UsePostsListOptions {
    /** Maximum number of posts to return */
    limit?: number;
    /** Sort order (default: updated_at descending) */
    sort?: 'updated_at' | 'created_at';
    /** Sort direction (default: 'desc') */
    sortDir?: 'asc' | 'desc';
}

export interface PostData extends Omit<Post, 'meta'> {
    meta?: unknown;
}

/**
 * Parse meta field from string to object/array when it contains JSON.
 * Returns parsed value or original if not parseable.
 */
function parseMeta(meta: unknown): unknown {
    if (typeof meta !== 'string') return meta;
    if (!meta) return meta;
    try {
        return JSON.parse(meta);
    } catch {
        return meta; // Return as-is if not valid JSON
    }
}

/**
 * Reactive composable for listing posts by type with live Dexie query.
 * Automatically filters soft-deleted posts and sorts by updated_at descending.
 */
export function usePostsList(
    postType: string,
    opts: UsePostsListOptions = {}
) {
    if (!process.client || isInternalPostType(postType)) {
        // SSR-safe no-op
        return {
            items: computed(() => [] as PostData[]),
            loading: ref(false),
            error: ref<Error | null>(null),
            refresh: () => Promise.resolve(),
        };
    }

    const { limit, sort = 'updated_at', sortDir = 'desc' } = opts;

    const items = ref<PostData[]>([]);
    const loading = ref(true);
    const error = ref<Error | null>(null);

    let subscription: Subscription | null = null;
    let revision = 0;
    let active = true;

    // Create live query
    const observable = liveQuery(async () => {
        try {
            const sortField = sort === 'created_at' ? 'created_at' : 'updated_at';
            const ordered = sortDir === 'asc'
                ? getDb().posts.orderBy(sortField)
                : getDb().posts.orderBy(sortField).reverse();

            let query = ordered.filter(
                (p) => p.postType === postType && !p.deleted
            );

            if (limit && limit > 0) {
                query = query.limit(limit);
            }

            const sliced = await query.toArray();

            // Parse meta for each post
            return sliced.map((p): PostData => ({
                ...p,
                meta: parseMeta(p.meta),
            }));
        } catch (e) {
            console.error('[usePostsList] Query failed:', e);
            throw e;
        }
    });

    // A fresh subscription executes immediately, even with no pending writes.
    function refresh() {
        if (!active) return;
        const request = ++revision;
        subscription?.unsubscribe();
        error.value = null;
        subscription = observable.subscribe({
            next: (result) => {
                if (request !== revision) return;
                items.value = result;
                loading.value = false;
                error.value = null;
            },
            error: (err) => {
                if (request !== revision) return;
                console.error('[usePostsList] Subscription error:', err);
                error.value = err instanceof Error ? err : new Error(String(err));
                loading.value = false;
            },
        });
    }
    refresh();

    // Cleanup on component unmount
    if (getCurrentScope()) {
        let epoch = privateCacheEpoch();
        const stop = subscribePrivateCacheReset(() => {
            revision++;
            subscription?.unsubscribe();
            subscription = null;
            items.value = [];
            error.value = null;
            // Logout can retain the database for offline mode. Do not
            // subscribe again until the active workspace DB changes.
            const reset = epoch !== privateCacheEpoch();
            epoch = privateCacheEpoch();
            active = !reset;
            loading.value = active;
            if (active) refresh();
        });
        onScopeDispose(() => {
            active = false;
            revision++;
            stop();
            subscription?.unsubscribe();
            subscription = null;
        });
    }

    return {
        items: computed(() => items.value),
        loading: computed(() => loading.value),
        error: computed(() => error.value),
        refresh,
    };
}
