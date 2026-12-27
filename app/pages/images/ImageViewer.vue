<script setup lang="ts">
import { onBeforeUnmount, reactive, watch, ref } from 'vue';
import ImagePreviewDialog from '~/components/chat/ImagePreviewDialog.vue';
import type { FileMeta } from '~/db/schema';
import { getFileBlob } from '~/db/files';
import { captureImageOwner, readImageOriginal } from '~/utils/files/image-originals';
import { getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { reportError } from '~/utils/errors';
import { useSharedPreviewCache } from '~/composables/core/usePreviewCache';
const props = defineProps<{
    modelValue: boolean;
    meta: FileMeta | null;
    trashMode?: boolean;
    /** Hide Delete where the image is owned by something else, such as a chat message. */
    hideDelete?: boolean;
}>();
const emit = defineEmits<{
    (e: 'update:modelValue', v: boolean): void;
    (e: 'afterLeave'): void;
    (e: 'download', meta: FileMeta): void;
    (e: 'copy', meta: FileMeta): void;
    (e: 'rename', meta: FileMeta): void;
    (e: 'delete', meta: FileMeta): void;
    (e: 'restore', meta: FileMeta): void;
}>();

const state = reactive<{ url?: string; failed: boolean }>({ failed: false });
const cache = useSharedPreviewCache();
const currentHash = ref<string | null>(null);
let loadToken = 0;
const stopWorkspace = subscribeActiveWorkspaceDb(() => {
    loadToken += 1;
    downgrade();
    state.url = undefined;
});
onBeforeUnmount(() => {
    loadToken += 1;
    stopWorkspace();
});

async function load() {
    const token = ++loadToken;
    const generation = getWorkspaceGeneration();
    const isCurrent = () => token === loadToken && generation === getWorkspaceGeneration();
    if (!cache) return;
    const nextMeta = props.meta;
    if (currentHash.value && currentHash.value !== nextMeta?.hash) {
        cache.releaseOwner(currentHash.value);
    }
    // Reopening (or a metadata update) for the image already on screen keeps
    // it there instead of blanking to "Loading…" while the cache answers.
    const keepShown = Boolean(nextMeta && state.url && currentHash.value === nextMeta.hash);
    if (nextMeta && currentHash.value !== nextMeta.hash) cache.retain(nextMeta.hash);
    currentHash.value = nextMeta?.hash ?? null;
    state.failed = false;
    if (!keepShown) {
        state.url = undefined;
    }
    if (!nextMeta) return;
    try {
        const url = await cache.ensure(nextMeta.hash, async () => {
            const owner = captureImageOwner();
            const blob = await readImageOriginal(nextMeta.hash, () => getFileBlob(nextMeta.hash), owner);
            if (!blob) throw new Error('blob missing');
            const url = URL.createObjectURL(blob);
            return { url, bytes: blob.size, original: blob, current: owner.current };
        });
        if (isCurrent() && url && props.modelValue && props.meta?.hash === nextMeta.hash) {
            state.url = url;
        }
    } catch (error) {
        if (!isCurrent()) return;
        state.failed = true;
        reportError(error, {
            code: 'ERR_DB_READ_FAILED',
            message: `Couldn't load "${nextMeta.name || 'image'}" preview.`,
            silent: true,
            tags: {
                domain: 'images',
                action: 'viewer-load',
                hash: nextMeta.hash,
            },
        });
    }
}

function downgrade() {
    if (!cache || !currentHash.value) return;
    cache.releaseOwner(currentHash.value);
    currentHash.value = null;
}

onBeforeUnmount(() => {
    downgrade();
    state.url = undefined;
});

function clearClosedPreview() {
    if (props.modelValue) return;
    downgrade();
    state.url = undefined;
    emit('afterLeave');
}

watch(
    [() => props.meta?.hash, () => props.modelValue],
    ([, open]) => {
        if (open) void load();
        else loadToken += 1;
    },
    { immediate: true }
);
</script>

<template>
    <ImagePreviewDialog
        v-bind="state"
        :model-value="modelValue"
        :meta="meta"
        :trash-mode="trashMode"
        :hide-delete="hideDelete"
        @update:model-value="emit('update:modelValue', $event)"
        @after-leave="clearClosedPreview"
        @download="meta && emit('download', meta)"
        @copy="meta && emit('copy', meta)"
        @delete="meta && emit('delete', meta)"
        @restore="meta && emit('restore', meta)"
    />
</template>
