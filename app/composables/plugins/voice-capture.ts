const RATE = 16_000;
const MAX_FRAMES = RATE * 60 * 5;

export type CaptureEnd = 'stop' | 'limit' | 'device';
export interface CapturedVoice {
    blob: Blob;
    durationMs: number;
}
export interface VoiceCapture {
    pause(paused: boolean): void;
    stop(): void;
}

function wav(blocks: ArrayBuffer[], frames: number): CapturedVoice {
    const header = new ArrayBuffer(44);
    const view = new DataView(header);
    const tag = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    tag(0, 'RIFF');
    view.setUint32(4, 36 + frames * 2, true);
    tag(8, 'WAVE');
    tag(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, RATE, true);
    view.setUint32(28, RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    tag(36, 'data');
    view.setUint32(40, frames * 2, true);
    return { blob: new Blob([header, ...blocks], { type: 'audio/wav' }), durationMs: Math.max(1, Math.round(frames / RATE * 1000)) };
}

/** Call from a user gesture. Aborting also stops a stream from a late permission dialog. */
export async function startVoiceCapture(options: {
    processorUrl: string;
    maxDurationMs?: number;
    signal: AbortSignal;
    onLevel(peak: number, durationMs: number): void;
    onEnd(clip: CapturedVoice | null, reason: CaptureEnd): void;
}): Promise<VoiceCapture> {
    options.signal.throwIfAborted();
    const browser: { isSecureContext?: boolean; navigator: { mediaDevices?: Partial<MediaDevices> } } = window;
    const mediaDevices = browser.navigator.mediaDevices;
    if (!browser.isSecureContext || !mediaDevices?.getUserMedia) {
        throw new Error('Open OR3 over HTTPS or localhost to use the microphone.');
    }
    if (typeof AudioContext === 'undefined' || typeof AudioWorkletNode === 'undefined') {
        throw new Error('This browser cannot record audio. Try a current version of Safari, Chrome or Firefox.');
    }
    const context = new AudioContext();
    let stream: MediaStream | undefined;
    let source: MediaStreamAudioSourceNode | undefined;
    let node: AudioWorkletNode | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let stopping: CaptureEnd | undefined;
    let frames = 0;
    const blocks: ArrayBuffer[] = [];

    function release() {
        if (closed) return;
        closed = true;
        clearTimeout(timeout);
        options.signal.removeEventListener('abort', release);
        stream?.getTracks().forEach(track => track.stop());
        source?.disconnect();
        node?.disconnect();
        node?.port.close();
        if (context.state !== 'closed') void context.close().catch(() => {});
    }
    function finish(reason: CaptureEnd) {
        if (closed) return;
        release();
        options.onEnd(frames ? wav(blocks, frames) : null, reason);
    }
    function stop(reason: CaptureEnd) {
        if (closed || stopping) return;
        stopping = reason;
        // The microphone is released immediately. The port can still deliver
        // its final partial block before the context is closed.
        stream?.getTracks().forEach(track => track.stop());
        node?.port.postMessage('stop');
        // An interrupted audio thread may no longer answer the flush request.
        timeout = setTimeout(() => finish(reason), 400);
    }
    options.signal.addEventListener('abort', release, { once: true });
    try {
        await Promise.all([
            context.resume(),
            context.audioWorklet.addModule(options.processorUrl),
            mediaDevices.getUserMedia({ audio: { channelCount: 1 } }).then(acquired => {
                if (closed) {
                    acquired.getTracks().forEach(track => track.stop());
                    throw new DOMException('Recording cancelled.', 'AbortError');
                }
                stream = acquired;
            }),
        ]);
        options.signal.throwIfAborted();
        const track = stream?.getAudioTracks()[0];
        if (!track || track.readyState === 'ended') throw new Error('The microphone disconnected before recording began.');
        source = context.createMediaStreamSource(stream!);
        node = new AudioWorkletNode(context, 'or3-pcm-capture', {
            channelCount: 1,
            channelCountMode: 'explicit',
            processorOptions: { rate: RATE, maxFrames: Math.min(MAX_FRAMES, Math.max(RATE, Math.round((options.maxDurationMs ?? 300000) * RATE / 1000))) },
        });
        node.port.onmessage = ({ data }) => {
            if (closed) return;
            if (data.pcm instanceof ArrayBuffer) {
                blocks.push(data.pcm);
                frames += data.pcm.byteLength / 2;
                options.onLevel(data.peak, frames / RATE * 1000);
            } else if (data.end) finish(stopping ?? (data.end === 'limit' ? 'limit' : 'stop'));
        };
        node.onprocessorerror = () => finish('device');
        track.addEventListener('ended', () => stop('device'), { once: true });
        context.onstatechange = () => {
            if (context.state !== 'running' && !closed) stop('device');
        };
        source.connect(node);
        node.connect(context.destination); // The processor never supplies output samples.
        return {
            pause(paused) {
                if (closed || stopping) return;
                node?.port.postMessage(paused ? 'pause' : 'resume');
                track.enabled = !paused;
            },
            stop: () => stop('stop'),
        };
    } catch (error) {
        release();
        throw error;
    }
}
