<script setup lang="ts">
import { onBeforeUnmount, shallowReactive, watch } from 'vue';
import { getDb } from '~/db/client';
import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { getFileBlob } from '~/db/files';
import { imagePreview } from '~/utils/files/image-previews';
import { useThumbnailUrlCache } from '~/composables/core/useThumbnailUrlCache';
import type { ConnectorImage } from '~/utils/connectors/connector-result';

/** Images a connector returned. The tool saved them to this chat's files before the card appeared. */
const props = defineProps<{ images: ConnectorImage[] }>();
const cache = useThumbnailUrlCache();
const urls = shallowReactive<Record<string, string | null>>({});
const sizes = shallowReactive<Record<string, { width: number; height: number }>>({});
const retained = new Map<string, symbol>();
const key = (hash: string) => 'attachment-grid:' + hash;
let valid = true;

function release(hash: string) {
    retained.delete(hash);
    delete urls[hash];
    delete sizes[hash];
    cache.release(key(hash));
}
function invalidate() {
    valid = false;
    for (const hash of retained.keys()) release(hash);
}
const stopReset = subscribePrivateCacheReset(invalidate);
watch(() => {
    const session = getLocalWorkspaceSession();
    return JSON.stringify([session?.user?.id, session?.workspace?.id, session?.role, session?.authorizationRevision]);
}, invalidate, { flush: 'sync' });

async function resolve(hash: string) {
    const db = getDb();
    const token = Symbol();
    retained.set(hash, token);
    const current = () => retained.get(hash) === token && db === getDb();
    const id = key(hash);
    cache.retain(id);
    const cached = cache.get(id);
    if (cached?.url) {
        if (cached.width && cached.height) sizes[hash] = { width: cached.width, height: cached.height };
        urls[hash] = cached.url;
        return;
    }
    void db.file_meta?.get(hash).then(meta => {
        if (!current() || !meta?.width || !meta.height) return;
        sizes[hash] = { width: meta.width, height: meta.height };
    }).catch(() => { /* Metadata is optional for a remote preview. */ });
    const state = await cache.ensure(id, (active, signal) =>
        imagePreview(hash, 480, () => getFileBlob(hash, db), { db, current: active, signal })).catch(() => undefined);
    if (current()) urls[hash] = state?.status === 'ready' && state.url ? state.url : null;
}
function placeholder(hash: string) {
    const size = sizes[hash];
    if (!size) return { width: '320px', aspectRatio: '1' };
    const ratio = size.width / size.height;
    return { width: Math.min(size.width, 320 * ratio) + 'px', aspectRatio: String(ratio) };
}
// Release removed keys only after their previous DOM owners have left.
watch(() => props.images.map(image => image.hash), hashes => {
    if (!import.meta.client || !valid) return;
    const next = new Set(hashes);
    for (const hash of retained.keys()) if (!next.has(hash)) release(hash);
    for (const hash of next) if (!retained.has(hash)) void resolve(hash);
}, { immediate: true, flush: 'post' });
onBeforeUnmount(() => { stopReset(); invalidate(); });
</script>

<template>
    <div class="connector-images">
        <template v-for="(image, index) in images" :key="image.hash">
            <img v-if="urls[image.hash]" :style="sizes[image.hash] && { aspectRatio: 'auto ' + sizes[image.hash]!.width + ' / ' + sizes[image.hash]!.height }" :src="urls[image.hash]!" :alt="image.title || `Image ${index + 1} from the connector`"
                class="connector-image" loading="lazy" />
            <span v-else-if="urls[image.hash] === undefined" aria-hidden="true"
                class="connector-image invisible"
                :style="placeholder(image.hash)" />
            <p v-else-if="urls[image.hash] === null" class="text-xs text-(--md-on-surface-variant)">
                {{ image.title ? `${image.title} isn’t available on this device` : 'This image isn’t available on this device' }}
            </p>
        </template>
    </div>
</template>

<style scoped>
.connector-images {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-block: 0.75rem;
}
.connector-image {
    max-width: min(100%, 320px);
    max-height: 320px;
    object-fit: contain;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: var(--md-surface-container);
}
</style>
