import { MAX_MESSAGE_BYTES, toBase64Url, type MessagePipe, type PipeEnd } from '~~/packages/agent-link/src/contract';
import { AsyncQueue } from '~~/packages/agent-link/src/queue';
import { dialLink, HANDSHAKE_MS } from '~~/packages/agent-link/src/secure/channel';
import { newStaticKey, type StaticKey } from '~~/packages/agent-link/src/secure/noise';
import { REMOTE_GUEST_PATH, type RemoteBootstrap } from '~~/shared/remote-access/hosted';

// Only the in-memory tab identity can reconnect this member session.
let key: StaticKey | undefined;
export function clearGuest() {
    key?.privateKey.fill(0);
    key = undefined;
}

async function connect(signal: AbortSignal): Promise<MessagePipe> {
    signal.throwIfAborted();
    const socket = new WebSocket('wss://' + location.host + REMOTE_GUEST_PATH);
    socket.binaryType = 'arraybuffer';
    const messages = new AsyncQueue<Uint8Array>();
    let end!: (reason: PipeEnd) => void;
    const closed = new Promise<PipeEnd>(resolve => { end = resolve; });
    const close = (reason: PipeEnd = 'closed') => {
        if (messages.ended) return;
        messages.end(true);
        end(reason);
        socket.close();
    };
    const abort = () => close();
    signal.addEventListener('abort', abort, { once: true });
    void closed.then(() => signal.removeEventListener('abort', abort));
    socket.onclose = socket.onerror = () => close('lost');
    socket.onmessage = ({ data }) => {
        if (!(data instanceof ArrayBuffer) || data.byteLength > MAX_MESSAGE_BYTES || !data.byteLength || messages.size >= 64)
            return close('refused');
        messages.push(new Uint8Array(data));
    };
    const timer = setTimeout(() => close('lost'), HANDSHAKE_MS);
    try {
        await Promise.race([
            new Promise<void>(resolve => { socket.onopen = () => resolve(); }),
            closed.then(() => { throw Error('Mac unavailable'); }),
        ]);
    } finally {
        clearTimeout(timer);
    }
    return {
        messages, closed, close,
        async send(bytes) {
            if (socket.readyState !== WebSocket.OPEN || bytes.length > MAX_MESSAGE_BYTES ||
                socket.bufferedAmount > 64 * MAX_MESSAGE_BYTES) {
                close('lost');
                throw Error('Mac unavailable');
            }
            socket.send(bytes.slice());
        },
    };
}

export async function openGuest(info: RemoteBootstrap, signal: AbortSignal): Promise<MessagePipe> {
    if (info.mode !== 'shared' || !info.hostKey || !info.revision) throw Error('Sharing is off');
    key ??= await newStaticKey();
    const raw = await connect(signal);
    try {
        const line = await dialLink(raw, { key, origin: location.origin, provider: 'workspace-wss', signal });
        if (toBase64Url(line.hostKey) !== info.hostKey) throw Error('Mac identity changed');
        return line.pipe;
    } catch (error) {
        raw.close();
        throw error;
    }
}
