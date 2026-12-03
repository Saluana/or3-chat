<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { useRuntimeConfig } from '#imports';
import { joinURL } from 'ufo';
import { captureRecordingScope, saveRecording } from '~/composables/plugins/portable-recordings';
import {
    startVoiceCapture, type CapturedVoice, type CaptureEnd, type VoiceCapture,
} from '~/composables/plugins/voice-capture';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { usePaneAudio } from '~/composables/plugins/portable-pane-audio';
import type { PortableAudioCapture } from '@or3/plugin-sdk/ui';

const props = defineProps<{ assertCurrent: () => void; node: PortableAudioCapture; filename?: string; disabled?: boolean }>();
const emit = defineEmits<{ saved: [fileId: string] }>();
const pane = usePaneAudio();
const owner = Symbol('capture');
function releasePane() {
    if (pane.capturing.value === owner) pane.capturing.value = undefined;
}
const worklet = joinURL(useRuntimeConfig().app.baseURL, 'audio/recorder-processor.js');
type Phase = 'ready' | 'requesting' | 'recording' | 'paused' | 'saving' | 'retry' | 'review';
const phase = ref<Phase>('ready');
const stateLabel: Record<Phase, string> = {
    ready: 'Ready to record', requesting: 'Waiting for microphone', recording: 'Recording',
    paused: 'Paused', saving: 'Saving to Files', retry: 'Recording unsaved', review: 'Ready to save',
};
const elapsed = ref(0);
const levels = shallowRef<number[]>(Array(64).fill(0));
const feedback = ref('');
const error = ref('');
const recoveryUrl = ref('');
const mounted = ref(false);
const recordingUnavailable = computed(() => {
    if (!mounted.value) return 'Preparing the recorder…';
    try {
        captureRecordingScope(props.assertCurrent).assertCurrent('write');
        return '';
    } catch (cause) {
        return cause instanceof Error ? cause.message : 'This workspace cannot save recordings.';
    }
});
const active = computed(() => phase.value === 'recording' || phase.value === 'paused');
const busy = computed(() => phase.value === 'requesting' || phase.value === 'saving');
let scope: WorkspaceOperationScope;
let capture: VoiceCapture | undefined;
let controller: AbortController | undefined;
let draft: CapturedVoice | null = null;
let startedAt = 0;
let disposed = false;

function clearRecoveryUrl() {
    if (recoveryUrl.value) URL.revokeObjectURL(recoveryUrl.value);
    recoveryUrl.value = '';
}

function clock(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
}
function filename() {
    const title = (props.filename?.trim() || props.node.defaultFilename || '').trim().replace(/\.wav$/iu, '').replace(/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/gu, '-').replace(/^[. ]+|[. ]+$/gu, '').slice(0, 100);
    const d = new Date(startedAt);
    const digits = (value: number) => String(value).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${digits(d.getMonth() + 1)}-${digits(d.getDate())} ${digits(d.getHours())}.${digits(d.getMinutes())}.${digits(d.getSeconds())}`;
    return `${title || `Audio ${stamp}`}.wav`;
}

async function save(reason: CaptureEnd = 'stop') {
    if (!draft) return;
    phase.value = 'saving';
    error.value = '';
    try {
        scope.assertCurrent('write');
        const file = new File([draft.blob], filename(), { type: 'audio/wav' });
        const saved = await saveRecording(scope, file, draft.durationMs);
        draft = null;
        clearRecoveryUrl();
        if (disposed) return;
        const why = reason === 'limit' ? 'Time limit reached. ' : reason === 'device' ? 'Audio input was interrupted. ' : '';
        feedback.value = `${why}Saved ${saved.name} to Files.`;
        emit('saved', saved.id);
        elapsed.value = 0;
        levels.value = Array(64).fill(0);
        phase.value = 'ready';
    } catch (cause) {
        if (disposed) return;
        phase.value = 'retry';
        error.value = cause instanceof Error ? cause.message : 'The recording could not be saved. Try again.';
        // Keep a recoverable draft if quota or a file policy refused the write.
        try {
            scope.assertCurrent();
            if (draft && !recoveryUrl.value) recoveryUrl.value = URL.createObjectURL(draft.blob);
        } catch {
            clearRecoveryUrl();
            draft = null;
            phase.value = 'ready';
        }
    }
}

function ended(clip: CapturedVoice | null, reason: CaptureEnd) {
    releasePane();
    capture = undefined;
    controller = undefined;
    draft = clip;
    if (clip) {
        elapsed.value = clip.durationMs;
        if (props.node.saveMode === 'review') {
            if (disposed) { draft = null; return; }
            phase.value = 'review';
        } else void save(reason);
    } else if (!disposed) {
        phase.value = 'ready';
        error.value = 'No audio was captured. Check your microphone and record again.';
    }
}
async function start() {
    if (phase.value !== 'ready' || props.disabled || pane.capturing.value) return;
    pane.stopPlayback.value?.();
    pane.capturing.value = owner;
    feedback.value = '';
    error.value = '';
    phase.value = 'requesting';
    elapsed.value = 0;
    levels.value = Array(64).fill(0);
    startedAt = Date.now();
    const attempt = new AbortController();
    controller = attempt;
    try {
        scope = captureRecordingScope(props.assertCurrent);
        scope.assertCurrent('write');
        const instance = await startVoiceCapture({
            processorUrl: worklet, maxDurationMs: props.node.maxDurationMs, signal: attempt.signal, onEnd: ended,
            onLevel(peak, ms) {
                elapsed.value = ms;
                levels.value = [...levels.value.slice(1), Math.min(1, Math.sqrt(peak))];
                try { scope.assertCurrent('write'); }
                catch (cause) {
                    attempt.abort();
                    releasePane();
                    capture = undefined;
                    phase.value = 'ready';
                    error.value = cause instanceof Error ? cause.message : 'Recording stopped because workspace access changed.';
                }
            },
        });
        scope.assertCurrent('write');
        if (disposed || attempt.signal.aborted) return;
        capture = instance;
        phase.value = 'recording';
    } catch (cause) {
        attempt.abort();
        if (disposed || controller !== attempt) return;
        releasePane();
        controller = undefined;
        phase.value = 'ready';
        if (cause instanceof DOMException && cause.name === 'NotAllowedError') {
            error.value = 'Microphone access is off. Allow it in your browser’s site settings, then record again.';
        } else if (cause instanceof DOMException && cause.name === 'NotFoundError') {
            error.value = 'No microphone was found. Connect one, then record again.';
        } else if (cause instanceof DOMException && cause.name === 'NotSupportedError') {
            error.value = 'This browser could not open the microphone. Check your input device or try another browser.';
        } else {
            error.value = cause instanceof Error ? cause.message : 'The microphone could not be started.';
        }
    }
}
function cancelRequest() {
    releasePane();
    controller?.abort();
    controller = undefined;
    phase.value = 'ready';
}
function togglePause() {
    if (!active.value) return;
    try { scope.assertCurrent('write'); } catch (cause) {
        controller?.abort();
        releasePane();
        capture = undefined;
        phase.value = 'ready';
        error.value = cause instanceof Error ? cause.message : 'Workspace access changed.';
        return;
    }
    const pause = phase.value === 'recording';
    capture?.pause(pause);
    phase.value = pause ? 'paused' : 'recording';
}
function stop() {
    if (!active.value) return;
    phase.value = 'saving';
    capture?.stop();
}
function discard() {
    if (phase.value !== 'review' && phase.value !== 'retry') return;
    draft = null;
    clearRecoveryUrl();
    elapsed.value = 0;
    levels.value = Array(64).fill(0);
    error.value = '';
    phase.value = 'ready';
}
function guardLeaving(event: BeforeUnloadEvent) {
    if (!active.value && phase.value !== 'saving' && !draft) return;
    event.preventDefault();
    event.returnValue = '';
}
onMounted(() => {
    mounted.value = true;
    window.addEventListener('beforeunload', guardLeaving);
});
onBeforeUnmount(() => {
    disposed = true;
    releasePane();
    clearRecoveryUrl();
    window.removeEventListener('beforeunload', guardLeaving);
    // Stop capturing first; only an unchanged workspace can accept the final file.
    if (capture) capture.stop();
    else controller?.abort();
});
</script>

<template>
    <div class="audio-capture" data-portable-audio-capture>
        <section class="console" :aria-label="node.label" :data-phase="phase">
            <div class="display">
                <div class="display-top">
                    <span class="status" role="status"><i aria-hidden="true" />{{ recordingUnavailable && phase === 'ready' ? 'Recording unavailable' : stateLabel[phase] }}</span>
                    <span class="format">WAV <b>·</b> 16 kHz <b>·</b> Mono</span>
                </div>
                <div class="time" role="timer" aria-label="Recording time" aria-live="off">
                    {{ clock(elapsed) }}<span>.{{ Math.floor(elapsed / 100) % 10 }}</span>
                </div>
                <div class="wave" aria-hidden="true">
                    <i v-for="(level, i) in levels" :key="i" :style="{ height: `${2 + level * 54}px` }" />
                </div>
            </div>
            <div class="transport">
                <div class="buttons">
                    <button v-if="phase === 'ready'" type="button" class="action record" :disabled="disabled || !!pane.capturing.value || !!recordingUnavailable" @click="start">
                        <span class="record-dot" aria-hidden="true" />Record
                    </button>
                    <button v-if="phase === 'requesting'" type="button" class="action secondary" @click="cancelRequest">
                        <UIcon name="i-lucide-x" aria-hidden="true" />Cancel
                    </button>
                    <button v-if="active" type="button" class="action secondary" @click="togglePause">
                        <UIcon :name="phase === 'paused' ? 'i-lucide-play' : 'i-lucide-pause'" aria-hidden="true" />
                        {{ phase === 'paused' ? 'Resume' : 'Pause' }}
                    </button>
                    <button v-if="active || phase === 'saving'" type="button" class="action record" :disabled="busy" @click="stop">
                        <UIcon :name="phase === 'saving' ? 'i-lucide-loader-circle' : 'i-lucide-square'" aria-hidden="true" />
                        {{ phase === 'saving' ? 'Saving…' : node.saveMode === 'review' ? 'Stop' : 'Stop & save' }}
                    </button>
                    <button v-if="phase === 'review'" type="button" class="action record" @click="save()">Save to Files</button>
                    <button v-if="phase === 'review' || phase === 'retry'" type="button" class="action secondary" @click="discard">Discard</button>
                    <button v-if="phase === 'retry'" type="button" class="action record" @click="save()">
                        <UIcon name="i-lucide-save" aria-hidden="true" />Retry save
                    </button>
                    <a v-if="phase === 'retry' && recoveryUrl" class="action secondary" :href="recoveryUrl" :download="filename()">Download WAV</a>
                </div>
            </div>
        </section>
        <p v-if="error" class="feedback error" role="alert"><UIcon name="i-lucide-circle-alert" />{{ error }}</p>
        <p v-else-if="mounted && recordingUnavailable" class="feedback" role="status">{{ recordingUnavailable }}</p>
        <p v-else-if="feedback" class="feedback" role="status"><UIcon name="i-lucide-check" />{{ feedback }}</p>
    </div>
</template>
<style scoped>
.audio-capture {
    min-width: 0; container-type: inline-size;
    color: var(--ui-text); background: var(--ui-bg);
    --line: color-mix(in srgb, var(--ui-border) 50%, var(--ui-bg));
    --accent-wash: color-mix(in srgb, var(--ui-primary) 9%, var(--ui-bg));
    --mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.display-top, .transport, .buttons, .status, .action, .feedback { display: flex; align-items: center; }
.console { border: 1px solid var(--line); border-radius: clamp(13px, 2.6cqw, 21px); overflow: hidden; }
.display { position: relative; padding: clamp(16px, 3cqw, 24px) clamp(16px, 4cqw, 32px) clamp(16px, 3cqw, 24px);
    background: linear-gradient(125deg, var(--accent-wash), color-mix(in srgb, var(--ui-primary) 3%, var(--ui-bg)) 75%); }
.display-top, .transport { justify-content: space-between; gap: 12px; }
.status { gap: 7px; font-size: 12px; line-height: 1.4; font-weight: 650; }
.status i, .record-dot { display: inline-block; width: 8px; height: 8px; background: var(--ui-primary); border-radius: 50%; flex: none; }
.console[data-phase='recording'] .status i { background: var(--ui-error); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-error) 14%, transparent); }
.console[data-phase='paused'] .status i { background: var(--ui-warning); }
.format, .time { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.format { text-transform: uppercase; font-size: 10px; font-weight: 550; color: var(--ui-text-muted); letter-spacing: .045em; white-space: nowrap; }
.format b { font-weight: 400; padding: 0 .18em; }
.time { padding: clamp(20px, 3.9cqw, 32px) 0 4px; text-align: center; font-size: clamp(54px, 10cqw, 83px); font-weight: 500; letter-spacing: -.08em; line-height: 1.12; }
.time span { font-size: .46em; color: var(--ui-text-muted); letter-spacing: -.05em; margin-left: .075em; }
.wave { display: flex; align-items: center; justify-content: space-around; gap: 2px; height: 62px; overflow: hidden; border-block: 1px solid color-mix(in srgb, var(--ui-primary) 9%, transparent);
    background: repeating-linear-gradient(to right, color-mix(in srgb, var(--ui-primary) 10%, transparent) 0 1px, transparent 1px 12.5%),
        linear-gradient(to bottom, transparent calc(50% - .5px), color-mix(in srgb, var(--ui-primary) 18%, transparent) calc(50% - .5px) calc(50% + .5px), transparent calc(50% + .5px)); }
.wave i { display: block; min-width: 1px; width: 4px; border-radius: 4px; background: var(--ui-primary); }
.transport { justify-content: flex-end; flex-wrap: wrap; padding: clamp(16px, 3cqw, 23px) clamp(16px, 4cqw, 32px); border-top: 1px solid var(--line); }
.buttons { flex-wrap: wrap; justify-content: flex-end; gap: 8px; align-self: flex-end; }
.action { justify-content: center; gap: 8px; min-height: 44px; padding: 0 19px; border: 1px solid transparent; border-radius: 100px; font: inherit; font-size: 14px; font-weight: 650; cursor: pointer; }
.action.record { background: var(--ui-primary); color: var(--md-on-primary, var(--ui-text-inverted)); }
.record-dot { background: currentColor; width: 12px; height: 12px; }
.secondary { border-color: var(--line); background: var(--ui-bg); color: var(--ui-text); }
.action > [class*='iconify'] { width: 16px; height: 16px; }
.audio-capture button:disabled { cursor: default; opacity: .6; }
.audio-capture :is(button, input, audio):focus-visible { outline: 2px solid var(--ui-primary); outline-offset: 3px; }
.feedback { align-items: flex-start; gap: 7px; margin: 10px 0 0; font-size: 13px; color: var(--ui-text); overflow-wrap: anywhere; }
.feedback > [class*='iconify'] { flex: none; margin-top: 2px; color: var(--ui-success); }
.feedback.error, .feedback.error > [class*='iconify'] { color: var(--ui-error); }
@container (max-width: 465px) {
    .buttons { display: flex; justify-content: stretch; }
    .buttons .action { flex: 1; }
    .status { font-size: 11px; }
    .format { font-size: 9px; }
}
@container (max-width: 280px) {
    .display-top { flex-wrap: wrap; gap: 3px; }
    .buttons .action { padding-inline: 10px; }
}
</style>
