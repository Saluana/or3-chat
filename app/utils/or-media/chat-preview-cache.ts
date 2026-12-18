import { onScopeDispose, provide, watch, type InjectionKey, type Ref } from 'vue';
import { usePreviewCache } from '~/composables/core/usePreviewCache';
import { getDb } from '~/db/client';
import { subscribeFileInvalidation } from '~/db/file-cache-invalidation';
import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { captureImageOwner } from '~/utils/files/image-originals';
import type { MediaKind } from '~~/shared/or-media/types';

const posterBudget = 128 * 1024;
export type VideoPoster = { src?: string; ratio?: number };
export type CachedPreview = { blob: Blob; cachedUrl: string; poster?: VideoPoster; warm: boolean; release: () => void };

// Cache only the bytes and URL. File visibility, name and workspace access
// still come from the current card's live Files read on every remount.
export function createChatPreviewCache() {
    const cache = usePreviewCache({ maxUrls: 8, maxBytes: 32 * 1024 * 1024 });
    const posters = new WeakMap<Blob, VideoPoster>();
    async function acquire(hash: string, kind: MediaKind, source?: Blob): Promise<CachedPreview | undefined> {
        const bytes = (source?.size ?? 0) + (kind === 'video' ? posterBudget : 0);
        if (bytes > cache.options.maxBytes || (!source && !cache.peek(hash))) return;
        const lease = cache.acquireTile(hash);
        let retained = false;
        try {
            const warm = !!cache.ownedOriginal(hash);
            if (!warm && !source) return;
            const cachedUrl = await cache.ensure(hash, async () => {
                if (!source) return;
                return { url: URL.createObjectURL(source), bytes, original: source, current: captureImageOwner().current };
            });
            const blob = cache.ownedOriginal(hash);
            if (!lease.current() || !cachedUrl || !blob?.type.startsWith(kind + '/')) return;
            let poster: VideoPoster | undefined;
            if (kind === 'video') {
                poster = posters.get(blob) ?? {};
                posters.set(blob, poster);
            }
            retained = true;
            return { blob, cachedUrl, poster, warm, release: lease.release };
        } finally {
            if (!retained) lease.release();
        }
    }
    return { acquire, peek: cache.peek, drop: cache.drop, clear: cache.flushAll };
}

export const chatPreviewKey: InjectionKey<ReturnType<typeof createChatPreviewCache>> = Symbol('chatPreviews');

export function provideChatPreviews(thread: Readonly<Ref<string | null>>) {
    const cache = createChatPreviewCache();
    provide(chatPreviewKey, cache);
    watch(thread, () => cache.clear(), { flush: 'sync' });
    const stopReset = subscribePrivateCacheReset(cache.clear);
    const stopFiles = subscribeFileInvalidation((db, hashes) => {
        if (db !== getDb()) return;
        for (const hash of hashes) cache.drop(hash);
    });
    onScopeDispose(() => { stopReset(); stopFiles(); cache.clear(); });
}

// Keep one small still, never an offscreen video element or decoder.
export function rememberVideoPoster(video: HTMLVideoElement, poster: VideoPoster) {
    if (poster.src || !video.videoWidth || !video.videoHeight || video.readyState < 2) return;
    try {
        const scale = Math.min(1, 320 / Math.max(video.videoWidth, video.videoHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) return;
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const src = canvas.toDataURL('image/jpeg', 0.78);
        if (src.startsWith('data:image/jpeg') && src.length * 2 <= posterBudget) {
            poster.src = src;
            poster.ratio = video.videoWidth / video.videoHeight;
        }
    } catch { /* A poster is optional. The original video remains playable. */ }
}
