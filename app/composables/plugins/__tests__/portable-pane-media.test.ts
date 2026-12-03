import { afterEach, describe, expect, it, vi } from 'vitest';
import type { startVoiceCapture } from '../voice-capture';
import { createPaneMedia } from '../portable-pane-media';

const fake = vi.hoisted(() => ({
    start: vi.fn<typeof startVoiceCapture>(),
    save: vi.fn(async (_scope: unknown, file: File, durationMs: number) => ({ id: 'clip', name: file.name, durationMs })),
    read: vi.fn(),
}));
vi.mock('../voice-capture', () => ({ startVoiceCapture: fake.start }));
vi.mock('../portable-recordings', () => ({
    captureRecordingScope: (assertCurrent: () => void) => ({ assertCurrent }), saveRecording: fake.save, readRecordingAudio: fake.read,
}));

function pane() {
    const grant = vi.fn();
    const gesture = vi.fn(() => true);
    return { ...createPaneMedia({ processorUrl: '/worklet.js', assertGrant: grant, consumeUserActivation: gesture }), grant, gesture };
}
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
describe('headless pane media', () => {
    it('isolates devices between panes and preserves a recoverable draft after a failed save', async () => {
        fake.start.mockImplementation(async ({ onEnd }) => ({ pause() {}, stop() {
            onEnd({ blob: new Blob(['recording']), durationMs: 1400 }, 'stop');
        } }));
        const first = pane(), second = pane();
        try {
            first.gesture.mockReturnValueOnce(false);
            expect((await first.request('capture.start')).ok).toBe(false);
            expect(fake.start).not.toHaveBeenCalled();
            expect((await first.request('capture.start')).ok).toBe(true);
            expect((await second.request('capture.start')).ok).toBe(false);
            expect((await second.request('playback.open', { id: 'clip' })).ok).toBe(false);
            expect((await first.request('capture.pause')).ok).toBe(true);
            expect((await first.request('capture.resume')).ok).toBe(true);
            expect(await first.request('capture.stop')).toMatchObject({ ok: true, value: { phase: 'draft' } });
            fake.save.mockRejectedValueOnce(new Error('Storage full'));
            expect((await first.request('capture.save')).ok).toBe(false);
            expect(await first.request('capture.status')).toMatchObject({ ok: true, value: { phase: 'draft', error: 'Storage full' } });
            expect(await first.request('capture.save', { filename: 'Take 2' })).toMatchObject({ ok: true, value: { name: 'Take 2.wav' } });
            expect((await second.request('capture.start')).ok).toBe(true);
        } finally { first.dispose(); second.dispose(); }
    });
    it('can cancel a pending browser permission prompt without reactivating a late device', async () => {
        const owner = pane();
        let release!: (device: { pause(): void; stop(): void }) => void;
        let signal: AbortSignal | undefined;
        fake.start.mockImplementation(options => {
            signal = options.signal;
            return new Promise(resolve => { release = resolve; });
        });
        try {
            expect(await owner.request('capture.start')).toMatchObject({ value: { phase: 'requesting' } });
            await owner.request('capture.discard');
            release({ pause() {}, stop() {} });
            expect(signal?.aborted).toBe(true);
            expect(await owner.request('capture.status')).toMatchObject({ value: { phase: 'idle' } });
        } finally { owner.dispose(); }
    });
    it('automatically saves a take that reaches its limit and reports its workspace file', async () => {
        const owner = pane();
        let end!: Parameters<typeof startVoiceCapture>[0]['onEnd'];
        fake.start.mockImplementation(async options => { end = options.onEnd; return { pause() {}, stop() {} }; });
        try {
            await owner.request('capture.start', { saveMode: 'automatic', filename: 'Field note' });
            end({ blob: new Blob(['audio']), durationMs: 1000 }, 'limit');
            await vi.waitFor(async () => {
                expect(await owner.request('capture.status')).toMatchObject({ value: { phase: 'idle', saved: { name: 'Field note.wav' } } });
            });
            expect(fake.save).toHaveBeenCalledOnce();
        } finally { owner.dispose(); }
    });
    it('releases a paused microphone and discards the draft when its workspace authority changes', async () => {
        vi.useFakeTimers();
        const owner = pane();
        let signal: AbortSignal | undefined;
        fake.start.mockImplementation(async options => { signal = options.signal; return { pause() {}, stop() {} }; });
        try {
            await owner.request('capture.start');
            await owner.request('capture.pause');
            owner.grant.mockImplementation(() => { throw new Error('Workspace changed.'); });
            await vi.advanceTimersByTimeAsync(600);
            expect(signal?.aborted).toBe(true);
            expect((await owner.request('capture.download')).ok).toBe(false);
            owner.grant.mockReset();
            expect(await owner.request('capture.status')).toMatchObject({ value: { phase: 'idle' } });
        } finally { owner.dispose(); }
    });
    it('rechecks file access and the user gesture before fetching playback bytes', async () => {
        const owner = pane();
        try {
            owner.gesture.mockReturnValue(false);
            expect((await owner.request('playback.open', { id: 'clip' })).ok).toBe(false);
            expect(fake.read).not.toHaveBeenCalled();
            expect(owner.grant).toHaveBeenCalledWith('media.captures.play');
        } finally { owner.dispose(); }
    });
});
