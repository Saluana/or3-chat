/** Newline-delimited JSON-RPC 2.0 over a connector-owned child process. */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { createRedactor } from './redact.ts';

export interface JsonRpcStdioOptions {
    command: string;
    args: readonly string[];
    cwd: string;
    env: Record<string, string | undefined>;
    /** Extra secrets to scrub from agent output. They are not given to the child. */
    redactionEnv?: Record<string, string | undefined>;
    requestTimeoutMs?: number;
    killGraceMs?: number;
    maxLineBytes?: number;
    onNotification?: (method: string, params: unknown) => void;
    /** Resolve with the result, or throw `JsonRpcError` to reply with an error. */
    onRequest?: (method: string, params: unknown, id: number | string) => Promise<unknown>;
    /** Fires once, when the process or its pipes are gone. */
    onClose?: (info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean }) => void;
}

export class JsonRpcError extends Error {
    readonly code: number;
    readonly data: unknown;

    constructor(code: number, message: string, data?: unknown) {
        super(message);
        this.name = 'JsonRpcError';
        this.code = code;
        this.data = data;
    }
}

export class TransportClosedError extends Error {
    constructor(message = 'The agent process is not running.') {
        super(message);
        this.name = 'TransportClosedError';
    }
}

export class RequestTimeoutError extends Error {
    constructor(method: string) {
        super(`The agent did not answer "${method}" in time.`);
        this.name = 'RequestTimeoutError';
    }
}

interface PendingRequest {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    timer?: NodeJS.Timeout;
}

const DIAGNOSTIC_LIMIT = 8 * 1024;
const STDERR_LINE_LIMIT = 64 * 1024;

/** On POSIX each child leads its own process group, so its descendants can be stopped with it. */
const GROUPS = process.platform !== 'win32';
const liveGroups = new Set<number>();
let guarded = false;

/** False when no process is left in the group. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
    try {
        process.kill(-pid, signal);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** A separate group no longer gets the terminal's signals, so cover abrupt exits here. */
function guardGroups(): void {
    if (guarded || !GROUPS) return;
    guarded = true;
    const killAll = () => {
        for (const pid of liveGroups) signalGroup(pid, 'SIGKILL');
    };
    process.on('exit', killAll);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
        const onSignal = () => {
            // An application with its own handler shuts down in order and disconnects its adapters.
            if (process.listenerCount(signal) > 1) return;
            killAll();
            process.off(signal, onSignal);
            process.kill(process.pid, signal);
        };
        process.prependListener(signal, onSignal);
    }
}

export class JsonRpcStdioTransport {
    private readonly options: JsonRpcStdioOptions;
    private readonly redact: (text: string) => string;
    private reaped: Promise<void> | undefined;
    private readonly pending = new Map<number, PendingRequest>();
    private child: ChildProcessWithoutNullStreams | undefined;
    private exited: Promise<void> = Promise.resolve();
    private nextId = 1;
    private closed = true;
    private closing = false;
    private stdoutBuffer = '';
    private stderrBuffer = '';
    private diagnostics = '';

    constructor(options: JsonRpcStdioOptions) {
        this.options = options;
        this.redact = createRedactor({ ...options.redactionEnv, ...options.env });
    }

    /** False once the process is gone: nothing written now would reach the agent. */
    get isOpen(): boolean {
        return !this.closed && !this.closing;
    }

    get pid(): number | undefined {
        return this.child?.pid;
    }

    /** Redacted tail of stderr and unparseable output. */
    getDiagnostics(): string {
        return this.diagnostics;
    }

    async start(): Promise<void> {
        if (this.child) throw new Error('Transport already started.');
        const child = spawn(this.options.command, [...this.options.args], {
            cwd: this.options.cwd,
            env: this.options.env as NodeJS.ProcessEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: false,
            detached: GROUPS,
        });
        if (GROUPS && child.pid !== undefined) {
            guardGroups();
            liveGroups.add(child.pid);
        }
        this.child = child;
        this.closed = false;

        let markExited: () => void = () => {};
        this.exited = new Promise((resolve) => (markExited = resolve));

        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        child.stdout.on('data', (chunk: Buffer) => this.readStdout(stdoutDecoder.write(chunk)));
        child.stderr.on('data', (chunk: Buffer) => this.readStderr(stderrDecoder.write(chunk)));
        // Writing to a dead process raises EPIPE; the exit handler reports it.
        child.stdin.on('error', () => {});

        let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
        let finished = false;
        const finish = () => {
            if (finished) return;
            finished = true;
            if (this.stderrBuffer) this.record(this.stderrBuffer);
            this.stderrBuffer = '';
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
            this.fail(exit);
            // Anything the agent started goes with it, even after a crash.
            void this.reap();
            markExited();
        };
        child.once('close', finish);
        child.once('exit', (code, signal) => {
            exit = { code, signal };
            // A grandchild can hold the pipes open; do not wait on it for long.
            setTimeout(finish, 500).unref();
        });

        await new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve);
            child.on('error', (error) => {
                this.record(error.message);
                finish();
                reject(new TransportClosedError('The agent program could not be started.'));
            });
        });
    }

    request(
        method: string,
        params: unknown,
        options: { timeoutMs?: number; signal?: AbortSignal } = {},
    ): Promise<unknown> {
        if (this.closed) return Promise.reject(new TransportClosedError());
        const { signal } = options;
        if (signal?.aborted) return Promise.reject(signal.reason);
        const id = this.nextId++;
        const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs ?? 30_000;
        return new Promise((resolve, reject) => {
            const entry: PendingRequest = { resolve, reject };
            // Zero means no deadline, used for long-running prompts.
            if (timeoutMs > 0) {
                entry.timer = setTimeout(() => {
                    this.pending.delete(id);
                    reject(new RequestTimeoutError(method));
                }, timeoutMs);
            }
            this.pending.set(id, entry);
            signal?.addEventListener('abort', () => {
                if (!this.pending.delete(id)) return;
                clearTimeout(entry.timer);
                this.notify('$/cancel_request', { requestId: id });
                reject(signal.reason);
            }, { once: true });
            this.write({ jsonrpc: '2.0', id, method, params });
        });
    }

    notify(method: string, params: unknown): void {
        if (!this.closed) this.write({ jsonrpc: '2.0', method, params });
    }

    /** Signals only the child this transport spawned and that child's process group. */
    async close(): Promise<void> {
        const child = this.child;
        if (!child) return;
        this.closing = true;
        if (child.exitCode !== null || child.signalCode !== null) {
            await this.exited;
            await this.reap();
            return;
        }
        child.stdin.end();
        if (GROUPS) {
            await Promise.all([this.reap(), this.exited]);
            return;
        }
        child.kill('SIGTERM');
        const escalate = setTimeout(() => child.kill('SIGKILL'), this.options.killGraceMs ?? 2_000);
        try {
            await this.exited;
        } finally {
            clearTimeout(escalate);
        }
    }

    private reap(): Promise<void> {
        return (this.reaped ??= this.stopGroup());
    }

    /** SIGTERM the whole group, then SIGKILL whatever is left after the grace period. */
    private async stopGroup(): Promise<void> {
        const pid = this.child?.pid;
        if (pid === undefined || !liveGroups.has(pid)) return;
        const deadline = Date.now() + (this.options.killGraceMs ?? 2_000);
        let alive = signalGroup(pid, 'SIGTERM');
        while (alive && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            alive = signalGroup(pid, 0);
        }
        if (alive) {
            signalGroup(pid, 'SIGKILL');
            // Delivery is asynchronous: return once the group is really gone.
            const gone = Date.now() + 1_000;
            while (signalGroup(pid, 0) && Date.now() < gone) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        liveGroups.delete(pid);
    }

    private write(message: unknown): void {
        this.child?.stdin.write(`${JSON.stringify(message)}\n`);
    }

    private record(text: string): void {
        this.diagnostics = `${this.diagnostics}${this.redact(text)}\n`.slice(-DIAGNOSTIC_LIMIT);
    }

    private readStderr(text: string): void {
        this.stderrBuffer += text;
        const lines = this.stderrBuffer.split('\n');
        this.stderrBuffer = lines.pop() ?? '';
        // Redact whole lines so a secret cannot hide across chunks.
        if (lines.length) this.record(lines.join('\n'));
        if (this.stderrBuffer.length > STDERR_LINE_LIMIT) this.stderrBuffer = '';
    }

    private readStdout(text: string): void {
        this.stdoutBuffer += text;
        let newline = this.stdoutBuffer.indexOf('\n');
        while (newline >= 0) {
            const line = this.stdoutBuffer.slice(0, newline).trim();
            this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
            if (line) this.handleLine(line);
            newline = this.stdoutBuffer.indexOf('\n');
        }
        if (this.stdoutBuffer.length > (this.options.maxLineBytes ?? 16 * 1024 * 1024)) {
            this.stdoutBuffer = '';
            this.record('Agent output exceeded the line limit.');
            const pid = this.child?.pid;
            if (pid !== undefined && liveGroups.has(pid)) signalGroup(pid, 'SIGKILL');
            else this.child?.kill('SIGKILL');
        }
    }

    private handleLine(line: string): void {
        let message: {
            id?: number | string | null;
            method?: unknown;
            params?: unknown;
            result?: unknown;
            error?: { code?: number; message?: string; data?: unknown };
        };
        try {
            const parsed: unknown = JSON.parse(line);
            if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
            message = parsed;
        } catch {
            this.record(line.slice(0, 2_000));
            return;
        }

        if (typeof message.method === 'string') {
            if (message.id === undefined || message.id === null) {
                try {
                    this.options.onNotification?.(message.method, message.params);
                } catch (error) {
                    this.record(`Notification handler failed: ${(error as Error).message}`);
                }
            } else {
                void this.answer(message.id, message.method, message.params);
            }
            return;
        }

        const entry = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
        if (!entry) return;
        this.pending.delete(message.id as number);
        clearTimeout(entry.timer);
        if (message.error) {
            entry.reject(
                new JsonRpcError(
                    message.error.code ?? -32603,
                    this.redact(String(message.error.message ?? 'Agent error')),
                    // Only matched against, never shown or logged.
                    message.error.data,
                ),
            );
        } else {
            entry.resolve(message.result);
        }
    }

    private async answer(id: number | string, method: string, params: unknown): Promise<void> {
        try {
            if (!this.options.onRequest) throw new JsonRpcError(-32601, 'Method not supported.');
            const result = await this.options.onRequest(method, params, id);
            if (!this.closed) this.write({ jsonrpc: '2.0', id, result });
        } catch (error) {
            const code = error instanceof JsonRpcError ? error.code : -32603;
            const text = error instanceof JsonRpcError ? error.message : 'The client could not handle this request.';
            if (!this.closed) this.write({ jsonrpc: '2.0', id, error: { code, message: text } });
        }
    }

    private fail(exit: { code: number | null; signal: NodeJS.Signals | null }): void {
        if (this.closed) return;
        this.closed = true;
        for (const entry of this.pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(new TransportClosedError('The agent process stopped.'));
        }
        this.pending.clear();
        this.options.onClose?.({ ...exit, expected: this.closing });
    }
}
