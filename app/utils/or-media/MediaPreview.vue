<script setup lang="ts">
import { ref, watch } from 'vue';
import { createReusableTemplate, useObjectUrl, useTimeoutFn } from '@vueuse/core';
import { useIcon } from '#imports';
import { useDialogFocus } from '~/composables/ui/useDialogFocus';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { copyImageBlobToClipboard } from '~/pages/images/copy-image-to-clipboard';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import type { MediaKind } from '~~/shared/or-media/types';

const props = defineProps<{ blob: Blob; filename: string; model: string; kind: MediaKind; scope: WorkspaceOperationScope }>();
const emit = defineEmits<{ ready: [] }>();
const url = useObjectUrl(() => props.blob);
const expanded = ref(false);
const inline = ref<HTMLVideoElement>();
const player = ref<HTMLVideoElement>();
const videoRatio = ref(16 / 9);
function unavailablePreview() {
    unavailable.value = true;
    emit('ready');
}
function measureVideo() {
    const video = inline.value;
    if (video?.videoHeight) videoRatio.value = video.videoWidth / video.videoHeight;
}
const dialogContent = useDialogFocus(undefined, () => 'fullscreen');
const [DefineActions, Actions] = createReusableTemplate();
const download = useIcon('image.download');
const copy = useIcon('image.copy');
const check = useIcon('ui.check');
const fullscreen = useIcon('ui.fullscreen');
const close = useIcon('ui.close');
const button = useThemeOverrides({ component: 'button', context: 'chat', identifier: 'chat.media.action', isNuxtUI: true });
const feedback = ref('');
const unavailable = ref(false);
const { start: clearFeedback } = useTimeoutFn(() => { feedback.value = ''; }, 2400, { immediate: false });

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
    <DefineActions>
        <UTooltip v-if="kind === 'image'" :text="feedback || 'Copy image'">
            <UButton v-bind="button" :icon="feedback === 'Image copied' ? check : copy" color="neutral"
                variant="ghost" square aria-label="Copy image" @click="copyImage" />
        </UTooltip>
        <UTooltip text="Download">
            <UButton v-bind="button" :icon="download" color="neutral" variant="ghost" square
                :aria-label="'Download ' + kind" :href="url" :download="filename" />
        </UTooltip>
    </DefineActions>

    <figure class="m-0 flex max-w-full flex-col items-center gap-2"
        :class="{ 'video-preview': kind === 'video' }" :style="{ '--ratio': videoRatio }">
        <video v-if="kind === 'video'" ref="inline" :src="url" controls playsinline preload="auto"
            class="media-inline" :aria-label="filename" @loadedmetadata="measureVideo"
            @loadeddata="emit('ready')" @error="unavailablePreview" />
        <button v-else class="block max-w-full cursor-zoom-in rounded-xl focus-visible:outline-offset-4"
            type="button" aria-label="Open image preview" @click="expanded = true">
            <img class="media-inline" :src="url" :alt="filename" @load="emit('ready')" @error="unavailablePreview" />
        </button>
        <span v-if="unavailable" role="alert" class="text-sm text-muted">Preview unavailable. Try downloading the original.</span>
        <figcaption class="flex w-0 min-w-full items-center justify-between gap-2">
            <div class="min-w-0 text-xs text-muted">
                <span role="status" class="flex items-center gap-1 text-default">
                    <UIcon v-if="!feedback" :name="check" class="size-4 shrink-0 text-primary" /> {{ feedback || 'Saved in Files' }}
                </span>
                <span v-if="model" class="block truncate" :title="model">{{ model }}</span>
            </div>
            <div class="flex shrink-0 items-center gap-0.5">
                <Actions />
                <UTooltip text="Full screen">
                    <UButton v-bind="button" :icon="fullscreen" color="neutral" square variant="ghost"
                        :aria-label="'View ' + kind + ' full screen'" @click="expanded = true" />
                </UTooltip>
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
                    <Actions />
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
