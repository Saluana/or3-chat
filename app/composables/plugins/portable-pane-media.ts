import { liveQuery, type Subscription } from 'dexie';
import type { PaneCaptureStatus, PanePlaybackStatus, PluginErrorCode, PluginResult } from '@or3/plugin-sdk';
import { captureRecordingScope, listRecordings, readRecordingAudio, saveRecording } from './portable-recordings';
import { startVoiceCapture, type CapturedVoice, type VoiceCapture } from './voice-capture';

type Grant = 'media.microphone.record' | 'media.captures.play';
type Scope = ReturnType<typeof captureRecordingScope>;
const microphone = 'media.microphone.record';
const playback = 'media.captures.play';
const idle = (): PaneCaptureStatus => ({ phase: 'idle', elapsedMs: 0, level: 0 });
const emptyPlayer = (): PanePlaybackStatus => ({ id: null, phase: 'idle', elapsedMs: 0, durationMs: 0 });

// Shared hardware and one playing audio track per document, independent of iframe count.
let captureOwner: symbol | undefined;
let stopPlayback: (() => void) | undefined;

class PaneMediaError extends Error {
    constructor(readonly code: PluginErrorCode, message: string) { super(message); }
}
function fail(message: string, code: PluginErrorCode = 'invalid-input'): never { throw new PaneMediaError(code, message); }
function filename(value: unknown, time: number) {
    if (value !== undefined && (typeof value !== 'string' || value.length > 500)) fail('Use a filename of at most 500 characters.');
    const title = (typeof value === 'string' ? value.trim() : '').replace(/\.wav$/iu, '')
        .replace(/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/gu, '-').replace(/^[. ]+|[. ]+$/gu, '').slice(0, 100);
    return (title || 'Audio ' + new Date(time).toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '.')) + '.wav';
}

export function createPaneMedia(options: {
    processorUrl: string;
    assertGrant(grant: Grant): void;
    /** Consume the host's confirmation for this specific user-initiated operation. */
    consumeUserActivation(): boolean;
}) {
    const owner = Symbol('pane media');
    let disposed = false;
    let status = idle();
    let scope: Scope | undefined;
    let capture: VoiceCapture | undefined;
    let controller: AbortController | undefined;
    let draft: CapturedVoice | null = null;
    let finishing = false;
    let startedAt = 0;
    let captureTimer: ReturnType<typeof setInterval> | undefined;
    let playerTimer: ReturnType<typeof setInterval> | undefined;
    let downloadTimer: ReturnType<typeof setTimeout> | undefined;
    let downloadUrl = '';
    let player: HTMLAudioElement | undefined;
    let playScope: Scope | undefined;
    let playId: string | null = null;
    let playGeneration = 0;
    let playUrl = '';
    let subscription: Subscription | undefined;

    function assertGrant(grant: Grant) {
        if (disposed) fail('This plugin pane has closed.', 'stale-context');
        try { options.assertGrant(grant); }
        catch (error) { fail(error instanceof Error ? error.message : 'Media permission changed.', 'permission-denied'); }
    }
    function confirm() {
        if (!options.consumeUserActivation()) fail('Use the control in the plugin pane and approve the request.', 'permission-denied');
    }
    function revokeDownload() {
        clearTimeout(downloadTimer);
        if (downloadUrl) URL.revokeObjectURL(downloadUrl);
        downloadUrl = '';
    }
    function clearCapture() {
        clearInterval(captureTimer);
        controller?.abort();
        controller = undefined;
        capture = undefined;
        scope = undefined;
        draft = null;
        status = idle();
        if (captureOwner === owner) captureOwner = undefined;
        revokeDownload();
    }
    function clearPlayer() {
        ++playGeneration;
        clearInterval(playerTimer);
        subscription?.unsubscribe();
        subscription = undefined;
        player?.pause();
        player?.removeAttribute('src');
        player?.load();
        player = undefined;
        playId = null;
        playScope = undefined;
        if (playUrl) URL.revokeObjectURL(playUrl);
        playUrl = '';
        if (stopPlayback === clearPlayer) stopPlayback = undefined;
    }
    function playerStatus(): PanePlaybackStatus {
        if (!playId) return emptyPlayer();
        const phase = !player ? 'loading' : player.ended ? 'ended' : player.paused ? 'paused' : 'playing';
        return { id: playId, phase, elapsedMs: Math.round((player?.currentTime || 0) * 1000),
            durationMs: Number.isFinite(player?.duration) ? Math.round(player!.duration * 1000) : 0 };
    }
    async function saveDraft(name: string) {
        if (!scope || !draft || status.phase !== 'draft') fail('Finish recording first.');
        scope.assertCurrent('write');
        const origin = scope;
        status.phase = 'saving';
        try {
            const saved = await saveRecording(origin, new File([draft.blob], name, { type: 'audio/wav' }), draft.durationMs);
            origin.assertCurrent();
            if (scope !== origin) fail('The recording session changed.');
            clearCapture();
            status.saved = saved;
            return saved;
        } catch (cause) {
            if (scope === origin) {
                status.phase = 'draft';
                status.error = cause instanceof Error ? cause.message : 'The recording could not be saved.';
            }
            throw cause;
        }
    }
    function start(args: Record<string, unknown>) {
        const { maxDurationMs, saveMode } = args;
        if (saveMode !== undefined && saveMode !== 'automatic' && saveMode !== 'review') fail('Choose a valid save mode.');
        const name = filename(args.filename, Date.now());
        if (maxDurationMs !== undefined && (typeof maxDurationMs !== 'number' || !Number.isInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > 300000)) fail('Choose a recording length from one second to five minutes.');
        if (captureOwner || status.phase !== 'idle') fail('Finish or discard the current recording first.');
        confirm();
        scope = captureRecordingScope(() => assertGrant(microphone));
        scope.assertCurrent('write');
        stopPlayback?.();
        captureOwner = owner;
        const attempt = new AbortController();
        controller = attempt;
        status = { ...idle(), phase: 'requesting' };
        startedAt = Date.now();
        captureTimer = setInterval(() => {
            try { scope?.assertCurrent(['requesting', 'recording', 'paused'].includes(status.phase) ? 'write' : undefined); }
            catch { clearCapture(); return; }
            if (Date.now() - startedAt > 10 * 60_000) {
                if (status.phase === 'recording' || status.phase === 'paused') capture?.stop();
                else if (status.phase === 'requesting') clearCapture();
            }
        }, 500);
        void startVoiceCapture({ processorUrl: options.processorUrl, signal: attempt.signal,
            maxDurationMs: typeof maxDurationMs === 'number' ? maxDurationMs : undefined,
            onLevel(peak, ms) {
                if (controller !== attempt) return;
                status.level = Math.min(1, Math.sqrt(peak));
                status.elapsedMs = Math.round(ms);
            },
            onEnd(clip, reason) {
                if (attempt.signal.aborted || controller !== attempt) return;
                if (!clip) { clearCapture(); return; }
                draft = clip;
                capture = undefined;
                status = { phase: 'draft', elapsedMs: clip.durationMs, reason, level: 0 };
                if (saveMode === 'automatic' || finishing) void saveDraft(name).catch(() => { /* The draft and error remain available for recovery. */ });
            },
        }).then(device => {
            attempt.signal.throwIfAborted();
            scope?.assertCurrent('write');
            if (status.phase === 'requesting') { capture = device; status.phase = 'recording'; }
        }).catch(cause => {
            if (controller !== attempt) return;
            clearCapture();
            status.error = cause instanceof Error ? cause.message : 'The microphone could not be opened.';
        });
        return { ...status };
    }

    async function openPlayer(id: unknown) {
        if (typeof id !== 'string' || !id.trim() || id.length > 150) fail('Select a saved recording.');
        if (captureOwner) fail('Finish the current recording before playing audio.');
        confirm();
        stopPlayback?.();
        playScope = captureRecordingScope(() => assertGrant(playback));
        const origin = playScope;
        const request = ++playGeneration;
        stopPlayback = clearPlayer;
        playId = id;
        try {
            const blob = await readRecordingAudio(origin, id);
            origin.assertCurrent();
            if (request !== playGeneration) fail('Playback was cancelled.');
            subscription = liveQuery(() => listRecordings(origin, id)).subscribe({
                next(rows) { if (!rows.length && request === playGeneration) clearPlayer(); },
                error() { if (request === playGeneration) clearPlayer(); },
            });
            playerTimer = setInterval(() => { try { origin.assertCurrent(); } catch { clearPlayer(); } }, 500);
            playUrl = URL.createObjectURL(blob);
            player = new Audio(playUrl);
            await player.play();
            origin.assertCurrent();
            if (request !== playGeneration) fail('Playback was cancelled.');
            return playerStatus();
        } catch (cause) {
            if (request === playGeneration) clearPlayer();
            throw cause;
        }
    }

    async function request(action: string, payload?: unknown): Promise<PluginResult<unknown>> {
        try {
            const args = (payload ?? {}) as Record<string, unknown>;
            if (typeof args !== 'object' || Array.isArray(args)) fail('Invalid media options.');
            if (action.startsWith('playback.')) {
                assertGrant(playback);
                playScope?.assertCurrent();
                if (action === 'playback.open') return { ok: true, value: await openPlayer(args.id) };
                if (action === 'playback.close') clearPlayer();
                else if (action === 'playback.status') { /* Snapshot below. */ }
                else if (!player) fail('Open a recording first.');
                else if (action === 'playback.pause') player.pause();
                else if (action === 'playback.resume') await player.play();
                else if (action === 'playback.seek') {
                    if (typeof args.elapsedMs !== 'number' || !Number.isFinite(args.elapsedMs) || args.elapsedMs < 0 || !Number.isFinite(player.duration)) fail('Choose a valid playback position.');
                    player.currentTime = Math.min(args.elapsedMs / 1000, player.duration);
                } else fail('Unknown playback operation.');
                return { ok: true, value: playerStatus() };
            }
            assertGrant(microphone);
            scope?.assertCurrent();
            if (action === 'capture.start') return { ok: true, value: start(args) };
            if (action === 'capture.status') return { ok: true, value: { ...status } };
            if (action === 'capture.discard') {
                if (status.phase === 'saving') fail('A save is in progress.');
                clearCapture();
            } else if (action === 'capture.pause' || action === 'capture.resume') {
                if (!capture || !['recording','paused'].includes(status.phase)) fail('There is no active recording.');
                const paused = action === 'capture.pause';
                capture.pause(paused);
                status.phase = paused ? 'paused' : 'recording';
            } else if (action === 'capture.stop') {
                if (!capture || !['recording','paused'].includes(status.phase)) fail('There is no active recording.');
                status.phase = 'stopping';
                capture.stop();
            } else if (action === 'capture.save' || action === 'capture.download') {
                if (!draft || !scope || status.phase !== 'draft') fail('Finish recording first.');
                const name = filename(args.filename, startedAt);
                if (action === 'capture.download') {
                    confirm();
                    revokeDownload();
                    downloadUrl = URL.createObjectURL(draft.blob);
                    const link = document.createElement('a');
                    link.href = downloadUrl;
                    link.download = name;
                    link.click();
                    downloadTimer = setTimeout(revokeDownload, 30000);
                    return { ok: true, value: null };
                }
                return { ok: true, value: await saveDraft(name) };
            } else fail('Unknown capture operation.');
            return { ok: true, value: { ...status } };
        } catch (error) {
            return { ok: false, error: { code: error instanceof PaneMediaError ? error.code : 'host-unavailable', message: error instanceof Error ? error.message : 'Media operation failed.', retryable: false } };
        }
    }
    /** The pane can no longer be used: keep what was recorded so far in Files. */
    function finish() {
        finishing = true;
        if (status.phase === 'draft') void saveDraft(filename(undefined, startedAt)).catch(() => { /* The draft remains. */ });
        else if (capture && ['recording', 'paused'].includes(status.phase)) {
            status.phase = 'stopping';
            capture.stop();
        } else if (status.phase === 'requesting') clearCapture();
        clearPlayer();
    }
    return { request, finish, dispose() { disposed = true; clearCapture(); clearPlayer(); } };
}
