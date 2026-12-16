<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { useObjectUrl } from '@vueuse/core';
import { clearReceipt, isActive, readReceipt, unsavedFile, withActiveJob } from './recovery';
import MediaLoading from './MediaLoading.vue';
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
const fileId = computed(() => {
    const result = resultRecord(props.card.result);
    const state = resultRecord(props.card.state);
    // setState publishes an optimistic update before its database write finishes.
    const recovery = !recovering.value && kind.value === 'video' && (!state.workspaceId || state.workspaceId === origin.value?.workspaceId)
        ? state.recoveredFileId : undefined;
    const saved = result.workspaceId === origin.value?.workspaceId && result.kind === kind.value
        ? result.fileId : undefined;
    const id = recovered.value || saved || recovery;
    return typeof id === 'string' && id.startsWith('workspace-file-') ? id : '';
});
const pending = computed(() => !fileId.value && kind.value === 'video' && jobKey.value && !isActive(jobKey.value) &&
    (readReceipt(jobKey.value) || retryToken.value));

const args = computed(() => resultRecord(props.card.args));
const model = computed(() => String(resultRecord(props.card.result).model || resultRecord(props.card.state).model || args.value.model || ''));
const ready = ref(false);
const retry = ref(0);
const delayed = ref(false);
watch([() => props.card.status, fileId, ready, retry], ([status, , shown], _, cleanup) => {
    delayed.value = false;
    if (status !== 'complete' || shown) return;
    const timer = setTimeout(() => { delayed.value = true; }, 20000);
    cleanup(() => clearTimeout(timer));
}, { immediate: true });

watch([origin, fileId, retry], ([scope, id], _, cleanup) => {
    ready.value = false;
    preview.value = undefined;
    error.value = '';
    if (!scope) return;
    if (!id) return;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
        clearTimeout(timer);
        ++revision;
        ready.value = false;
        preview.value = undefined;
    };
    // The tool result, Files entry and original can arrive separately.
    const load = async (hash: string, name: string, current: number, attempt = 0) => {
        try {
            const blob = await getFileBlob(hash, scope.db);
            if (revision !== current) return;
            if (!blob) {
                if (attempt < 3) timer = setTimeout(() => void load(hash, name, current, attempt + 1), 1000 * 2 ** attempt);
                return;
            }
            const type = mediaType(kind.value, new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
            scope.assertCurrent();
            if (revision !== current) return;
            preview.value = { filename: name, blob: blob.slice(0, blob.size, type) };
            error.value = '';
        } catch {
            if (revision === current) error.value = 'Could not load the saved preview.';
        }
    };
    const sub = liveQuery(() => readPortableWorkspaceFile(scope, id)).subscribe({
        next(file) {
            clear();
            if (file) void load(file.hash, file.name, revision);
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
    <div class="not-prose relative flex w-full flex-col items-center gap-2 py-3 text-sm">
        <template v-if="unsaved">
            <p role="alert">Not saved in Files. Download now before leaving this page.</p>
            <UButton :href="download" :download="unsaved.name" size="sm">Download unsaved {{ kind }}</UButton>
        </template>
        <UButton v-else-if="(!fileId && pending) || recovering" size="sm" variant="outline" color="neutral" :loading="recovering" @click="recover">
            Retrieve existing video
        </UButton>
        <p v-else-if="!error && !fileId && resultRecord(card.result).recovery" role="status" class="text-muted">
            Video recovery expired. Check Files before generating again.
        </p>
        <p v-else-if="!fileId && card.status === 'error' && !error" role="alert" class="text-error">
            {{ card.error || 'Media generation failed.' }}
        </p>
        <template v-else-if="!error">
            <MediaLoading v-if="!ready && !delayed" :kind="kind" :running="card.status === 'running' && !fileId"
                :model="model" :aspect-ratio="args.aspectRatio" />
            <div v-if="preview && origin" class="media-result flex w-full justify-center"
                :class="{ waiting: !ready }" :inert="!ready">
                <MediaPreview v-bind="preview" :kind="kind" :model="model" :scope="origin" @ready="ready = true" />
            </div>
            <span v-if="delayed" role="status" class="text-muted">Still waiting for the saved preview. Check Files.</span>
        </template>
        <p v-if="error" role="alert" class="text-error">{{ error }}</p>
        <UButton v-if="!unsaved && !pending && (delayed || (fileId && error))" size="sm" variant="outline"
            color="neutral" @click="retry++">Reload preview</UButton>
    </div>
</template>

<style scoped>
.waiting { position: absolute; opacity: 0; pointer-events: none; }
@media (prefers-reduced-motion: no-preference) {
    .media-result:not(.waiting) { animation: reveal .3s ease-out; }
}
@keyframes reveal { from { opacity: 0; } }
</style>
