import { computed, shallowRef } from 'vue';
import { retryLiveQuery } from '~/utils/db/live-query-retry';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import type { UnifiedSidebarItem } from '~/types/sidebar';
import {
    pinKey,
    readPinEntries,
    resolvePinnedItems,
    setPinned,
    type PinEntry,
    type PinKind,
} from '~/utils/sidebar/pins';

// One live query serves every sidebar row, the pinned list and the tab menu.
const entries = shallowRef<readonly PinEntry[]>([]);
const items = shallowRef<readonly UnifiedSidebarItem[]>([]);
const pinnedKeys = computed(() => new Set(entries.value.map((entry) => pinKey(entry.kind, entry.id))));
let subscription: { unsubscribe(): void } | undefined;
const readFailed = shallowRef(false);
// True once the active workspace's pins have been read (or failed) at least
// once, so lists that exclude pinned rows can wait for the first answer.
const loaded = shallowRef(false);
let started = false;
let token = 0;

function subscribe(): void {
    readFailed.value = false;
    subscription?.unsubscribe();
    const mine = ++token;
    const db = getDb();
    const generation = getWorkspaceGeneration();
    subscription = retryLiveQuery(async () => {
        const live = await readPinEntries(db);
        return { live, resolved: live.length ? await resolvePinnedItems(db, live) : [] };
    }, db, () => mine === token && db === getDb() && generation === getWorkspaceGeneration()).subscribe({
        next: ({ live, resolved }) => {
            loaded.value = true;
            if (!live.length && !entries.value.length) return;
            entries.value = live;
            items.value = resolved;
        },
        error: err => {
            loaded.value = true;
            readFailed.value = true;
            console.warn('[sidebar] Pinned items read failed', err instanceof Error ? err.name : undefined);
        },
    });
}

function start(): void {
    if (started || typeof window === 'undefined') return;
    started = true;
    subscribe();
    subscribeActiveWorkspaceDb(() => {
        entries.value = [];
        items.value = [];
        loaded.value = false;
        subscribe();
    });
}

/** Pinned chats and documents of the active workspace, and the pin/unpin action. */
export function usePinnedItems() {
    start();

    async function toggle(kind: PinKind, id: string, pinned = !pinnedKeys.value.has(pinKey(kind, id))): Promise<void> {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        await setPinned(db, kind, id, pinned, {
            isValid: () => db === getDb() && generation === getWorkspaceGeneration(),
        });
    }

    return {
        /** Pinned rows that still exist, most recently pinned first. */
        items, readFailed, retry: subscribe,
        /** The active workspace's pins have answered at least once. */
        loaded,
        isPinned: (kind: PinKind, id: string) => pinnedKeys.value.has(pinKey(kind, id)),
        toggle,
    };
}
