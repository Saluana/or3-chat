<script setup lang="ts">
import { computed, inject, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { renewExpiredSessionKey } from '~/composables/auth/session-renewal';
import { useObjectUrl } from '@vueuse/core';
import { nudgeWorkspaceSyncPull } from '~/core/sync/pull-nudge';
import { takePreview } from './preview-cache';
import { imageSizeOf, knownImageSize, rememberImageSize } from './image-sizes';
import { claimRecovery, isSaving, clearReceipt, isActive, readReceipt, unsavedFile, withActiveJob } from './recovery';
import ToolCallIndicator from '~/components/chat/ToolCallIndicator.vue';
import MediaLoading from './MediaLoading.vue';
import { chatPreviewKey, type CachedPreview } from './chat-preview-cache';
import MediaPreview from './MediaPreview.vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { retryLiveQuery } from '~/utils/db/live-query-retry';
import { reloadCardResultKey } from '~/utils/chat/tool-card-context';
import { appendHomePrompt, paneHasMediaTool } from '~/composables/chat/useChatInputBridge';
import { mediaPaneKey, useToolCardChatBridge } from '~/composables/chat/tool-card-chat-bridge';
import { readPortableWorkspaceFile } from '~/composables/plugins/portable-workspace-files';
import { getActiveWorkspaceId, subscribeActiveWorkspaceDb } from '~/db/client';
import { ensurePaletteHostContext } from '~/composables/search/useCommandPalette';
import { openFilesTab } from '~/composables/explorer/useExplorerReveal';
import { getFileBlob } from '~/db/files';
import { captureWorkspaceOperation, workspaceFilesAvailable, type WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { resultRecord } from '~/utils/chat/portable-result-card';
import { registeredMedia } from '~~/shared/or-media/registry';
import { mediaType, MediaFailure } from '~~/shared/or-media/provider';
import { generate, receiptKey } from './transport';

const props = defineProps<{ card: ToolCardContext }>();
const bridge = useToolCardChatBridge();
const pane = inject(mediaPaneKey, null);
const binding = computed(() => registeredMedia().find(plugin => plugin.tool.name === props.card.tool));
const kind = computed(() => binding.value?.kind ?? (resultRecord(props.card.result).kind === 'video' ? 'video' : 'image'));
// Tool failures also contain instructions for the assistant. Keep those out of the card.
const failure = computed<{ label: string; message: string; details?: string; openFiles?: boolean; duplicate?: boolean; alternatives?: boolean }>(() => {
    const reason = (props.card.error || '').replace(/^\S+ — /, '')
        .replace(/\s*Do not retry(?: automatically)?\..*$/i, '')
        .replace(/\s*Check get_media_model_rules\./g, '').trim();
    const unsent = 'No generation request was sent.';
    const raw = reason.startsWith(unsent) ? reason.slice(unsent.length).trim() : reason;
    const name = kind.value === 'video' ? 'Video' : 'Image';
    // Argument validation runs locally, before any provider request.
    if (/^(Invalid tool arguments:|Failed to parse JSON arguments:|Arguments must be a JSON object\.)/.test(raw)) {
        const length = raw.match(/\/prompt String is too long \((\d+) > (\d+)\)/);
        if (length) {
            const count = Number(length[1]).toLocaleString('en-US');
            const limit = Number(length[2]).toLocaleString('en-US');
            return { label: name + ' · Prompt too long',
                message: 'The prompt was ' + count + ' characters. The limit is ' + limit + '. No generation request was sent.' };
        }
        return { label: name + ' · Invalid settings', message: 'No generation request was sent.', details: raw };
    }
    if (kind.value === 'video' && (args.value.action === 'extend' || args.value.appendTo) &&
        /^(OpenRouter HTTP 400\b|Cannot join this MP4|Adding a scene needs|Use appendTo|.*requires a hosted video URL|.*does not support this |.*supports duration values)/.test(raw)) {
        return { alternatives: true, label: args.value.appendTo ? 'Couldn’t add scene' : 'Couldn’t extend video',
            message: 'Your original clip is unchanged. Choose another approach to draft a new request.',
            details: raw };
    }
    // Missing attachments have a specific recovery action.
    if (raw === 'Attach the file or include its saved file ID in your message before running this tool.' ||
        raw === 'Could not verify the ' + kind.value + ' in this chat. Attach the original file from Files.')
        return { label: name + ' · Missing attachment', message: 'No generation request was sent. Attach the original file or retry the message that included it.' };
    if (/^(Duplicate generation,|Generation already attempted|Image [0-9]+ was already requested)/.test(raw) && kind.value === 'image')
        return { duplicate: true, label: 'Image · Duplicate skipped', message: 'No duplicate image request was sent.' };
    if (kind.value === 'video' && /^(Duplicate generation,|Generation already attempted)/.test(raw))
        return { duplicate: true, label: 'Video · Duplicate skipped', message: 'No second video request was sent.' };

    // Older transcripts and background jobs can lack the host's submission marker.
    if (reason.startsWith(unsent) || raw === 'Check your model, workspace access and synced reference files.' ||
        /^(Media tool unavailable\.|No more images are allowed|This reply allows up to|Could not load OpenRouter (image|video) models|OpenRouter catalog HTTP)/.test(raw) ||
        /^(Describe the (image|video) or edit\.|Invalid (image|video) request\.|Provide a list of image references\.)/.test(raw) ||
        /^(Choose (a source |a first|either frame |edit or extend )|Use (just the source clip |videoReference for guidance))/.test(raw) ||
        /^(Open a chat with Workspace Files enabled\.|Open the originating chat\.|Generation superseded\.|Model unavailable:|The originating user turn is unavailable\.)/.test(raw) ||
        /^(Select an available reference|Reference is unavailable\.|References must total|Could not read the reference\.|The latest (image|video) cannot be verified)/.test(raw))
        return { label: name + ' unavailable', message: unsent, details: raw };
    const detail = raw;
    let label = name + ' unavailable';
    let message: string;
    if (/OpenRouter HTTP 402|insufficient credits/i.test(detail)) {
        label = name + ' · Insufficient credits';
        message = 'Check your OpenRouter credits before trying again.';
    } else if (/HTTP 429|request limit/i.test(detail))
        message = 'Too many requests. Try again in a moment.';
    else if (/uploads are unavailable|Files does not accept/i.test(detail))
        message = detail;
    else if (/generate_audio.*always generates audio/i.test(detail))
        message = 'This model always includes sound. Try its default audio setting.';
    else if (/reference|attachment|source image|input image/i.test(detail))
        message = 'Try attaching the original file again or choose a different model.';
    else if (/OpenRouter HTTP (400|422)|Invalid media request|does not support|supports .* values|always generates audio/i.test(detail))
        message = 'This model couldn’t use those settings. Try its defaults or choose another model.';
    else if (/connect OpenRouter|connection changed/i.test(detail))
        message = 'Reconnect OpenRouter before trying again.';
    else if (/workspace or model access|permission|not authorized/i.test(detail))
        message = 'Check that you have access to this workspace and model.';
    else {
        message = /storage is full|file is too large/i.test(detail)
            ? 'The temporary download is no longer available. Check Files before trying again.'
            : 'Check Files before trying again. The request may have gone through.';
        return { label, message, openFiles: true, details: detail };
    }
    return { label, message, details: message !== detail ? detail : '' };
});
const cache = inject(chatPreviewKey, null);
const preview = shallowRef<{ blob: Blob; filename: string } & Partial<Omit<CachedPreview, 'release'>>>();
const error = ref('');
const recovering = ref(false);
const stale = ref(false);
const recovered = ref('');
const replySaveFailed = ref(false);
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
// Session refreshes replace the payload even when access hasn't changed.
// Keep the live subscription and decoded media in that case. Recheck the
// original authorization revision, role, account and database before reuse.
const captured = computed<{
    scope: WorkspaceOperationScope; card: ToolCardContext; threadId: string;
} | null>(previous => {
    const card = props.card;
    const threadId = bridge?.threadId.value;
    if (!threadId || stale.value || !workspaceFilesAvailable()) return null;
    if (previous?.card === card && previous.threadId === threadId) {
        try {
            previous.scope.assertCurrent();
            return previous;
        } catch {
            // Recapture under current access or drop the preview.
        }
    }
    const scope = cardScope();
    return scope ? { scope, card, threadId } : null;
});
const origin = computed(() => captured.value?.scope ?? null);
const jobKey = computed(() => origin.value && receiptKey(origin.value, props.card.messageId, props.card.callId));
const saving = computed(() => !!jobKey.value && isSaving(jobKey.value));
const unsaved = computed(() => origin.value && jobKey.value ? unsavedFile(origin.value, jobKey.value) : undefined);
const download = useObjectUrl(unsaved);
// A sealed handle stays in the immutable tool result after the provider
// reports a terminal job. Stop offering it even when the tab receipt is gone.
const closedJob = ref('');
const recoveryEnded = computed(() => {
    const key = jobKey.value;
    if (!key) return false;
    if (closedJob.value === key) return true;
    const expires = Number(resultRecord(props.card.result).expires);
    return !!expires && resultRecord(props.card.state).endedRecovery === expires;
});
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
const pending = computed(() => {
    const key = jobKey.value;
    if (fileId.value || unsaved.value || kind.value !== 'video' || !key || isActive(key) || recoveryEnded.value) return;
    return readReceipt(key) ?? (retryToken.value ? { expires: Number(resultRecord(props.card.result).expires) } : undefined);
});
watch(pending, (job, _, cleanup) => {
    const key = jobKey.value;
    if (!key || !job?.expires) return;
    const timer = setTimeout(() => { closedJob.value = key; }, Math.max(0, job.expires - Date.now()));
    cleanup(() => clearTimeout(timer));
}, { immediate: true });

// Only resume an existing, unexpired job on opening an idle chat. Do
// not start work in cached panes or repeatedly fire after a failed read.
watch(() => pending.value && binding.value?.kind === 'video' && pane?.() && !bridge?.busy.value && !recovering.value && !error.value
    && !/cancelled|canceled|aborted/i.test(props.card.error || '') && jobKey.value, key => {
    if (!key || !origin.value?.writable) return;
    if (claimRecovery(key)) void recover();
}, { immediate: true, flush: 'post' });

const args = computed(() => resultRecord(props.card.args));
const sceneSeparate = computed(() => resultRecord(props.card.result).separateScene === true ||
    resultRecord(props.card.state).separateScene === true);
const operation = computed(() => kind.value !== 'video' ? undefined : args.value.appendTo ? 'Adding a scene'
    : args.value.action === 'extend' ? 'Extending video' : undefined);
const canDraft = computed(() => {
    const target = pane?.();
    return !!target && !!origin.value?.writable && !bridge?.busy.value &&
        paneHasMediaTool(target.paneId, target.tabId, props.card.tool);
});
async function draftAlternative(separate: boolean) {
    const target = pane?.();
    const scope = origin.value;
    if (!target || !scope || !canDraft.value) return;
    scope.assertCurrent('write');
    const instruction = separate ? 'Generate just the next scene as a separate clip. Leave the original unchanged.'
        : 'Use another compatible model for the same video request. Keep my default unchanged.';
    const prompt = typeof args.value.prompt === 'string' ? args.value.prompt : '';
    await appendHomePrompt(target.paneId, target.tabId, instruction + (prompt ? '\n' + prompt : ''));
}
const model = computed(() => String(resultRecord(props.card.result).model || resultRecord(props.card.state).model || args.value.model || ''));
const ready = ref(false);
// undefined while resolving Files, null for a saved image without dimensions.
const imageSize = shallowRef<{ width: number; height: number } | null>();
const previewRatio = computed(() => {
    if (imageSize.value) return imageSize.value.width / imageSize.value.height;
    const [w, h] = String(args.value.aspectRatio).split(':').map(Number);
    const ratio = Number(w) / Number(h);
    return ratio >= 0.25 && ratio <= 4 ? ratio : kind.value === 'video' ? 16 / 9 : 1;
});
const saved = computed(() => props.card.status === 'complete');
// A result that arrives while its card is on screen keeps the generation
// surface and fades in. A saved one coming back into view restores quietly.
const generatedHere = !saved.value;
const restoring = computed(() => saved.value && !generatedHere);
const retry = ref(0);
const reloadResult = inject(reloadCardResultKey, null);
const renewExpiredSession = inject(renewExpiredSessionKey, null);
function reloadPreview() {
    void renewExpiredSession?.();
    if (!fileId.value) reloadResult?.();
    retry.value++;
}
const delayed = ref(false);
watch([() => props.card.status, fileId, ready, retry], ([status, , shown], _, cleanup) => {
    delayed.value = false;
    if (status !== 'complete' || shown || (!fileId.value && resultRecord(props.card.result).recovery)) return;
    const timer = setTimeout(() => { delayed.value = true; }, 20000);
    cleanup(() => clearTimeout(timer));
}, { immediate: true });

watch([origin, fileId, retry], ([scope, id], _, cleanup) => {
    ready.value = false;
    // Start at the true height when an earlier mount or the look-ahead saw it.
    imageSize.value = knownImageSize(id);
    preview.value = undefined;
    error.value = '';
    if (!scope) {
        // Renewal changes the reactive session and re-evaluates the card scope.
        if (!stale.value && props.card.status === 'complete') void renewExpiredSession?.();
        return;
    }
    if (!id) return;
    let revision = 0;
    const handoff = jobKey.value && takePreview(scope, jobKey.value, id, kind.value);
    let loadedHash: string | undefined;
    let release: (() => void) | undefined;
    const show = (hash: string, filename: string, current: number, blob?: Blob) => {
        const display = (entry?: CachedPreview) => {
            if (current !== revision || origin.value !== scope || fileId.value !== id) {
                entry?.release();
                return;
            }
            if (entry) {
                const { release: free, ...media } = entry;
                release = free;
                preview.value = { ...media, filename };
                if (entry.warm && entry.poster?.src) ready.value = true;
            } else if (blob) {
                preview.value = { blob, filename };
            } else {
                void load(hash, filename, current);
                return;
            }
            loadedHash = hash;
            error.value = '';
        };
        if (cache) void cache.acquire(hash, kind.value, blob).then(display, () => display());
        else display();
    };
    let requestedSync = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
        clearTimeout(timer);
        ++revision;
        release?.();
        release = undefined;
        loadedHash = undefined;
        ready.value = false;
        preview.value = undefined;
    };
    // The tool result, Files entry and original can arrive separately.
    const load = async (hash: string, name: string, current: number, attempt = 0) => {
        try {
            const blob = await getFileBlob(hash, scope.db, { returnBeforeCache: true });
            if (revision !== current) return;
            if (!blob) {
                scope.assertCurrent();
                nudgeWorkspaceSyncPull(scope.workspaceId);
                const delay = [80, 160, 320, 640, 1200][attempt];
                if (delay !== undefined) timer = setTimeout(() => void load(hash, name, current, attempt + 1), delay);
                return;
            }
            const type = mediaType(kind.value, new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
            scope.assertCurrent();
            if (revision !== current) return;
            show(hash, name, current, blob.type === type ? blob : blob.slice(0, blob.size, type));
        } catch {
            if (revision === current) error.value = 'Could not load the saved preview.';
        }
    };
    if (handoff) show(handoff.hash, handoff.filename, revision, handoff.blob);
    const sub = retryLiveQuery(() => readPortableWorkspaceFile(scope, id), scope.db,
        () => origin.value === scope && fileId.value === id).subscribe({
        next(file) {
            // The saved image can have different proportions from the request.
            // Reserve its true footprint before waiting for the original bytes.
            if (file && kind.value === 'image') {
                const size = imageSizeOf(file);
                if (size) rememberImageSize(id, size);
                imageSize.value = size ?? null;
            } else imageSize.value = knownImageSize(id);
            // Attaching a saved file updates its metadata. Keep the same DOM
            // node and object URL for unchanged bytes, including during playback.
            if (file && file.hash === loadedHash && preview.value &&
                (!preview.value.cachedUrl || cache?.peek(file.hash) === preview.value.cachedUrl)) {
                if (preview.value.filename !== file.name)
                    preview.value = { ...preview.value, filename: file.name };
                return;
            }
            if (loadedHash) cache?.drop(loadedHash);
            clear();
            if (file) show(file.hash, file.name, revision);
            else if (!requestedSync) {
                requestedSync = true;
                nudgeWorkspaceSyncPull(scope.workspaceId);
            }
        },
        error() { clear(); error.value = 'This file is unavailable.'; },
    });
    cleanup(() => { sub.unsubscribe(); clear(); });
}, { immediate: true });

const openingFiles = ref(false);
const filesError = ref('');
async function openFiles() {
    if (openingFiles.value) return;
    openingFiles.value = true;
    filesError.value = '';
    try {
        const host = await ensurePaletteHostContext();
        const scope = origin.value;
        if (!scope || !host) throw new Error();
        scope.assertCurrent();
        if (!(await openFilesTab(host)).ok) throw new Error();
    } catch { filesError.value = 'Couldn’t open Files.'; }
    finally { openingFiles.value = false; }
}
async function recover() {
    const scope = cardScope(AbortSignal.timeout(900_000));
    const key = jobKey.value;
    if (!scope || !key || recovering.value) return;
    recovering.value = true;
    error.value = '';
    try {
        scope.assertCurrent('write');
        await withActiveJob(key, async () => {
            const receipt = readReceipt(key);
            const model = receipt?.model ?? resultRecord(props.card.result).model;
            const { saveMedia } = await import('./runtime');
            const plugin = binding.value;
            if (plugin?.kind !== 'video') throw new Error('Video tool unavailable.');
            const delivery: { separateScene?: boolean } = {};
            const blob = await generate(plugin, {}, {}, scope, key, receipt ? true : retryToken.value ?? true, delivery);
            const id = await saveMedia(scope, blob, key, plugin.label);
            const saved = await props.card.setState({ recoveredFileId: id, ...(delivery.separateScene && { separateScene: true }), model: model ?? '', workspaceId: scope.workspaceId });
            scope.assertCurrent('write');
            recovered.value = id;
            replySaveFailed.value = !saved.ok;
            if (saved.ok) clearReceipt(key);
        });
    } catch (cause) {
        if (cause instanceof MediaFailure && [410, 422].includes(cause.status)) {
            closedJob.value = key;
            clearReceipt(key);
            const result = resultRecord(props.card.result);
            // Persist only the expiry marker, never the sealed credential.
            if (result.recovery && result.expires && !scope.signal.aborted)
                await props.card.setState({ workspaceId: scope.workspaceId, endedRecovery: result.expires }).catch(() => {});
            error.value = 'This video job failed or expired. Check Files before generating again.';
            return;
        }
        if (cause instanceof MediaFailure && cause.status === 403) {
            error.value = 'Check workspace access and use the original OpenRouter connection.';
            return;
        }
        error.value = readReceipt(key) || retryToken.value ? 'Could not retrieve this video. Check your connection and try again.'
            : 'This video job failed or expired.';
    }
    finally { recovering.value = false; }
}
</script>

<template>
    <div data-media-card class="not-prose relative flex w-full flex-col items-center gap-2 text-sm"
        :class="{ 'py-3': card.status !== 'error' || fileId || unsaved || pending }">
        <template v-if="unsaved">
            <video v-if="kind === 'video'" :src="download" controls playsinline preload="metadata"
                class="w-full max-w-3xl rounded-xl object-contain" style="aspect-ratio: auto 16/9; max-height: min(70dvh, 38rem)"
                :aria-label="unsaved.name" />
            <img v-else :src="download" :alt="unsaved.name" class="max-h-[min(62dvh,30rem)] max-w-full rounded-xl object-contain" />
            <p role="alert">Not saved in Files. Download now before leaving this page.</p>
            <UButton :href="download" :download="unsaved.name" size="sm">Download unsaved {{ kind }}</UButton>
        </template>
        <p v-else-if="recovering" role="status" class="text-muted">{{ saving ? 'Saving to Files…' : 'Retrieving video…' }}</p>
        <p v-else-if="!fileId && pending && !binding" role="status" class="text-muted">
            Enable the original video tool to retrieve this clip.
        </p>
        <UButton v-else-if="!fileId && pending" size="sm" variant="outline" color="neutral" @click="recover">
            Retrieve existing video
        </UButton>
        <p v-else-if="!error && !fileId && (resultRecord(card.result).recovery || recoveryEnded)" role="status" class="text-muted">
            This video job failed or expired. Check Files before generating again.
        </p>
        <ToolCallIndicator v-else-if="!fileId && card.status === 'error' && !error"
            :key="card.callId" class="w-full" :role="failure.duplicate ? 'status' : 'alert'"
            :class="{ 'text-error': !failure.duplicate }" :tool-calls="[]"
            :activity="{ label: failure.label, icon: 'i-lucide-circle-alert', expanded: false, running: false }">
            <p class="wrap-anywhere">{{ failure.message }}</p>
            <div v-if="failure.alternatives && operation && canDraft" class="flex flex-wrap gap-2">
                <UButton v-if="!args.appendTo" color="neutral" variant="outline" size="sm" @click="draftAlternative(false)">Try another model</UButton>
                <UButton color="neutral" variant="outline" size="sm" @click="draftAlternative(true)">Generate next scene</UButton>
            </div>
            <details v-if="failure.details && operation" class="text-xs text-muted wrap-anywhere">
                <summary class="cursor-pointer">Details</summary>{{ failure.details }}
            </details>
            <p v-else-if="failure.details" class="text-xs text-muted wrap-anywhere">{{ failure.details }}</p>
            <UButton v-if="failure.openFiles" size="sm" color="neutral"
                variant="outline" :loading="openingFiles" @click="openFiles">Open Files</UButton>
        </ToolCallIndicator>
        <template v-else-if="!error">
            <!-- Keep a quiet surface and space for the controls when restoring
                 saved media. The quick-load delay still applies to generation. -->
            <div v-if="!ready && !delayed" class="flex w-full justify-center"
                :data-media-restoring="restoring || undefined" :class="{ 'or3-loading-delay': !restoring }">
                <MediaLoading :class="{ restoring }" :label="binding?.label" :saving="saving" :kind="kind" :running="card.status === 'running' && !fileId"
                    :model="model" :operation="operation" :duration="args.duration" :ratio="previewRatio" :image-width="imageSize?.width" />
            </div>
            <div v-if="preview && origin" class="media-result flex w-full justify-center"
                :data-media-ready="saved && ready || undefined"
                :class="{ waiting: !ready, warm: preview.warm || restoring }" :inert="!ready">
                <MediaPreview :blob="preview.blob" :filename="preview.filename" :cached-url="preview.cachedUrl"
                    :frame-ratio="restoring && imageSize === null ? previewRatio : undefined"
                    :poster="preview.poster" :actions="binding?.actions" :file-id="fileId" :kind="kind" :model="model" :scope="origin" @ready="ready = true" />
            </div>
            <span v-if="delayed" role="status" class="text-muted">Still waiting for the saved preview. Check Files.</span>
        </template>
        <UButton v-if="!fileId && !unsaved && !recovering && recoveryEnded" size="sm" color="neutral"
            variant="outline" :loading="openingFiles" @click="openFiles">Open Files</UButton>
        <p v-if="sceneSeparate && fileId" role="status" class="text-sm text-muted">New scene saved separately. The original clip is unchanged.</p>
        <p v-if="replySaveFailed" role="alert" class="text-error">Video saved in Files. Could not update this reply.</p>
        <p v-if="filesError" role="status" class="text-muted">{{ filesError }}</p>
        <p v-if="error && !unsaved" role="alert" class="text-muted">{{ error }}</p>
        <UButton v-if="!unsaved && !pending && !recoveryEnded && (delayed || (fileId && error))" size="sm" variant="outline"
            color="neutral" @click="reloadPreview">Reload preview</UButton>
    </div>
</template>

<style scoped>
[data-media-restoring], [data-media-ready] { --media-toolbar: 36px; }
[data-media-ready] :deep(.media-footer) { min-height: var(--media-toolbar); }
[data-media-restoring] {
    padding-bottom: calc(.5rem + var(--media-toolbar));
    align-items: center;
}
@media (max-width: 767px) {
    [data-media-restoring], [data-media-ready] { --media-toolbar: 44px; }
}
.waiting { position: absolute; opacity: 0; pointer-events: none; }
@media (prefers-reduced-motion: no-preference) {
    .media-result:not(.waiting, .warm) { animation: reveal 80ms ease-out; }
}
@keyframes reveal { from { opacity: 0; } }
</style>
