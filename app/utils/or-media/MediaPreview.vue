<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue';
import { rememberVideoPoster, type VideoPoster } from './chat-preview-cache';
import { createReusableTemplate, useObjectUrl, useTimeoutFn } from '@vueuse/core';
import ResponsiveSettingsSurface from '~/components/ui/ResponsiveSettingsSurface.vue';
import { useResponsiveState } from '~/composables/core/useResponsiveState';
import { mediaPaneKey } from '~/composables/chat/tool-card-chat-bridge';
import { paneHasMediaTool, appendHomePrompt, getPaneInputTabId, programmaticAttachStoredFile } from '~/composables/chat/useChatInputBridge';
import { openFilesTab, useFilesExplorerReveal } from '~/composables/explorer/useExplorerReveal';
import { ensurePaletteHostContext } from '~/composables/search/useCommandPalette';
import { readPortableWorkspaceFile } from '~/composables/plugins/portable-workspace-files';
import { getWorkspaceGeneration } from '~/db/client';
import { useIcon } from '#imports';
import { useDialogFocus } from '~/composables/ui/useDialogFocus';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { copyImageBlobToClipboard } from '~/pages/images/copy-image-to-clipboard';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import type { MediaKind, MediaPlugin } from '~~/shared/or-media/types';
import { registeredMedia } from '~~/shared/or-media/registry';

const props = defineProps<{ cachedUrl?: string; frameRatio?: number; poster?: VideoPoster; fileId: string; blob: Blob; filename: string; model: string; kind: MediaKind; actions?: MediaPlugin['actions']; scope: WorkspaceOperationScope }>();
const emit = defineEmits<{ ready: [] }>();
const ownUrl = useObjectUrl(() => props.cachedUrl ? undefined : props.blob);
const url = computed(() => props.cachedUrl ?? ownUrl.value);
const expanded = ref(false);
const inline = ref<HTMLVideoElement>();
const image = ref<HTMLImageElement>();
const player = ref<HTMLVideoElement>();
const videoRatio = ref(props.poster?.ratio ?? 16 / 9);
let ready = false;
function markReady() {
    if (!url.value || ready) return;
    ready = true;
    emit('ready');
}
function unavailablePreview() {
    unavailable.value = true;
    markReady();
}
// Decode behind the placeholder. Otherwise a large picture decodes inside the
// paint that first scrolls it into view, which shows as a blank gap.
async function imageLoaded() {
    const element = image.value;
    const source = url.value;
    if (typeof element?.decode !== 'function') return markReady();
    // The bytes loaded, so a refused decode still shows; @error reports the rest.
    await element.decode().catch(() => {});
    if (image.value === element && url.value === source) markReady();
}
function measureVideo() {
    const video = inline.value;
    if (video?.videoHeight) videoRatio.value = video.videoWidth / video.videoHeight;
}
function keepPoster() {
    if (inline.value && props.poster) rememberVideoPoster(inline.value, props.poster);
}
function videoLoaded() {
    videoReady();
    if (typeof inline.value?.requestVideoFrameCallback !== 'function') keepPoster();
}
// Take the still from a painted frame. Loaded data is not enough in WebKit:
// drawing too early can freeze the page for a second and save a blank picture.
watch([inline, url], ([video], _, onCleanup) => {
    if (typeof video?.requestVideoFrameCallback !== 'function' || props.poster?.src) return;
    const frame = video.requestVideoFrameCallback(keepPoster);
    onCleanup(() => video.cancelVideoFrameCallback(frame));
}, { flush: 'post' });
function videoReady() {
    measureVideo();
    markReady();
}
watch(url, () => {
    ready = false;
    unavailable.value = false;
}, { flush: 'sync' });
watch([url, inline, image], () => {
    if (inline.value && inline.value.readyState >= 1) videoReady();
    if (image.value?.complete && image.value.naturalWidth > 0) markReady();
}, { flush: 'post' });
const dialogContent = useDialogFocus(undefined, () => 'fullscreen');
const [DefineActions, Actions] = createReusableTemplate<{ viewer: boolean }>();
const { isMobile } = useResponsiveState();
const useOpen = ref(false);
const moreOpen = ref(false);
const drafting = ref(false);
const folder = useIcon('sidebar.folder');
const more = useIcon('ui.more');
const sparkles = useIcon('ui.sparkles');
const chevron = useIcon('ui.chevron.down');
const edit = useIcon('ui.edit');
const download = useIcon('image.download');
const copy = useIcon('image.copy');
const check = useIcon('ui.check');
const fullscreen = useIcon('ui.fullscreen');
const close = useIcon('ui.close');
const button = useThemeOverrides({ component: 'button', context: 'chat', identifier: 'chat.media.action', isNuxtUI: true });
const feedback = ref('');
const unavailable = ref(false);
const { start: clearFeedback } = useTimeoutFn(() => { feedback.value = ''; }, 2400, { immediate: false });

const pane = inject(mediaPaneKey, null);
const reveal = useFilesExplorerReveal();
const working = ref(false);
type MediaAction = NonNullable<MediaPlugin['actions']>[number];
const availableActions = computed(() => {
    const target = pane?.();
    if (!target || props.kind !== 'image' || !props.scope.writable || !props.actions?.length) return [];
    const plugins = registeredMedia();
    return props.actions.filter(action => plugins.some(plugin => plugin.kind === action.target &&
        paneHasMediaTool(target.paneId, target.tabId, plugin.tool.name)));
});
function notify(text: string) {
    feedback.value = text;
    clearFeedback();
}
async function useImage(action: MediaAction) {
    const target = pane?.();
    if (working.value || !target || !availableActions.value.includes(action)) return;
    const { scope, fileId } = props;
    drafting.value = true;
    useOpen.value = false;
    const { paneId, tabId } = target;
    function current() {
        scope.assertCurrent('write');
        const active = pane?.();
        return active?.paneId === paneId && active.tabId === tabId && getPaneInputTabId(paneId) === tabId
            && props.fileId === fileId && props.scope === scope && availableActions.value.includes(action);
    }
    working.value = true;
    try {
        if (!current()) return;
        const result = await programmaticAttachStoredFile(paneId, {
            id: fileId, workspaceId: scope.workspaceId, generation: scope.generation, kind: 'image',
        }, { focus: false });
        if (!current()) return;
        if (result.status !== 'ready') return notify('Couldn’t attach this image. Open it in Files.');
        await appendHomePrompt(paneId, tabId, action.prompt);
    } catch { notify('Couldn’t prepare this draft.'); }
    finally { working.value = false; }
}
async function showFile() {
    if (working.value) return;
    const { scope, fileId } = props;
    working.value = true;
    try {
        const host = await ensurePaletteHostContext();
        if (!host || !await readPortableWorkspaceFile(scope, fileId)) throw new Error();
        scope.assertCurrent();
        // Opening Files can unmount the card. The reveal still belongs
        // to the originating workspace, even if this component is gone.
        if (!(await openFilesTab(host)).ok || getWorkspaceGeneration() !== scope.generation) throw new Error();
        reveal.value = { itemId: fileId, generation: scope.generation };
    } catch { notify('Couldn’t open Files.'); }
    finally { working.value = false; }
}
const rename = ref<{ original: string; stem: string; extension: string; error: string }>();
function beginRename() {
    const original = props.filename;
    const extension = original.match(/\.[a-z0-9]{1,10}$/i)?.[0] ?? '';
    rename.value = { original, stem: original.slice(0, original.length - extension.length), extension, error: '' };
}
watch(moreOpen, open => { if (open) rename.value = undefined; });
watch([() => props.fileId, () => props.scope], () => { moreOpen.value = false; rename.value = undefined; });
async function saveName() {
    const draft = rename.value;
    if (!draft || working.value || !draft.stem.trim()) return;
    const { scope, fileId } = props;
    const stem = draft.stem.trim();
    const title = stem.toLowerCase().endsWith(draft.extension.toLowerCase()) ? stem : stem + draft.extension;
    if (title === draft.original) { moreOpen.value = false; return; }
    working.value = true;
    try {
        scope.assertCurrent('write');
        const [{ readWorkspaceItem }, { updateWorkspaceFile }] = await Promise.all([
            import('~/utils/chat/workspace-items'), import('~/db/workspace-files'),
        ]);
        const { source } = await readWorkspaceItem(scope, { kind: 'file', id: fileId });
        if (draft !== rename.value || !moreOpen.value) return;
        if (source.title !== draft.original) {
            draft.error = 'The name changed. Reopen Rename to try again.';
            return;
        }
        await updateWorkspaceFile(scope, fileId, source.revision, { title });
        if (draft === rename.value) moreOpen.value = false;
    } catch {
        draft.error = 'Couldn’t rename this file. Try again in Files.';
    } finally { working.value = false; }
}

const shareFile = computed(() => {
    try {
        if (typeof navigator.share !== 'function' || !navigator.canShare) return;
        const file = new File([props.blob], props.filename, { type: props.blob.type });
        if (navigator.canShare({ files: [file] })) return file;
    } catch { /* Download remains available. */ }
});
async function share() {
    try {
        props.scope.assertCurrent();
        if (shareFile.value) await navigator.share({ files: [shareFile.value] });
    } catch (cause) {
        if (!(cause instanceof Error && cause.name === 'AbortError')) notify('Couldn’t share. Try downloading instead.');
    }
}

async function copyImage() {
    const { blob, scope } = props;
    try {
        await copyImageBlobToClipboard(blob, { assertCurrent: () => scope.assertCurrent() });
        feedback.value = 'Image copied';
    } catch {
        feedback.value = 'Could not copy. Try downloading the image.';
    }
    clearFeedback();
}

// Only one player may own audio. Hand off the playhead in both directions.
let resume = false;
watch(expanded, open => {
    const source = open ? inline.value : player.value;
    if (!source) return;
    resume = !source.paused;
    source.pause();
    if (!open && inline.value) transferPlayback(source, inline.value);
}, { flush: 'sync' });

function transferPlayback(from?: HTMLVideoElement, to?: HTMLVideoElement) {
    if (!from || !to || !from.readyState) return;
    to.currentTime = from.currentTime;
    to.muted = from.muted;
    to.volume = from.volume;
    to.playbackRate = from.playbackRate;
    if (resume) void to.play().catch(() => {});
}
</script>

<template>
    <DefineActions v-slot="{ viewer }">
        <UTooltip v-if="kind === 'image' && viewer" :text="feedback || 'Copy image'">
            <UButton v-bind="button" :icon="feedback === 'Image copied' ? check : copy" color="neutral"
                variant="ghost" square aria-label="Copy image" @click="copyImage" />
        </UTooltip>
        <UTooltip v-if="shareFile && viewer" text="Share">
            <UButton v-bind="button" icon="i-lucide-share-2" color="neutral" variant="ghost" square
                :aria-label="'Share ' + kind" @click="share" />
        </UTooltip>
        <UTooltip text="Download">
            <UButton v-bind="button" :icon="download" color="neutral" variant="ghost" square
                :aria-label="'Download ' + kind" :href="url" :download="filename" />
        </UTooltip>
    </DefineActions>

    <figure class="m-0 flex max-w-full flex-col items-center gap-2"
        :data-image-frame="frameRatio && !unavailable || undefined"
        :class="{ 'video-preview': kind === 'video' }" :style="{ '--ratio': frameRatio ?? videoRatio }">
        <video v-if="kind === 'video'" ref="inline" :src="url" :poster="poster?.src" controls playsinline preload="auto"
            class="media-inline" :aria-label="filename" @loadedmetadata="videoReady"
            @loadeddata="videoLoaded" @canplay="videoReady" @error="unavailablePreview" />
        <button v-else class="block max-w-full cursor-zoom-in rounded-xl focus-visible:outline-offset-4"
            type="button" aria-label="Open image preview" @click="expanded = true">
            <img ref="image" decoding="sync" class="media-inline" :src="url" :alt="filename" @load="imageLoaded" @error="unavailablePreview" />
        </button>
        <span v-if="unavailable" role="alert" class="text-sm text-muted">Preview unavailable. Try downloading the original.</span>
        <figcaption class="media-footer flex w-0 min-w-full items-center justify-between gap-1">
            <div class="flex min-w-0 items-center gap-1">
                <ResponsiveSettingsSurface v-if="availableActions.length" v-model:open="useOpen" :mobile="isMobile"
                    fit-content :manual-focus-return="drafting" title="Modify" description="Prepare a draft with this image."
                    @update:open="open => { if (open) drafting = false; }">
                    <UButton v-bind="button" :icon="sparkles" :trailing-icon="chevron" color="neutral"
                        variant="ghost" size="sm" class="use-image rounded-full" :disabled="working">Modify</UButton>
                    <template #content>
                        <div class="or3-action-menu flex min-w-48 flex-col overflow-y-auto p-1.5">
                            <UButton v-for="action in availableActions" :key="action.label" v-bind="button" color="neutral" variant="ghost"
                                :icon="action.icon === 'i-lucide-pencil' ? edit : action.icon"
                                @click="useImage(action)">{{ action.label }}</UButton>
                        </div>
                    </template>
                </ResponsiveSettingsSurface>
                <span v-if="feedback" role="status" class="text-xs text-muted break-words">{{ feedback }}</span>
            </div>
            <div class="flex shrink-0 items-center gap-0.5">
                <Actions :viewer="false" />
                <UTooltip v-if="kind === 'video'" text="Full screen">
                    <UButton v-bind="button" :icon="fullscreen" color="neutral" square variant="ghost"
                        :aria-label="'View ' + kind + ' full screen'" @click="expanded = true" />
                </UTooltip>
                <ResponsiveSettingsSurface v-model:open="moreOpen" :mobile="isMobile" fit-content
                    :title="kind === 'image' ? 'Image options' : 'Video options'" description="File actions and model details.">
                    <UButton v-bind="button" :icon="more" color="neutral" square variant="ghost"
                        :aria-label="kind === 'image' ? 'Image options' : 'Video options'" />
                    <template #content>
                        <form v-if="rename" class="flex w-80 max-w-full flex-col gap-3 p-3" @submit.prevent="saveName">
                            <label class="text-sm font-medium">Rename {{ kind }}
                                <UInput v-model="rename.stem" class="mt-2 w-full" size="workspace" autofocus
                                    :maxlength="500 - rename.extension.length" :disabled="working" aria-label="File name"
                                    @focus="($event.target as HTMLInputElement).select()">
                                    <template #trailing><span class="text-muted">{{ rename.extension }}</span></template>
                                </UInput>
                            </label>
                            <p v-if="rename.error" role="alert" class="text-sm text-error">{{ rename.error }}</p>
                            <div class="flex justify-end gap-2">
                                <UButton type="button" color="neutral" variant="ghost" :disabled="working" @click="moreOpen = false">Cancel</UButton>
                                <UButton type="submit" :disabled="!rename.stem.trim()" :loading="working">Save</UButton>
                            </div>
                        </form>
                        <div v-else class="or3-action-menu flex min-w-48 max-w-[min(20rem,90vw)] flex-col overflow-y-auto p-1.5 max-md:max-w-full">
                            <UButton v-bind="button" :icon="folder" color="neutral" variant="ghost" :disabled="working"
                                @click="moreOpen = false; showFile()">Show in Files</UButton>
                            <UButton v-if="scope.writable" v-bind="button" :icon="edit" color="neutral" variant="ghost"
                                :disabled="working" @click="beginRename">Rename</UButton>
                            <UButton v-if="kind === 'image'" v-bind="button" :icon="copy" color="neutral" variant="ghost"
                                @click="moreOpen = false; copyImage()">Copy image</UButton>
                            <UButton v-if="shareFile" v-bind="button" icon="i-lucide-share-2" color="neutral" variant="ghost"
                                @click="moreOpen = false; share()">Share {{ kind }}</UButton>
                            <p v-if="model" class="mt-1 border-t border-default px-3 py-2 text-xs break-all text-muted">{{ model }}</p>
                        </div>
                    </template>
                </ResponsiveSettingsSurface>
            </div>
        </figcaption>
    </figure>

    <UModal v-model:open="expanded" fullscreen :title="kind === 'image' ? 'Image preview' : 'Video preview'"
        :description="filename" :content="dialogContent"
        :ui="{ overlay: 'bg-transparent', content: 'fixed inset-0 flex max-w-none! max-h-none! rounded-none! border-0! p-0! ring-0! bg-(--md-scrim)/90! backdrop-blur-md' }">
        <template #content>
            <div class="media-viewer flex min-h-0 flex-1 flex-col items-center gap-4" @click.self="expanded = false">
                <div class="flex items-center self-end rounded-full bg-(--md-surface) p-1 text-(--md-on-surface) shadow-lg">
                    <span v-if="feedback" role="status" class="px-2 text-xs">{{ feedback }}</span>
                    <Actions :viewer="true" />
                    <UButton v-bind="button" :icon="close" color="neutral" variant="ghost" square
                        aria-label="Close preview" @click="expanded = false" />
                </div>
                <div class="media-stage flex min-h-0 w-full flex-1 items-center justify-center" @click.self="expanded = false">
                    <video v-if="kind === 'video'" ref="player" :src="url" controls playsinline :aria-label="filename"
                        class="max-h-full max-w-full rounded-lg" :style="{ '--ratio': videoRatio }"
                        @loadedmetadata="expanded && transferPlayback(inline, player)" />
                    <img v-else :src="url" :alt="filename" class="pointer-events-none size-full object-contain" />
                </div>
            </div>
        </template>
    </UModal>
</template>

<style scoped>
figure { min-width: min(100%, 17rem); }
.media-footer { container-type: inline-size; }
@container (width < 21rem) {
    .use-image :deep([data-slot='leadingIcon']) { display: none; }
}
@container (width < 19rem) {
    .use-image { padding-inline: 0.625rem; }
    .use-image :deep([data-slot='trailingIcon']) { display: none; }
}
@media (max-width: 767px) {
    .media-footer :deep(button), .media-footer :deep(a) { min-height: 44px; min-width: 44px; }
}
/* Older files may have no dimensions. Keep the loading frame through decode
   on touch screens so a late portrait cannot displace the next message. */
@media (hover: none), (pointer: coarse) {
    figure[data-image-frame] {
        --frame-width: min(100%, 40rem, calc(min(62dvh, 30rem) * var(--ratio)));
        width: var(--frame-width);
    }
    figure[data-image-frame] > button {
        width: var(--frame-width);
        aspect-ratio: var(--ratio);
        overflow: hidden;
    }
    figure[data-image-frame] .media-inline {
        width: 100%;
        height: 100%;
        object-fit: scale-down;
    }
}
/* Fit both axes without stretching the native controls past the picture. */
.video-preview {
    --video-width: min(100%, 48rem, calc(min(70dvh, 38rem) * var(--ratio)));
    width: var(--video-width);
}
.video-preview video {
    width: var(--video-width);
    max-width: 100%;
    max-height: none;
    aspect-ratio: var(--ratio);
}
.media-stage { container-type: size; }
.media-stage video { width: min(100%, calc(100cqh * var(--ratio))); }
.media-inline {
    display: block;
    width: auto;
    height: auto;
    max-width: min(100%, 40rem);
    max-height: min(62dvh, 30rem);
    margin: 0 auto;
    object-fit: contain;
    border-radius: var(--md-border-radius, 0.875rem);
}
.media-viewer {
    padding: max(1rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right))
        max(1.5rem, env(safe-area-inset-bottom)) max(1rem, env(safe-area-inset-left));
}
</style>
