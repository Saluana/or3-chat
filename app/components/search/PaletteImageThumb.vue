<template>
    <span
        ref="rootRef"
        class="or3-palette-option-icon relative flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-[var(--md-border-radius)] border border-[color:var(--md-border-color)] bg-[color:var(--md-surface-variant)]/40 text-[color:var(--md-on-surface-variant)]"
    >
        <img
            v-if="url"
            :src="url"
            :alt="alt"
            class="h-full w-full object-cover"
            draggable="false"
        />
        <UIcon v-else :name="fallbackIcon" class="h-3.5 w-3.5" />
    </span>
</template>

<script setup lang="ts">
import { policyNumber } from '~~/shared/config/operator-policy';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useThumbnailUrlCache } from '~/composables/core/useThumbnailUrlCache';
import { getFileBlob, getFileMeta } from '~/db/files';
import { allowThumbnailDownload, imagePreview } from '~/utils/files/image-previews';
import { getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { isSupportedRasterMimeType } from '~~/shared/files/file-kind';

const props = defineProps<{
    hash: string;
    alt: string;
    fallbackIcon: string;
    sizeBytes?: number | null;
}>();

/** Above this the decode/memory cost outweighs a 28px thumbnail. */
const MAX_THUMB_BYTES = policyNumber('files.previews.searchThumbnailMaxMiB', 6) * 1024 * 1024;

const cache = useThumbnailUrlCache({ graceMs: 15_000 });
const key = (hash: string) => 'palette-thumb:' + hash;
const rootRef = ref<HTMLElement | null>(null);
const url = ref<string | undefined>();

let observer: IntersectionObserver | null = null;
let retainedHash: string | null = null;
let loadToken = 0;

function tooLarge(): boolean {
    const bytes = props.sizeBytes;
    return typeof bytes === 'number' && bytes > MAX_THUMB_BYTES;
}

function releaseCurrent(): void {
    loadToken++;
    url.value = undefined;
    if (!retainedHash) return;
    cache.release(key(retainedHash));
    retainedHash = null;
    url.value = undefined;
}

async function load(hash: string): Promise<void> {
    if (retainedHash === hash) return;
    releaseCurrent();
    if (!hash) return;
    retainedHash = hash;
    const generation = getWorkspaceGeneration();
    const token = ++loadToken;
    cache.retain(key(hash));
    const state = await cache.ensure(key(hash), async (current, signal) => {
        const meta = await getFileMeta(hash).catch(() => undefined);
        if (generation !== getWorkspaceGeneration()) return null;
        if (
            !meta || meta.deleted ||
            meta.kind !== 'image' ||
            !isSupportedRasterMimeType(meta.mime_type)
        ) {
            return null;
        }
        return imagePreview(hash, 160, () => getFileBlob(hash, undefined, { localOnly: !allowThumbnailDownload(meta.size_bytes) }),
            { current, signal, savedOnly: tooLarge() || meta.size_bytes > MAX_THUMB_BYTES });
    });
    // The row may have been recycled to another image while the blob loaded.
    if (token !== loadToken || generation !== getWorkspaceGeneration() || retainedHash !== hash) return;
    url.value = state?.status === 'ready' ? state.url : undefined;
}

onMounted(() => {
    const el = rootRef.value;
    if (!el) return;
    // Thumbnails are only worth loading for rows the user can actually see.
    if (typeof IntersectionObserver === 'undefined') {
        void load(props.hash);
        return;
    }
    observer = new IntersectionObserver(
        (entries) => {
            for (const entry of entries) {
                if (entry.isIntersecting) void load(props.hash);
                else releaseCurrent();
            }
        },
        { rootMargin: '120px 0px', threshold: 0.01 }
    );
    observer.observe(el);
});

watch(
    () => props.hash,
    (hash) => {
        if (retainedHash) void load(hash);
    }
);

const stopWorkspace = subscribeActiveWorkspaceDb(() => {
    // The shared cache already cleared the previous workspace's references.
    retainedHash = null;
    releaseCurrent();
    if (observer && rootRef.value) {
        observer.disconnect();
        observer.observe(rootRef.value);
    } else {
        void load(props.hash);
    }
});

onBeforeUnmount(() => {
    stopWorkspace();
    observer?.disconnect();
    observer = null;
    releaseCurrent();
});
</script>
