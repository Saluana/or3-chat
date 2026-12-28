import { createServer, type Socket } from 'node:net';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { once } from 'node:events';
import {
    isSocketFromShell,
    MAX_SOCKET_LINE_BYTES,
    type SocketFromShell,
    type SocketFromConnector,
} from '../../../agent-link/src/contract/index.ts';
import { isRecord } from '../contracts/index.ts';
import type { RemoteHost } from '../remote/index.ts';
import { bodyLimit, type AgentApi } from '../server/agent-api.ts';

const path = 'desktop.sock';

// Relative to the already checked, private working directory. Absolute paths on macOS
// can exceed sockaddr_un.sun_path even for an ordinary home folder.
export async function listenDesktop(
    api: AgentApi,
    key: string,
    stop: () => void,
    remote?: Pick<RemoteHost, 'power' | 'relay' | 'window' | 'chatPipe'>,
) {
    const stale = lstatSync(path, { throwIfNoEntry: false });
    if (stale) {
        if (!stale.isSocket() || stale.uid !== process.getuid?.()) throw Error('unsafe_socket');
        unlinkSync(path);
    }
    let owner: Socket | undefined;
    const peers = new Set<Socket>();
    const server = createServer((socket) => {
        if (owner || peers.size >= 8) return socket.destroy();
        peers.add(socket);
        socket.setTimeout(5000, () => socket.destroy());
        socket.on('error', () => socket.destroy());
        const pending = new Map<number, AbortController>();
        const streams = new Map<number, () => void>();
        const pipes = new Set<number>();
        // One history per native connection. Never announce old replies on launch.
        let observed = new Map<string, string>();
        const clients = {
            shell: api.connect({ kind: 'owner', from: 'shell' }),
            window: api.connect({ kind: 'owner', from: 'window' }),
        };
        socket.on('close', () => {
            peers.delete(socket);
            for (const controller of pending.values()) controller.abort();
            for (const close of streams.values()) close();
            for (const id of pipes) remote?.window.end(id, 'lost');
            if (socket === owner) stop();
        });
        function send(message: SocketFromConnector): void | Promise<void> {
            if (socket.destroyed) return;
            const line = JSON.stringify(message) + '\n';
            if (socket.writableLength + Buffer.byteLength(line) > MAX_SOCKET_LINE_BYTES) {
                socket.destroy();
                return;
            }
            if (!socket.write(line))
                return new Promise<void>((resolve) => {
                    const done = () => {
                        socket.off('drain', done);
                        socket.off('close', done);
                        resolve();
                    };
                    socket.once('drain', done).once('close', done);
                });
        }
        function receive(frame: SocketFromShell) {
            if (socket !== owner) {
                if (owner || frame.type !== 'hello' || frame.key !== key) return socket.destroy();
                owner = socket;
                key = '';
                socket.setTimeout(0);
                return send({ type: 'hello', version: 1 });
            }
            if (frame.type === 'hello') return socket.destroy();
            if (frame.type === 'power') return remote?.power(frame.state);
            if (frame.type === 'relay') return remote?.relay(frame.url, frame.server);
            if (frame.type === 'pipe.open') {
                const { id, origin } = frame;
                const taken = remote?.window.open(id, origin, {
                    send: (bytes) => send({ type: 'pipe.data', id, data: Buffer.from(bytes).toString('base64') }),
                    close: () => {
                        pipes.delete(id);
                        void send({ type: 'pipe.close', id, reason: 'closed' });
                    },
                });
                if (!taken) return send({ type: 'pipe.close', id, reason: 'refused' });
                pipes.add(id);
                return;
            }
            if (frame.type === 'pipe.data') return remote?.window.receive(frame.id, Buffer.from(frame.data, 'base64'));
            if (frame.type === 'pipe.close') {
                pipes.delete(frame.id);
                return remote?.window.end(frame.id, frame.reason);
            }
            const { id } = frame;
            if (frame.type === 'abandon') return pending.get(id)?.abort();
            if (frame.type === 'unsubscribe') {
                streams.get(id)?.();
                streams.delete(id);
                return;
            }
            if (pending.has(id) || streams.has(id)) return socket.destroy();
            const client = clients[frame.from];
            if (frame.type === 'subscribe') {
                if (streams.size >= 16) return send({ type: 'unsubscribed', id });
                streams.set(
                    id,
                    client.subscribe(
                        {
                            send: (item) => send({ type: 'event', id, item }),
                            end: () => {
                                streams.delete(id);
                                void send({ type: 'unsubscribed', id });
                            },
                        },
                        frame.after,
                    ),
                );
                return;
            }
            if (
                pending.size >= 128 ||
                Buffer.byteLength(JSON.stringify(frame.body ?? {})) > bodyLimit(frame.method, frame.path)
            )
                return send({ type: 'response', id, status: 413, body: {} });
            // Menu controls never enter the action table exposed to browsers or devices.
            if (frame.from === 'shell' && frame.path === '/api/desktop/chat-pipe') {
                const { body } = frame;
                if (frame.method !== 'GET' || !isRecord(body) || typeof body.origin !== 'string' || typeof body.threadId !== 'string')
                    return send({ type: 'response', id, status: 400, body: {} });
                const pipe = remote?.chatPipe(body.origin, body.threadId);
                return send({ type: 'response', id, status: 200, body: { pipe: pipe ?? null } });
            }
            if (frame.from === 'shell' && frame.path === '/api/desktop/status') {
                const { store, ownerId } = api;
                if (
                    frame.method === 'PATCH' &&
                    isRecord(frame.body) &&
                    typeof frame.body.paused === 'boolean'
                )
                    store.setPaused(frame.body.paused);
                else if (frame.method !== 'GET') return send({ type: 'response', id, status: 400, body: {} });
                const threads = new Map(store.listThreads(ownerId).map(t => [t.id, t]));
                const agents = new Map(store.listBindings(ownerId).map(b => [b.id, b.displayName]));
                // Only the Mac menu gets these labels. No request summaries, paths, commands or answers.
                const label = (s?: string) => s?.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, ' ').trim().slice(0, 96);
                const describe = (threadId?: string) => {
                    const thread = threadId && threads.get(threadId);
                    return thread ? { agent: label(agents.get(thread.bindingId)), title: label(thread.title) } : {};
                };
                const running = [...threads.keys()].flatMap(id => {
                    const turn = store.runningTurn(ownerId, id);
                    return turn ? [{ id: turn.requestId, threadId: id, since: turn.createdAt, ...describe(id) }] : [];
                });
                const next = new Map(running.map(item => [item.id, item.threadId]));
                const finished = [];
                for (const [id, threadId] of observed) {
                    const thread = threads.get(threadId);
                    if (next.has(id) || !thread || thread.muted || thread.archived) continue;
                    // A stopped, lost or failed turn didn't necessarily produce a reply.
                    try {
                        const turn = store.getTurn(ownerId, id);
                        if (turn.state === 'completed') finished.push({ id, threadId, since: turn.createdAt, ...describe(threadId) });
                    } catch { /* The chat or turn was removed. */ }
                }
                observed = next;
                const questions = store
                    .getNeedsYouItems(ownerId)
                    .filter(({ kind }) => kind === 'approval' || kind === 'question')
                    .map(({ id, threadId, kind }) => ({
                        id, threadId, kind, ...describe(threadId),
                        // Keep muted questions in Needs you without sending a Mac alert.
                        ...(threadId && threads.get(threadId)?.muted ? { muted: true } : {}),
                    }));
                return send({
                    type: 'response',
                    id,
                    status: 200,
                    body: { paused: store.getHostState().paused, running, questions, finished, linking: api.link?.available ?? false },
                });
            }
            const controller = new AbortController();
            pending.set(id, controller);
            void client
                .request({
                    method: frame.method,
                    path: frame.path,
                    body: frame.body,
                    signal: controller.signal,
                })
                .then((result) => {
                    if (!controller.signal.aborted) return send({ type: 'response', id, ...result });
                })
                .catch(() => socket.destroy())
                .finally(() => pending.delete(id));
        }
        let pieces: Buffer[] = [];
        let size = 0;
        socket.on('data', (chunk: Buffer) => {
            try {
                while (chunk.length && !socket.destroyed) {
                    const end = chunk.indexOf(10);
                    const part = end < 0 ? chunk : chunk.subarray(0, end);
                    size += part.length;
                    if (size > (owner === socket ? MAX_SOCKET_LINE_BYTES : 512)) return socket.destroy();
                    pieces.push(part);
                    if (end < 0) break;
                    const frame: unknown = JSON.parse(
                        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces)),
                    );
                    pieces = [];
                    size = 0;
                    if (!isSocketFromShell(frame)) return socket.destroy();
                    receive(frame);
                    chunk = chunk.subarray(end + 1);
                }
            } catch {
                socket.destroy();
            }
        });
    });
    server.listen(path);
    await once(server, 'listening');
    chmodSync(path, 0o600);
    server.on('error', stop);
    return async () => {
        for (const socket of peers) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    };
}
