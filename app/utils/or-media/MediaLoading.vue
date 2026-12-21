<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue';
import { toolCardStartedAt } from '~/composables/chat/tool-card-chat-bridge';
import { useIntervalFn } from '@vueuse/core';
import type { MediaKind } from '~~/shared/or-media/types';

const props = defineProps<{
    kind: MediaKind; label?: string; running: boolean; saving?: boolean; model: string;
    ratio: number; imageWidth?: number; operation?: string; duration?: unknown;
}>();
const startedAt = inject(toolCardStartedAt);
const now = ref(Date.now());
const { pause, resume } = useIntervalFn(() => { now.value = Date.now(); }, 1000, { immediate: false });
watch(() => props.running && startedAt?.value, start => {
    if (!start) return pause();
    now.value = Date.now();
    resume();
}, { immediate: true });
const elapsed = computed(() => {
    const start = startedAt?.value;
    if (!props.running || !start || !Number.isSafeInteger(start) || start < 0) return '';
    const seconds = Math.max(0, Math.floor((now.value - start) / 1000));
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
});
</script>

<template>
    <div class="media-loading" :class="kind" :style="{ '--ratio': ratio, '--image-width': imageWidth ? imageWidth + 'px' : undefined }">
        <svg viewBox="0 0 40 40" width="44" height="44" aria-hidden="true" stroke="currentColor"
            stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 7H10a6 6 0 0 0-6 6v15a6 6 0 0 0 6 6h18a6 6 0 0 0 6-6v-9" />
            <template v-if="kind === 'image'">
                <path d="M5 29l7-7q2-2 4 0l4 4 5-5q2-2 4 0l5 5" />
                <circle cx="13" cy="15" r="2" />
            </template>
            <path v-else d="M15 15v12l10-6z" />
            <path class="spark" d="M31 1Q32 7 38 8Q32 9 31 15Q30 9 24 8Q30 7 31 1Z" fill="currentColor" />
        </svg>
        <span role="status" class="font-semibold">{{ saving ? 'Saving to Files…' : running ? operation ? operation + (typeof duration === 'number' ? ' · ' + duration + 's' : '') + '…' : 'Generating ' + kind + '…' : 'Loading preview…' }}</span>
        <div class="flex max-w-full items-center gap-1 px-3 text-sm">
            <span class="truncate">{{ model || label || kind }}</span>
            <template v-if="elapsed">
                <span aria-hidden="true">·</span>
                <time class="tabular-nums">{{ elapsed }}</time>
            </template>
        </div>
    </div>
</template>

<style scoped>
.media-loading {
    position: relative;
    isolation: isolate;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: .25rem;
    color: var(--md-on-surface);
    background: color-mix(in srgb, var(--md-primary) 4%, var(--md-surface));
    border-radius: var(--md-border-radius, .875rem);
    aspect-ratio: var(--ratio);
    min-height: 9rem;
    width: min(100%, var(--image-width, 40rem), 40rem, calc(min(62dvh, 30rem) * var(--ratio)));
}
.media-loading.video { width: min(100%, 48rem, calc(min(70dvh, 38rem) * var(--ratio))); }
.media-loading::before, .media-loading::after {
    content: '';
    position: absolute;
    inset: -20%;
    z-index: -1;
}
.media-loading::before {
    inset: -45%;
    background: radial-gradient(ellipse 40% 52% at 31% 26%, var(--md-primary), transparent 80%),
        radial-gradient(ellipse 40% 51% at 72% 74%, var(--md-primary), transparent 83%);
    opacity: .24;
}
.media-loading::after {
    background-image: radial-gradient(var(--md-primary) .8px, transparent 1px);
    background-size: 12px 12px;
    opacity: .22;
    mask-image: linear-gradient(140deg, black 12%, transparent 45% 55%, black 88%);
}
svg { color: color-mix(in srgb, var(--md-primary) 72%, var(--md-on-surface)); margin-bottom: .5rem; }
.media-loading > div { opacity: .8; }
@media (prefers-reduced-motion: no-preference) {
    .media-loading::before { animation: drift 6s ease-in-out infinite alternate; }
    .spark { transform-origin: 31px 8px; animation: shine 2.5s ease-in-out infinite; }
}
/* Saved media can re-enter during a fast scroll. Paint a static surface
   immediately, without flashing a generation animation on each remount. */
.media-loading.restoring {
    /* Match the preview's intrinsic size, even for thumbnails and panoramas.
       On remount subtract py-3, gap-2 and the toolbar from the saved slot. */
    container-type: size;
    min-height: 0;
    height: calc(var(--card-reserve) - 2rem - var(--media-toolbar));
    background: color-mix(in srgb, var(--md-primary) 7%, var(--md-surface));
}
.media-loading.restoring::before, .media-loading.restoring::after { content: none; }
.media-loading.restoring .spark { animation: none; }
.media-loading.restoring > * { animation: reveal-details 180ms step-end; }
/* Fit just the status on short or narrow previews. */
@container (height < 7rem) or (width < 10rem) {
    .media-loading.restoring > :not([role="status"]) { display: none; }
    .media-loading.restoring > [role="status"] {
        max-width: 100%;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
    }
}
@keyframes reveal-details { from { visibility: hidden; } }
@keyframes drift {
    from { transform: translate(-8%, 10%) rotate(-12deg); }
    to { transform: translate(9%, -10%) rotate(13deg); }
}
@keyframes shine { 50% { transform: scale(.6) rotate(45deg); opacity: .6; } }
</style>
