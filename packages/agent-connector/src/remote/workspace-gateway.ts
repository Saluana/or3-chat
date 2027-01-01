/** Mac-initiated sockets only. The hosted gateway routes opaque messages and can close a pair. */
import { admittedOrigin } from '../../../agent-link/src/contract/hosted.ts';
import { MAX_MESSAGE_BYTES, toBase64Url, type MessagePipe, type PipeEnd } from '../../../agent-link/src/contract/index.ts';
import { AsyncQueue } from '../../../agent-link/src/queue.ts';
import { answer } from '../../../agent-link/src/secure/channel.ts';
import type { StaticKey } from '../../../agent-link/src/secure/noise.ts';

interface Options {
    directory: string;
    origin: string;
    key: StaticKey;
    credential: string;
    revision: number;
    sharingGeneration: number;
    active(): boolean;
    lost(): void;
    serve(pipe: MessagePipe, member: {
        workspaceOrigin: string; signal: AbortSignal; deviceId: string; authenticated(): void;
    }): Promise<void>;
}
const MAX_BUFFER = 2 * 1024 * 1024;
const MAX_GUESTS = 16;

function dataPipe(socket: WebSocket, active: () => boolean, controller: AbortController) {
    socket.binaryType = 'arraybuffer';
    const messages = new AsyncQueue<Uint8Array>();
    let settle!: (end: PipeEnd) => void;
    const closed = new Promise<PipeEnd>(resolve => { settle = resolve; });
    function close(transient = false) {
        if (controller.signal.aborted) return;
        messages.end(true);
        controller.abort(transient ? 'disconnected' : undefined);
        socket.close();
        settle('lost');
    }
    socket.onmessage = ({ data }) => {
        if (!active() || !(data instanceof ArrayBuffer) || !data.byteLength ||
            data.byteLength > MAX_MESSAGE_BYTES || messages.size >= 32) return close();
        messages.push(new Uint8Array(data));
    };
    socket.onclose = socket.onerror = () => close(true);
    const pipe: MessagePipe & { disconnect(): void } = {
        closed, close, messages, disconnect: () => close(true),
        async send(bytes) {
            if (!active() || socket.readyState !== WebSocket.OPEN || bytes.byteLength > MAX_MESSAGE_BYTES ||
                bytes.byteLength + socket.bufferedAmount > MAX_BUFFER) {
                close(socket.readyState !== WebSocket.OPEN);
                throw Error('Workspace unavailable');
            }
            socket.send(new Uint8Array(bytes));
        },
    };
    return pipe;
}

export class WorkspaceGateway {
    readonly #options: Options;
    readonly #pairs = new Map<string, ReturnType<typeof dataPipe>>();
    readonly #control: WebSocket;
    readonly ready: Promise<void>;
    #online = false;
    get online() { return this.#online && this.#control.readyState === WebSocket.OPEN; }
    constructor(options: Options) {
        this.#options = options;
        const socket = this.#control = this.open('control');
        this.ready = new Promise((resolve, reject) => {
            const deadline = setTimeout(() => this.close(), 10_000);
            socket.onclose = socket.onerror = () => {
                clearTimeout(deadline);
                const lost = this.#online;
                this.close(true);
                if (lost) options.lost();
                reject(Error('Gateway unavailable'));
            };
            socket.onmessage = ({ data }) => {
                if (typeof data !== 'string' || data.length > 1024 || !options.active()) return this.close();
                try {
                    const message: unknown = JSON.parse(data);
                    if (!message || typeof message !== 'object' || !('type' in message)) return this.close();
                    if (message.type === 'ready' && !this.#online) {
                        clearTimeout(deadline);
                        this.#online = true;
                        resolve();
                    } else if (message.type === 'open' && this.#online && 'handle' in message &&
                        typeof message.handle === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(message.handle)) {
                        const site = admittedOrigin(options.origin, 'origin' in message ? message.origin : undefined);
                        if (site) void this.join(message.handle, site).catch(() => {});
                    } else this.close();
                } catch { this.close(); }
            };
        });
    }
    private open(kind: 'data' | 'control', handle?: string) {
        const { directory, credential, revision, sharingGeneration } = this.#options;
        const url = new URL('/remote-access/' + kind, directory);
        url.protocol = 'wss:';
        const socket = new WebSocket(url);
        socket.onopen = () => socket.send(JSON.stringify({ credential, revision, sharingGeneration, handle }));
        return socket;
    }
    private async join(handle: string, origin: string) {
        if (this.#pairs.has(handle) || this.#pairs.size >= MAX_GUESTS) return;
        const { active, key, revision, sharingGeneration, serve } = this.#options;
        const controller = new AbortController();
        const raw = dataPipe(this.open('data', handle), active, controller);
        this.#pairs.set(handle, raw);
        try {
            const visitor = await answer(raw, { provider: 'workspace-wss', key, now: Date.now });
            if (!active() || !this.online || visitor.purpose !== 'link' || visitor.origin !== origin) return;
            await serve(visitor.pipe, {
                workspaceOrigin: origin, signal: controller.signal,
                deviceId: 'guest-' + toBase64Url(visitor.peerKey),
                authenticated: () => {
                    if (!active() || !this.online || controller.signal.aborted || this.#pairs.get(handle) !== raw) return raw.close();
                    this.#control.send(JSON.stringify({ type: 'authenticated', handle, revision, sharingGeneration }));
                },
            });
        } finally {
            this.#pairs.delete(handle);
            raw.close();
        }
    }
    close(transient = false) {
        this.#online = false;
        for (const pair of this.#pairs.values()) {
            if (transient) pair.disconnect();
            else pair.close();
        }
        this.#pairs.clear();
        this.#control.close();
    }
}
