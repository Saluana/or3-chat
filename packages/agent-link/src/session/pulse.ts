import { SILENCE_MS } from '../contract/index.ts';

/** Notices a connection that died without saying so. */
export function keepPulse(ping: () => void, silent: () => void, silenceMs = SILENCE_MS) {
    let last = Date.now();
    let asked = Date.now();
    const timer = setInterval(() => {
        const now = Date.now();
        const waited = now - asked;
        // A much longer wait means this computer was asleep, so ask once more before giving up.
        if (now - last >= silenceMs && asked > last && waited >= silenceMs / 3 && waited < silenceMs) silent();
        else if (now - Math.max(last, asked) >= silenceMs / 3) {
            asked = now;
            ping();
        }
    }, silenceMs / 9);
    (timer as { unref?: () => void }).unref?.();
    return { heard: () => void (last = Date.now()), stop: () => clearInterval(timer) };
}
