// A silent Web Audio sink. Convert the device's native sample rate to mono PCM
// on the audio thread and transfer one small block to the host every 100 ms.
class VoiceRecorderProcessor extends AudioWorkletProcessor {
    constructor({ processorOptions }) {
        super();
        this.rate = processorOptions.rate;
        this.maxFrames = processorOptions.maxFrames;
        this.buffer = new DataView(new ArrayBuffer(this.rate / 10 * 2));
        this.frames = 0;
        this.offset = 0;
        this.weight = 0;
        this.sum = 0;
        this.peak = 0;
        this.paused = false;
        this.ended = false;
        this.port.onmessage = ({ data }) => {
            if (data === 'stop') this.finish('stop');
            if (data === 'pause') { this.flush(); this.paused = true; }
            if (data === 'resume') this.paused = false;
        };
    }

    flush() {
        if (!this.offset) return;
        const pcm = this.buffer.buffer.slice(0, this.offset);
        this.port.postMessage({ pcm, peak: this.peak }, [pcm]);
        this.offset = 0;
        this.peak = 0;
    }

    finish(reason) {
        if (this.ended) return;
        this.ended = true;
        this.flush();
        this.port.postMessage({ end: reason });
    }

    process(inputs) {
        if (this.ended) return false;
        const channel = inputs[0]?.[0];
        if (this.paused || !channel) return true;
        for (const sample of channel) {
            // Integrate over each output sample interval, including fractional
            // boundaries at device rates such as 44.1 kHz.
            let weight = this.rate;
            while (weight > 0) {
                const portion = Math.min(weight, sampleRate - this.weight);
                this.sum += sample * portion;
                this.weight += portion;
                weight -= portion;
                if (this.weight < sampleRate) continue;
                const value = Math.max(-1, Math.min(1, this.sum / sampleRate));
                this.buffer.setInt16(this.offset, Math.round(value * (value < 0 ? 32768 : 32767)), true);
                this.peak = Math.max(this.peak, Math.abs(value));
                this.offset += 2;
                this.frames++;
                this.weight = 0;
                this.sum = 0;
                if (this.offset === this.buffer.byteLength) this.flush();
                if (this.frames === this.maxFrames) { this.finish('limit'); return false; }
            }
        }
        return true;
    }
}

registerProcessor('or3-voice-recorder', VoiceRecorderProcessor);
