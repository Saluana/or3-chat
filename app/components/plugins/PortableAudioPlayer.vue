<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { liveQuery, type Subscription } from 'dexie';
import type { PortableAudioPlayer } from '@or3/plugin-sdk/ui';
import { captureRecordingScope, listRecordings, readRecordingAudio } from '~/composables/plugins/portable-recordings';
import { usePaneAudio } from '~/composables/plugins/portable-pane-audio';

const props = defineProps<{ node: PortableAudioPlayer; assertCurrent: () => void; disabled?: boolean }>();
const pane = usePaneAudio();
const active = ref(false);
const url = ref('');
const error = ref('');
const player = ref<HTMLAudioElement>();
let generation = 0;
let subscription: Subscription | undefined;

function close() {
    generation++;
    active.value = false;
    subscription?.unsubscribe();
    subscription = undefined;
    player.value?.pause();
    if (url.value) URL.revokeObjectURL(url.value);
    url.value = '';
    if (pane.stopPlayback.value === close) pane.stopPlayback.value = undefined;
}
async function toggle() {
    if (active.value) { close(); return; }
    if (props.disabled || pane.capturing.value) return;
    pane.stopPlayback.value?.();
    pane.stopPlayback.value = close;
    const request = ++generation;
    active.value = true;
    error.value = '';
    try {
        const scope = captureRecordingScope(props.assertCurrent);
        const id = props.node.fileId;
        subscription = liveQuery(() => listRecordings(scope, id)).subscribe({
            next(records) { if (!records.length && generation === request) close(); },
            error() { if (generation === request) close(); },
        });
        const blob = await readRecordingAudio(scope, id);
        scope.assertCurrent();
        if (generation !== request) return;
        url.value = URL.createObjectURL(blob);
        await nextTick();
        if (generation !== request) return;
        await player.value?.play().catch(cause => {
            if (!(cause instanceof DOMException && cause.name === 'NotAllowedError')) throw cause;
        });
    } catch (cause) {
        if (generation !== request) return;
        close();
        error.value = cause instanceof Error ? cause.message : 'Playback failed.';
    }
}
watch(() => props.node.fileId, () => { close(); error.value = ''; });
onBeforeUnmount(close);
</script>
<template>
    <div class="min-w-0 rounded-lg border border-(--ui-border)">
        <button type="button" class="flex w-full min-w-0 items-center gap-3 rounded-lg p-3 text-start hover:bg-(--ui-bg-muted)"
            :disabled="disabled || !!pane.capturing.value" :aria-label="(active ? 'Close player for ' : 'Play ') + node.label"
            :aria-expanded="active" @click="toggle">
            <span class="grid size-9 shrink-0 place-items-center rounded-full bg-(--ui-bg-muted) text-(--ui-primary)">
                <UIcon :name="active ? 'i-lucide-chevron-up' : 'i-lucide-play'" class="size-4" />
            </span>
            <span class="min-w-0"><strong class="block break-words text-sm font-semibold">{{ node.label }}</strong>
                <small v-if="node.description" class="block break-words text-(--ui-text-muted)">{{ node.description }}</small>
            </span>
        </button>
        <div v-if="active || error" class="px-3 pb-3">
            <audio v-if="url" ref="player" controls class="w-full" :src="url" :aria-label="'Playback for ' + node.label" />
            <p v-else-if="error" class="text-sm text-(--ui-error)" role="alert">{{ error }}</p>
            <p v-else class="text-sm text-(--ui-text-muted)" role="status">Loading audio…</p>
        </div>
    </div>
</template>
