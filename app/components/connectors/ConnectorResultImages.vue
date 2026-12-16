<script setup lang="ts">
import { onBeforeUnmount, shallowRef, watch } from 'vue';
import { getFileBlob } from '~/db/files';
import { imagePreview } from '~/utils/files/image-previews';
import { useThumbnailUrlCache } from '~/composables/core/useThumbnailUrlCache';
import type { ConnectorImage } from '~/utils/connectors/connector-result';

/** Images a connector returned. The tool saved them to this chat's files before the card appeared. */
const props = defineProps<{ images: ConnectorImage[] }>();
const cache = useThumbnailUrlCache();
const urls = shallowRef<Record<string, string | null>>({});
let retained: string[] = [];

watch(() => props.images.map(image => image.hash).join(), async (_key, _previous, onCleanup) => {
    let current = true;
    onCleanup(() => { current = false; });
    for (const hash of retained) cache.release(hash);
    retained = props.images.map(image => 'attachment-grid:' + image.hash);
    for (const hash of retained) cache.retain(hash);
    const next: Record<string, string | null> = {};
    await Promise.all(props.images.map(async ({ hash }) => {
        const state = await cache.ensure('attachment-grid:' + hash, (active, signal) =>
            imagePreview(hash, 480, () => getFileBlob(hash), { current: active, signal })).catch(() => undefined);
        next[hash] = state?.status === 'ready' && state.url ? state.url : null;
    }));
    if (current) urls.value = next;
}, { immediate: true });
onBeforeUnmount(() => { for (const hash of retained) cache.release(hash); });
</script>

<template>
    <div class="connector-images">
        <template v-for="(image, index) in images" :key="image.hash">
            <img v-if="urls[image.hash]" :src="urls[image.hash]!" :alt="image.title || `Image ${index + 1} from the connector`"
                class="connector-image" loading="lazy" />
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
