<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { useObjectUrl } from '@vueuse/core';
import { clearReceipt, isActive, readReceipt, unsavedFile, withActiveJob } from './recovery';
import MediaPreview from './MediaPreview.vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { liveQuery } from 'dexie';
import { useToolCardChatBridge } from '~/composables/chat/tool-card-chat-bridge';
import { readPortableWorkspaceFile } from '~/composables/plugins/portable-workspace-files';
import { getActiveWorkspaceId, subscribeActiveWorkspaceDb } from '~/db/client';
import { getFileBlob } from '~/db/files';
import { captureWorkspaceOperation } from '~/utils/chat/workspace-access';
import { resultRecord } from '~/utils/chat/portable-result-card';
import { mediaType } from '~~/shared/or-media/provider';
import { generate, receiptKey } from './transport';

const props = defineProps<{ card: ToolCardContext }>();
const bridge = useToolCardChatBridge();
const kind = computed(() => props.card.tool === 'generate_video' ? 'video' : 'image');
const preview = shallowRef<{ blob: Blob; filename: string }>();
const error = ref('');
const recovering = ref(false);
const stale = ref(false);
const recovered = ref('');
const controller = new AbortController();
onScopeDispose(subscribeActiveWorkspaceDb(() => { stale.value = true; controller.abort(); }));
onScopeDispose(() => controller.abort());
function cardScope(timeout?: AbortSignal) {
    const { messageId, callId, signal } = props.card;
    const threadId = bridge?.threadId.value;
    if (!threadId || stale.value) return null;
    try {
        return captureWorkspaceOperation({ workspaceId: getActiveWorkspaceId() ?? 'local',
            subject: null, threadId, messageId, requestId: callId, callId,
            abortSignal: AbortSignal.any(timeout ? [controller.signal, signal, timeout] : [controller.signal, signal]) });
    } catch { return null; }
}
const origin = computed(() => cardScope());
const jobKey = computed(() => origin.value && receiptKey(origin.value, props.card.messageId, props.card.callId));
const unsaved = computed(() => origin.value && jobKey.value ? unsavedFile(origin.value, jobKey.value) : undefined);
const download = useObjectUrl(unsaved);
const retryToken = computed(() => {
    const result = resultRecord(props.card.result);
    return result.workspaceId === origin.value?.workspaceId && result.kind === 'video' &&
        typeof result.recovery === 'string' && result.recovery && Number(result.expires) > Date.now()
        ? result.recovery : undefined;
});
const pending = computed(() => kind.value === 'video' && jobKey.value && !isActive(jobKey.value) &&
    (readReceipt(jobKey.value) || retryToken.value));
const fileId = computed(() => {
    const result = resultRecord(props.card.result);
    const state = resultRecord(props.card.state);
    // setState publishes an optimistic update before its database write finishes.
    const recovery = !recovering.value && kind.value === 'video' && (!state.workspaceId || state.workspaceId === origin.value?.workspaceId)
        ? state.recoveredFileId : undefined;
    const id = recovered.value || (result.workspaceId === origin.value?.workspaceId && result.kind === kind.value
        ? result.fileId : recovery);
    return typeof id === 'string' && id.startsWith('workspace-file-') ? id : '';
});

watch([origin, fileId, () => props.card.status], ([scope, id], _, cleanup) => {
    preview.value = undefined;
    error.value = '';
    if (!scope) return;
    if (!id) return;
    let revision = 0;
    const clear = () => { ++revision; preview.value = undefined; };
    const sub = liveQuery(() => readPortableWorkspaceFile(scope, id)).subscribe({
        async next(file) {
            clear();
            const current = revision;
            try {
                if (!file) throw new Error();
                const blob = await getFileBlob(file.hash, scope.db);
                if (!blob) throw new Error();
                const type = mediaType(kind.value, new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
                scope.assertCurrent();
                if (revision !== current) return;
                preview.value = { filename: file.name, blob: blob.slice(0, blob.size, type) };
                error.value = '';
            } catch { if (revision === current) error.value = 'This file is unavailable.'; }
        },
        error() { clear(); error.value = 'This file is unavailable.'; },
    });
    cleanup(() => { sub.unsubscribe(); clear(); });
}, { immediate: true });

async function recover() {
    const scope = cardScope(AbortSignal.timeout(900_000));
    const key = jobKey.value;
    if (!scope || !key || recovering.value) return;
    recovering.value = true;
    error.value = '';
    try {
        await withActiveJob(key, async () => {
            const receipt = readReceipt(key);
            const model = receipt?.model ?? resultRecord(props.card.result).model;
            const { videos } = await import('~~/shared/or-media/videos');
            const { saveMedia } = await import('./runtime');
            const blob = await generate(videos, {}, {}, scope, key, receipt ? true : retryToken.value ?? true);
            const id = await saveMedia(scope, blob, key);
            const saved = await props.card.setState({ recoveredFileId: id, model: model ?? '', workspaceId: scope.workspaceId });
            scope.assertCurrent('write');
            if (!saved.ok) {
                error.value = 'Video saved in Files. Could not update this reply.';
                return;
            }
            recovered.value = id;
            clearReceipt(key);
        });
    } catch {
        error.value = readReceipt(key) || retryToken.value ? 'Could not retrieve this video. Check your connection and try again.'
            : 'This video job failed or expired.';
    }
    finally { recovering.value = false; }
}
</script>

<template>
    <div class="not-prose flex flex-col items-center gap-2 py-3 text-sm">
        <MediaPreview v-if="preview && origin" v-bind="preview" :kind="kind"
            :model="String(resultRecord(card.result).model || resultRecord(card.state).model || '')" :scope="origin" />
        <template v-else-if="unsaved">
            <p role="alert">Not saved in Files. Download now before leaving this page.</p>
            <UButton :href="download" :download="unsaved.name" size="sm">Download unsaved {{ kind }}</UButton>
        </template>
        <UButton v-else-if="pending || recovering" size="sm" variant="outline" color="neutral" :loading="recovering" @click="recover">
            Retrieve existing video
        </UButton>
        <p v-else-if="!error && !fileId && resultRecord(card.result).recovery" role="status" class="text-muted">
            Video recovery expired. Check Files before generating again.
        </p>
        <p v-else-if="!error" role="status" class="text-muted">
            {{ fileId ? 'Loading preview…' : card.status === 'running' ? 'Generating ' + kind + '…' : card.error || 'Media unavailable.' }}
        </p>
        <p v-if="error" role="alert" class="text-error">{{ error }}</p>
    </div>
</template>
