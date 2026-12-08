import { onScopeDispose, readonly, shallowRef } from 'vue';
import { createSharedComposable } from '@vueuse/core';
import { liveQuery, type Subscription } from 'dexie';
import { getDb, subscribeActiveWorkspaceDb } from '~/db/client';
import { createPrompt, parsePromptMeta } from '~/db/prompts';
import type { ShopListing } from '~~/shared/shop/view';

/** Prompts in this workspace that were copied from the Shop, by listing. */
export const usePromptCopies = createSharedComposable(() => {
    const copies = shallowRef<ReadonlyMap<string, string>>(new Map());
    let subscription: Subscription | undefined;

    function observe(): void {
        subscription?.unsubscribe();
        copies.value = new Map();
        const db = getDb();
        subscription = liveQuery(() => db.posts.where('postType').equals('prompt').and((post) => !post.deleted).toArray()).subscribe({
            next: (posts) => {
                copies.value = new Map(posts.flatMap((post) => {
                    const { shopListing } = parsePromptMeta(post.meta);
                    return shopListing ? [[shopListing, post.id] as const] : [];
                }));
            },
            error: (error: unknown) => console.warn('[shop] Could not read the saved prompts.', error),
        });
    }

    if (import.meta.client) {
        observe();
        const stop = subscribeActiveWorkspaceDb(observe);
        onScopeDispose(() => {
            stop();
            subscription?.unsubscribe();
        });
    }
    return readonly(copies);
});

/** An ordinary prompt the person can edit. Later changes to the listing never reach it. */
export function copyPrompt(listing: Pick<ShopListing, 'pluginId' | 'name'>, text: string) {
    return createPrompt({
        title: listing.name,
        shopListing: listing.pluginId,
        content: {
            type: 'doc',
            content: text.split('\n').map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
        },
    });
}
