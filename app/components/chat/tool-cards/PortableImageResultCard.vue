<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { liveQuery } from 'dexie';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { useToolCardChatBridge } from '~/composables/chat/tool-card-chat-bridge';
import { openFilesTab, useFilesExplorerReveal } from '~/composables/explorer/useExplorerReveal';
import { readPortableWorkspaceFile } from '~/composables/plugins/portable-workspace-files';
import { getPaletteHostContext } from '~/composables/search/useCommandPalette';
import { getActiveWorkspaceId, subscribeActiveWorkspaceDb } from '~/db/client';
import { getFileBlob } from '~/db/files';
import { imagePreview } from '~/utils/files/image-previews';
import { resultRecord } from '~/utils/chat/portable-result-card';
import { captureWorkspaceOperation } from '~/utils/chat/workspace-access';
import { hasSupportedRasterBlobSignature, isSupportedRasterMimeType } from '~~/shared/files/file-kind';

const props = defineProps<{ card: ToolCardContext }>();
const bridge = useToolCardChatBridge();
const reveal = useFilesExplorerReveal();
const workspaceChanged = ref(false);
onScopeDispose(subscribeActiveWorkspaceDb(() => { workspaceChanged.value = true; }));
const reference = computed(() => {
    const result = resultRecord(props.card.result);
    const output = resultRecord(result.output);
    if (workspaceChanged.value || !bridge?.threadId.value || result.workspaceId !== (getActiveWorkspaceId() ?? 'local')
        || output.kind !== 'file' || typeof output.id !== 'string' || output.id.length > 200
        || typeof output.mimeType !== 'string' || !isSupportedRasterMimeType(output.mimeType)) return null;
    return { id: output.id, workspaceId: result.workspaceId, threadId: bridge.threadId.value,
        summary: typeof result.summary === 'string' ? result.summary.slice(0, 1000) : '' };
});
const scope = shallowRef<ReturnType<typeof captureWorkspaceOperation>>();
const file = shallowRef<Awaited<ReturnType<typeof readPortableWorkspaceFile>>>(null);
const preview = ref('');
const loading = ref(false);
const opening = ref(false);
const error = ref('');
const detail = computed(() => {
    const value = file.value;
    if (!value) return '';
    const size = value.size >= 1024 ? `${(value.size / 1024).toFixed(1)} KiB` : `${value.size} B`;
    return `${value.mimeType.slice('image/'.length).toUpperCase()} · ${size}`;
});

watch(reference, (current, _, onCleanup) => {
    file.value = null;
    scope.value = undefined;
    error.value = '';
    loading.value = false;
    if (!current) return;
    try {
        const origin = captureWorkspaceOperation({
            workspaceId: current.workspaceId, threadId: current.threadId, subject: null,
            messageId: props.card.messageId, requestId: props.card.callId,
            callId: props.card.callId, abortSignal: props.card.signal,
        });
        scope.value = origin;
        loading.value = true;
        const subscription = liveQuery(() => readPortableWorkspaceFile(origin, current.id)).subscribe({
            next(value) {
                file.value = value && isSupportedRasterMimeType(value.mimeType) ? value : null;
                loading.value = false;
            },
            error() { file.value = null; loading.value = false; },
        });
        onCleanup(() => subscription.unsubscribe());
    } catch {
        loading.value = false;
    }
}, { immediate: true });

watch([() => file.value?.hash, scope], async ([hash, origin], _, onCleanup) => {
    preview.value = '';
    if (!hash || !origin || !file.value) return;
    const { mimeType } = file.value;
    let current = true;
    let url = '';
    onCleanup(() => { current = false; if (url) URL.revokeObjectURL(url); });
    try {
        const blob = await imagePreview(hash, 960, async () => {
            const original = await getFileBlob(hash, origin.db);
            if (!original || !await hasSupportedRasterBlobSignature(original, mimeType)) return;
            return original.slice(0, original.size, mimeType);
        }, { db: origin.db, current: () => current });
        if (!blob) return;
        origin.assertCurrent();
        if (current) preview.value = url = URL.createObjectURL(blob);
    } catch {
        // The catalog entry can still be opened while its original is unavailable.
    }
});

async function openInFiles() {
    const origin = scope.value;
    const id = file.value?.id;
    if (!origin || !id || opening.value) return;
    opening.value = true;
    error.value = '';
    try {
        const host = getPaletteHostContext();
        if (!host || !await readPortableWorkspaceFile(origin, id)) throw new Error();
        const result = await openFilesTab(host);
        origin.assertCurrent();
        if (!result.ok) throw new Error();
        reveal.value = { itemId: id, generation: origin.generation };
    } catch {
        error.value = 'Could not open this image in Files.';
    } finally { opening.value = false; }
}
</script>

<template>
    <div class="max-w-xl space-y-2">
        <p v-if="loading" class="text-sm text-muted" role="status">Loading image…</p>
        <template v-else-if="file">
            <img v-if="preview" :src="preview" :alt="file.name" class="max-h-72 w-full rounded object-contain object-left" @error="preview = ''" />
            <p class="break-words text-sm font-semibold">{{ file.name }}</p>
            <p class="break-words text-xs text-muted">{{ detail }}<template v-if="reference?.summary"> · {{ reference.summary }}</template></p>
            <UButton size="sm" variant="outline" color="neutral" :loading="opening" @click="openInFiles">Open in Files</UButton>
            <p v-if="error" class="text-sm text-error" role="alert">{{ error }}</p>
        </template>
        <p v-else class="text-sm text-muted">Image unavailable.</p>
    </div>
</template>
