import type { PortableAudioCaptureMetadata } from './portable-media';

export interface PaneCaptureStatus {
    phase: 'idle' | 'requesting' | 'recording' | 'paused' | 'stopping' | 'draft' | 'saving';
    elapsedMs: number;
    level: number;
    saved?: PortableAudioCaptureMetadata;
    error?: string;
    reason?: 'stop' | 'limit' | 'device';
}
export interface PanePlaybackStatus {
    id: string | null;
    phase: 'idle' | 'loading' | 'playing' | 'paused' | 'ended';
    elapsedMs: number;
    durationMs: number;
}
/** Each operation resolves to PluginResult<Result>. Audio bytes stay in the host. */
export interface PaneMediaOperations {
    'capture.start': [{ maxDurationMs?: number; saveMode?: 'automatic' | 'review'; filename?: string }, PaneCaptureStatus];
    'capture.status': [{}, PaneCaptureStatus];
    'capture.pause': [{}, PaneCaptureStatus];
    'capture.resume': [{}, PaneCaptureStatus];
    'capture.stop': [{}, PaneCaptureStatus];
    'capture.discard': [{}, PaneCaptureStatus];
    'capture.save': [{ filename?: string }, PortableAudioCaptureMetadata];
    'capture.download': [{ filename?: string }, null];
    'playback.open': [{ id: string }, PanePlaybackStatus];
    'playback.status': [{}, PanePlaybackStatus];
    'playback.pause': [{}, PanePlaybackStatus];
    'playback.resume': [{}, PanePlaybackStatus];
    'playback.seek': [{ elapsedMs: number }, PanePlaybackStatus];
    'playback.close': [{}, PanePlaybackStatus];
}
