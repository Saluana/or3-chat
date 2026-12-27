/** Run one program for an installer: no shell, and everything it starts ends with it. */

import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export interface RunOptions {
    cwd: string;
    env: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** Each line of output and errors, as it appears. Never log these: a program may print secrets. */
    onLine?: (line: string) => void;
}

export interface RunResult {
    code: number | null;
    stdout: string;
    /** The end of the error output, for choosing a sentence. */
    stderr: string;
}

const KEEP = 256 * 1024;
const KILL_GRACE_MS = 3000;
const live = new Set<number>();
let guarded = false;

function killGroup(pid: number, signal: NodeJS.Signals) {
    try {
        process.kill(-pid, signal);
    } catch {
        // Already gone.
    }
}

/** Resolves with the exit code. Rejects when the program can't start, times out or is cancelled. */
export function runProgram(command: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
    const { signal } = options;
    signal?.throwIfAborted();
    if (!guarded) {
        guarded = true;
        process.once('exit', () => live.forEach((pid) => killGroup(pid, 'SIGKILL')));
    }
    return new Promise((resolve, reject) => {
        const child = spawn(command, [...args], {
            cwd: options.cwd,
            env: options.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            detached: true,
        });
        const { pid } = child;
        if (pid !== undefined) live.add(pid);
        const collected = { stdout: '', stderr: '' };
        for (const name of ['stdout', 'stderr'] as const) {
            const decoder = new StringDecoder('utf8');
            let partial = '';
            child[name].on('data', (chunk: Buffer) => {
                const text = decoder.write(chunk);
                collected[name] = (collected[name] + text).slice(-KEEP);
                if (!options.onLine) return;
                const lines = (partial + text).split(/[\r\n]/);
                partial = lines.pop()!.slice(-KEEP);
                for (const line of lines) if (line) options.onLine(line);
            });
        }

        let stopped: unknown;
        let killTimer: NodeJS.Timeout | undefined;
        const stop = (reason: unknown) => {
            stopped ??= reason;
            if (pid === undefined) return;
            killGroup(pid, 'SIGTERM');
            killTimer ??= setTimeout(() => killGroup(pid, 'SIGKILL'), KILL_GRACE_MS);
        };
        const onAbort = () => stop(signal!.reason);
        signal?.addEventListener('abort', onAbort, { once: true });
        const timeout = options.timeoutMs ? setTimeout(() => stop(new Error('timed out')), options.timeoutMs) : undefined;

        let settled = false;
        const settle = (code: number | null, error?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            clearTimeout(killTimer);
            signal?.removeEventListener('abort', onAbort);
            if (pid !== undefined) {
                // Anything it left running goes too.
                killGroup(pid, 'SIGKILL');
                live.delete(pid);
            }
            child.stdout.destroy();
            child.stderr.destroy();
            if (stopped ?? error) reject(stopped ?? error);
            else resolve({ code, ...collected });
        };
        child.once('error', (error) => settle(null, error));
        child.once('close', (code) => settle(code));
        // A grandchild can hold the pipes open.
        child.once('exit', (code) => setTimeout(() => settle(code), 500).unref());
    });
}
