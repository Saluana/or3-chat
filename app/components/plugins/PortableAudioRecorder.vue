<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue';
import { liveQuery, type Subscription } from 'dexie';
import { useRuntimeConfig } from '#imports';
import { joinURL } from 'ufo';
import {
    captureRecordingScope, listRecordings, readRecordingAudio, saveRecording,
    type RecordingMetadata,
} from '~/composables/plugins/portable-recordings';
import {
    startVoiceCapture, type CapturedVoice, type CaptureEnd, type VoiceCapture,
} from '~/composables/plugins/voice-capture';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';

const props = defineProps<{ assertCurrent: () => void; /** Access paused: the current take is finished and saved, and no new one starts. */ paused?: boolean }>();
const worklet = joinURL(useRuntimeConfig().app.baseURL, 'audio/recorder-processor.js');
const nameId = useId();
type Phase = 'ready' | 'requesting' | 'recording' | 'paused' | 'saving' | 'retry';
const phase = ref<Phase>('ready');
const stateLabel: Record<Phase, string> = {
    ready: 'Ready to record', requesting: 'Waiting for microphone', recording: 'Recording',
    paused: 'Paused', saving: 'Saving to Files', retry: 'Recording unsaved',
};
const sessionName = ref('');
const elapsed = ref(0);
const levels = shallowRef<number[]>(Array(64).fill(0));
const recordings = shallowRef<RecordingMetadata[]>([]);
const loading = ref(true);
const feedback = ref('');
const error = ref('');
const libraryError = ref('');
const selectedId = ref('');
const playbackUrl = ref('');
const recoveryUrl = ref('');
const player = ref<HTMLAudioElement>();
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
let library: Subscription | undefined;
let capture: VoiceCapture | undefined;
let controller: AbortController | undefined;
let draft: CapturedVoice | null = null;
let startedAt = 0;
let disposed = false;
let playRequest = 0;

function setPlayer(element: unknown) {
    player.value = element instanceof HTMLAudioElement ? element : undefined;
}
function clearRecoveryUrl() {
    if (recoveryUrl.value) URL.revokeObjectURL(recoveryUrl.value);
    recoveryUrl.value = '';
}

function clock(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
}
function bytes(size: number) {
    return size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function filename() {
    const title = sessionName.value.trim().replace(/\.wav$/iu, '').replace(/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/gu, '-').replace(/^[. ]+|[. ]+$/gu, '').slice(0, 100);
    const d = new Date(startedAt);
    const digits = (value: number) => String(value).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${digits(d.getMonth() + 1)}-${digits(d.getDate())} ${digits(d.getHours())}.${digits(d.getMinutes())}.${digits(d.getSeconds())}`;
    return `${title || `Voice note ${stamp}`}.wav`;
}

function closePlayer() {
    playRequest++;
    player.value?.pause();
    selectedId.value = '';
    if (playbackUrl.value) URL.revokeObjectURL(playbackUrl.value);
    playbackUrl.value = '';
}
async function play(item: RecordingMetadata) {
    if (selectedId.value === item.id) { closePlayer(); return; }
    closePlayer();
    libraryError.value = '';
    const request = playRequest;
    selectedId.value = item.id;
    try {
        const blob = await readRecordingAudio(scope, item.id);
        scope.assertCurrent();
        if (disposed || request !== playRequest) return;
        playbackUrl.value = URL.createObjectURL(blob);
        await nextTick();
        if (request !== playRequest) return;
        try { await player.value?.play(); } catch (cause) {
            // Safari may require a second tap on the visible native play control.
            if (!(cause instanceof DOMException && cause.name === 'NotAllowedError')) throw cause;
        }
    } catch (cause) {
        if (disposed || request !== playRequest) return;
        closePlayer();
        libraryError.value = cause instanceof Error ? cause.message : 'This recording could not be played.';
    }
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
        const why = reason === 'limit' ? 'Five-minute limit reached. ' : reason === 'device' ? 'Audio input was interrupted. ' : '';
        feedback.value = `${why}Saved ${saved.name} to Files.`;
        sessionName.value = '';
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
    capture = undefined;
    controller = undefined;
    draft = clip;
    if (clip) {
        elapsed.value = clip.durationMs;
        void save(reason);
    } else if (!disposed) {
        phase.value = 'ready';
        error.value = 'No audio was captured. Check your microphone and record again.';
    }
}
async function start() {
    if (phase.value !== 'ready' || props.paused) return;
    closePlayer();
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
            processorUrl: worklet, signal: attempt.signal, onEnd: ended,
            onLevel(peak, ms) {
                elapsed.value = ms;
                levels.value = [...levels.value.slice(1), Math.min(1, Math.sqrt(peak))];
                try { scope.assertCurrent('write'); }
                catch (cause) {
                    attempt.abort();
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
    controller?.abort();
    controller = undefined;
    phase.value = 'ready';
}
function togglePause() {
    if (!active.value) return;
    try { scope.assertCurrent('write'); } catch (cause) {
        controller?.abort();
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
watch(() => props.paused, (paused) => {
    if (!paused) return;
    if (phase.value === 'requesting') cancelRequest();
    else stop();
});
function guardLeaving(event: BeforeUnloadEvent) {
    if (!active.value && phase.value !== 'saving' && !draft) return;
    event.preventDefault();
    event.returnValue = '';
}
onMounted(() => {
    mounted.value = true;
    window.addEventListener('beforeunload', guardLeaving);
    try {
        const origin = captureRecordingScope(props.assertCurrent);
        library = liveQuery(() => listRecordings(origin)).subscribe({
            next(items) {
                if (disposed) return;
                recordings.value = items;
                if (selectedId.value && !items.some(item => item.id === selectedId.value)) closePlayer();
                loading.value = false;
            },
            error(cause) {
                loading.value = false;
                libraryError.value = cause instanceof Error ? cause.message : 'Saved recordings could not be loaded.';
            },
        });
        scope = origin;
    } catch (cause) {
        loading.value = false;
        libraryError.value = cause instanceof Error ? cause.message : 'Workspace Files is unavailable.';
    }
});
onBeforeUnmount(() => {
    disposed = true;
    library?.unsubscribe();
    closePlayer();
    clearRecoveryUrl();
    window.removeEventListener('beforeunload', guardLeaving);
    // Stop capturing first; only an unchanged workspace can accept the final file.
    if (capture) capture.stop();
    else controller?.abort();
});
</script>

<template>
    <div class="voice-recorder">
        <div class="recorder-body">
            <header class="recorder-heading">
                <span class="app-glyph"><UIcon name="i-lucide-audio-lines" aria-hidden="true" /></span>
                <div>
                    <h1>Voice recorder</h1>
                    <p>Record a voice note and save it directly to Files.</p>
                </div>
            </header>

            <section class="console" aria-label="Microphone recorder" :data-phase="phase">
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
                    <div class="name-field">
                        <label :for="nameId">Recording name <span>(optional)</span></label>
                        <input :id="nameId" v-model="sessionName" type="text" maxlength="100" autocomplete="off"
                            placeholder="Untitled voice note" :disabled="phase === 'saving'" />
                    </div>
                    <div class="buttons">
                        <button v-if="phase === 'ready'" type="button" class="action record" :disabled="!!recordingUnavailable || paused" @click="start">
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
                            {{ phase === 'saving' ? 'Saving…' : 'Stop & save' }}
                        </button>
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

            <section class="library" aria-label="Saved recordings">
                <div class="library-heading">
                    <h2>Saved recordings</h2>
                    <span v-if="recordings.length">{{ recordings.length }} {{ recordings.length === 1 ? 'file' : 'files' }}</span>
                </div>
                <p class="library-hint">Attach a recording from Files to a chat with an audio-capable model.</p>
                <p v-if="libraryError" class="feedback error" role="alert">{{ libraryError }}</p>
                <p v-if="loading" class="library-wait or3-loading-delay" role="status">Loading recordings…</p>
                <div v-else-if="!recordings.length && !libraryError" class="empty">
                    <span class="empty-icon"><UIcon name="i-lucide-file-audio" aria-hidden="true" /></span>
                    <p>Your first recording will appear here.</p>
                </div>
                <ul v-else class="clips">
                    <li v-for="item in recordings" :key="item.id">
                        <button type="button" class="clip" :aria-expanded="selectedId === item.id"
                            :disabled="phase !== 'ready'" :aria-label="`${selectedId === item.id ? 'Close player for' : 'Play'} ${item.name}`" @click="play(item)">
                            <span class="play-icon"><UIcon :name="selectedId === item.id ? 'i-lucide-chevron-up' : 'i-lucide-play'" aria-hidden="true" /></span>
                            <span class="clip-info"><strong>{{ item.name }}</strong>
                                <small>{{ dateFormat.format(item.createdAt) }} <b>·</b> {{ bytes(item.size) }}</small>
                            </span>
                            <span class="duration">{{ item.durationMs < 1000 ? '<1 s' : clock(item.durationMs) }}</span>
                        </button>
                        <audio v-if="selectedId === item.id && playbackUrl" :ref="setPlayer" controls :src="playbackUrl"
                            :aria-label="`Playback for ${item.name}`" />
                        <small v-else-if="selectedId === item.id" class="library-wait or3-loading-delay" role="status">Loading audio…</small>
                    </li>
                </ul>
            </section>
        </div>
    </div>
</template>

<style scoped>
.voice-recorder {
    flex: 1; min-height: 0; overflow: auto; container-type: inline-size;
    color: var(--ui-text); background: var(--ui-bg);
    --line: color-mix(in srgb, var(--ui-border) 50%, var(--ui-bg));
    --accent-wash: color-mix(in srgb, var(--ui-primary) 9%, var(--ui-bg));
    --mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.recorder-body { box-sizing: border-box; width: 100%; max-width: 850px; padding: clamp(18px, 4cqw, 38px); margin: 0 auto; }
.recorder-heading, .display-top, .transport, .buttons, .library-heading, .clip, .empty, .feedback, .status, .action { display: flex; align-items: center; }
.recorder-heading { gap: 13px; margin-bottom: clamp(19px, 3cqw, 28px); }
.app-glyph, .empty-icon, .play-icon { display: inline-grid; place-items: center; flex: none; }
.app-glyph { width: 48px; height: 48px; border-radius: 14px; background: var(--accent-wash); color: var(--ui-primary); }
.app-glyph > * { width: 26px; height: 26px; }
.recorder-heading h1, .library h2, .recorder-heading p, .empty p, .library-hint { margin: 0; }
.recorder-heading h1 { font-size: clamp(23px, 4cqw, 30px); line-height: 1.15; letter-spacing: -.035em; font-weight: 700; }
.recorder-heading p, .library-hint { color: var(--ui-text-muted); font-size: 13px; line-height: 1.5; }
.recorder-heading p { margin-top: 4px; }
.console { border: 1px solid var(--line); border-radius: clamp(13px, 2.6cqw, 21px); overflow: hidden; }
.display { position: relative; padding: clamp(16px, 3cqw, 24px) clamp(16px, 4cqw, 32px) clamp(16px, 3cqw, 24px);
    background: linear-gradient(125deg, var(--accent-wash), color-mix(in srgb, var(--ui-primary) 3%, var(--ui-bg)) 75%); }
.display-top, .transport, .library-heading { justify-content: space-between; gap: 12px; }
.status { gap: 7px; font-size: 12px; line-height: 1.4; font-weight: 650; }
.status i, .record-dot { display: inline-block; width: 8px; height: 8px; background: var(--ui-primary); border-radius: 50%; flex: none; }
.console[data-phase='recording'] .status i { background: var(--ui-error); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-error) 14%, transparent); }
.console[data-phase='paused'] .status i { background: var(--ui-warning); }
.format, .duration, .time { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.format { text-transform: uppercase; font-size: 10px; font-weight: 550; color: var(--ui-text-muted); letter-spacing: .045em; white-space: nowrap; }
.format b, .clip-info b { font-weight: 400; padding: 0 .18em; }
.time { padding: clamp(20px, 3.9cqw, 32px) 0 4px; text-align: center; font-size: clamp(54px, 10cqw, 83px); font-weight: 500; letter-spacing: -.08em; line-height: 1.12; }
.time span { font-size: .46em; color: var(--ui-text-muted); letter-spacing: -.05em; margin-left: .075em; }
.wave { display: flex; align-items: center; justify-content: space-around; gap: 2px; height: 62px; overflow: hidden; border-block: 1px solid color-mix(in srgb, var(--ui-primary) 9%, transparent);
    background: repeating-linear-gradient(to right, color-mix(in srgb, var(--ui-primary) 10%, transparent) 0 1px, transparent 1px 12.5%),
        linear-gradient(to bottom, transparent calc(50% - .5px), color-mix(in srgb, var(--ui-primary) 18%, transparent) calc(50% - .5px) calc(50% + .5px), transparent calc(50% + .5px)); }
.wave i { display: block; min-width: 1px; width: 4px; border-radius: 4px; background: var(--ui-primary); }
.transport { flex-wrap: wrap; padding: clamp(16px, 3cqw, 23px) clamp(16px, 4cqw, 32px); border-top: 1px solid var(--line); }
.name-field { flex: 1 1 160px; min-width: 0; max-width: 270px; }
.name-field label { display: block; font-size: 12px; font-weight: 650; margin-bottom: 5px; }
.name-field label span { font-weight: 400; color: var(--ui-text-muted); }
.name-field input { box-sizing: border-box; width: 100%; font: inherit; font-size: 14px; padding: 9px 12px; color: var(--ui-text); background: var(--ui-bg); border: 1px solid var(--line); border-radius: 8px; }
.name-field input::placeholder { color: var(--ui-text-muted); }
.buttons { flex-wrap: wrap; justify-content: flex-end; gap: 8px; align-self: flex-end; }
.action { justify-content: center; gap: 8px; min-height: 44px; padding: 0 19px; border: 1px solid transparent; border-radius: 100px; font: inherit; font-size: 14px; font-weight: 650; cursor: pointer; }
.action.record { background: var(--ui-primary); color: var(--md-on-primary, var(--ui-text-inverted)); }
.record-dot { background: currentColor; width: 12px; height: 12px; }
.secondary { border-color: var(--line); background: var(--ui-bg); color: var(--ui-text); }
.action > [class*='iconify'] { width: 16px; height: 16px; }
.voice-recorder button:disabled { cursor: default; opacity: .6; }
.voice-recorder :is(button, input, audio):focus-visible { outline: 2px solid var(--ui-primary); outline-offset: 3px; }
.library { margin-top: clamp(24px, 4cqw, 36px); }
.library-heading h2 { font-size: 18px; letter-spacing: -.025em; line-height: 1.3; }
.library-heading > span { color: var(--ui-text-muted); font-size: 12px; white-space: nowrap; }
.library-hint { margin-top: 4px; margin-bottom: 14px; }
.empty, .clips { margin: 0; border: 1px solid var(--line); border-radius: 12px; }
.empty { gap: 13px; padding: 18px; }
.empty-icon, .play-icon { width: 37px; height: 37px; border-radius: 10px; color: var(--ui-text-muted); background: var(--ui-bg-muted); }
.empty-icon > *, .play-icon > * { width: 18px; height: 18px; }
.empty p, .library-wait { font-size: 13px; color: var(--ui-text-muted); }
.clips { list-style: none; padding: 0; overflow: hidden; }
.clips li + li { border-top: 1px solid var(--line); }
.clip { width: 100%; text-align: start; font: inherit; border: 0; color: inherit; background: transparent; gap: 12px; cursor: pointer; padding: 13px 16px; }
.clip:hover, .clip[aria-expanded='true'] { background: color-mix(in srgb, var(--ui-primary) 4%, var(--ui-bg)); }
.play-icon { border-radius: 50%; background: var(--accent-wash); color: var(--ui-primary); }
.clip-info { display: flex; flex-direction: column; min-width: 0; gap: 2px; }
.clip-info strong { overflow-wrap: anywhere; font-size: 14px; font-weight: 600; }
.clip-info small, .duration { color: var(--ui-text-muted); font-size: 11px; }
.duration { margin-inline-start: auto; }
.clips audio { display: block; width: calc(100% - 32px); height: 40px; margin: 0 16px 14px; }
.clips .library-wait { display: block; min-height: 54px; padding: 0 16px 12px; }
.feedback { align-items: flex-start; gap: 7px; margin: 10px 0 0; font-size: 13px; color: var(--ui-text); overflow-wrap: anywhere; }
.feedback > [class*='iconify'] { flex: none; margin-top: 2px; color: var(--ui-success); }
.feedback.error, .feedback.error > [class*='iconify'] { color: var(--ui-error); }
@container (max-width: 465px) {
    .recorder-body { padding: 19px 15px; }
    .recorder-heading { gap: 10px; }
    .app-glyph { width: 40px; height: 40px; border-radius: 11px; }
    .recorder-heading p { font-size: 12px; }
    .transport { display: grid; grid-template-columns: minmax(0, 1fr); gap: 13px; }
    .name-field { max-width: none; }
    .name-field input { font-size: 16px; }
    .buttons { display: flex; justify-content: stretch; }
    .buttons .action { flex: 1; }
    .status { font-size: 11px; }
    .format { font-size: 9px; }
    .empty { padding: 14px; }
}
@container (max-width: 280px) {
    .display-top { flex-wrap: wrap; gap: 3px; }
    .recorder-body { padding-inline: 9px; }
    .buttons .action { padding-inline: 10px; }
}
</style>
