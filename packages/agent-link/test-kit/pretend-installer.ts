import { InstallError, type AgentInstaller } from '../src/contract/index.ts';

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
    }, { once: true });
});

/** Walks through every step without touching anything. `ends` chooses how it goes. */
export function pretendInstaller(
    agentKey: string, name: string, { ends = 'ready', stepMs = 400 }: { ends?: 'ready' | 'needs_sign_in' | 'failed'; stepMs?: number } = {},
): AgentInstaller & { ends: 'ready' | 'needs_sign_in' | 'failed' } {
    return {
        agentKey,
        ends,
        async plan(signal) {
            await pause(stepMs, signal);
            return { agentKey, kind: 'install', what: `Pretend ${name} 1.0`, from: 'nobody', downloadBytes: 92_000_000, diskBytes: 390_000_000 };
        },
        async install(_plan, report, signal) {
            for (let step = 0; step <= 10; step++) {
                report({ phase: 'downloading', sentence: `Downloading ${name}.`, progress: step / 10 });
                await pause(stepMs, signal);
                if (step === 5 && this.ends === 'failed') throw new InstallError('The download stopped. Check your connection and try again.');
            }
            report({ phase: 'installing', sentence: `Setting up ${name}.`, canCancel: false });
            await pause(stepMs * 2, signal);
            report(this.ends === 'needs_sign_in'
                ? { phase: 'needs_sign_in', sentence: `Sign in to ${name} to finish.` }
                : { phase: 'ready', sentence: `${name} is ready.` });
        },
    };
}
