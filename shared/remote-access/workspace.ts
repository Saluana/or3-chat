/** Workspace messages run inside an already authenticated, purpose-specific secure pipe.
 * The wire carries operation names, never an HTTP URL, method or arbitrary headers.
 * Each reader grants credit by pulling chunks, so a slow tab cannot buffer an entire download.
 */
import { pluginOperations } from './plugins.ts';
import type { MessagePipe } from '../../packages/agent-link/src/contract/provider.ts';
import { MAX_FRAME_BYTES, MAX_OPEN_REQUESTS, MAX_RESPONSE_BYTES } from '../../packages/agent-link/src/contract/limits.ts';
import { MAX_UPLOAD_BYTES } from '../storage/file-policy.ts';

// Keep preferences, plugin grants and other KV entries on their own device.
// SQLite filters the table during paging and still advances the global cursor.
export const remoteSyncTables = ['threads', 'messages', 'projects', 'posts', 'file_meta', 'notifications'] as const;

export const operations = [
    ...pluginOperations,
    'session.read', 'session.end', 'auth.signin', 'auth.signup', 'auth.invite',
    'sync.pull', 'sync.push', 'sync.snapshot', 'sync.ack',
    'workspace.models', 'workspace.saveModels',
    'chat.limits', 'chat.stream', 'router.models', 'router.credentials', 'openai.models', 'openai.credentials',
    'file.policy', 'file.chatReferences', 'file.presignUpload', 'file.presignDownload', 'file.commit', 'file.delete', 'file.upload', 'file.download',
] as const;
export type WorkspaceOp = typeof operations[number];
export type WorkspaceHints = { account?: string; user?: string; installation?: string; file?: string };
export type Dispatch = (op: WorkspaceOp, body: ReadableStream<Uint8Array>, hints: WorkspaceHints, signal: AbortSignal) => Promise<Response>;

const META = 1, DATA = 2, END = 3, CANCEL = 4, MORE = 5;
const HEADER = 5;
const CHUNK = MAX_FRAME_BYTES - HEADER;
const encoder = new TextEncoder();
function decode(bytes: Uint8Array) {
    const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw failure();
    return decoded as Record<string, unknown>;
}
const failure = () => new Error('The Mac connection was interrupted.');
const commonHeaders = ['content-type', 'retry-after', 'x-or3-credential-source', 'x-or3-request-id'];
const downloadHeaders = [...commonHeaders, 'accept-ranges', 'etag', 'content-length', 'content-range'];
export const workspaceResponseHeaders = (download: boolean): readonly string[] => download ? downloadHeaders : commonHeaders;
type Transfer = {
    op: WorkspaceOp;
    stop: AbortController;
    input?: ReadableStreamDefaultController<Uint8Array>;
    end?: boolean;
    credit: number;
    outstanding: number;
    received: number;
    wake?: () => void;
    resolve?: (response: Response) => void;
    reject?: (e: unknown) => void;
    cleanup?: () => void;
};

/** Omit dispatch on the browser. A pipe never accepts requests in both directions. */
export function workspaceChannel(pipe: MessagePipe, dispatch?: Dispatch, sharedGuest = false) {
    // One guest tab shares the relay's 128 MiB/minute source budget in both directions.
    // Pace file frames and download credits only. Leave room for chat and protocol traffic.
    let nextFile = -Infinity;
    async function pace(bytes: number) {
        const now = performance.now();
        nextFile = Math.max(now - 1000, nextFile) + bytes * 1000 / (1.5 * 1024 * 1024);
        if (nextFile > now) await new Promise(resolve => setTimeout(resolve, nextFile - now));
    }
    const active = new Map<number, Transfer>();
    let closed = false, serial = 0;
    const send = (id: number, type: number, data?: Uint8Array) => {
        const frame = new Uint8Array(HEADER + (data?.length ?? 0));
        frame[0] = type;
        new DataView(frame.buffer).setUint32(1, id);
        if (data) frame.set(data, HEADER);
        return pipe.send(frame);
    };
    function finish(id: number, error?: unknown) {
        const item = active.get(id);
        if (!item) return;
        active.delete(id);
        item.cleanup?.();
        item.wake?.();
        if (error) {
            item.reject?.(error);
            item.input?.error(error);
            item.stop.abort(error);
        } else {
            if (!item.end) item.input?.close();
            item.stop.abort();
        }
    }
    function cancel(id: number, reason: unknown = failure()) {
        if (!active.has(id)) return;
        finish(id, reason);
        void send(id, CANCEL).catch(close);
    }
    function close() {
        if (closed) return;
        closed = true;
        for (const [id, item] of active) {
            // A lost pipe can leave the browser online. Let durable file transfers
            // defer like a failed fetch instead of spending their retry budget.
            const error = failure();
            finish(id, item.op.startsWith('file.') ? new DOMException(error.message, 'NetworkError') : error);
        }
        pipe.close();
    }
    function stream(id: number, item: Transfer): ReadableStream<Uint8Array> {
        let accounted = 0;
        return new ReadableStream<Uint8Array>({
            start(controller) { item.input = controller; },
            async pull(controller) {
                while (!item.end && active.has(id) && item.outstanding < (controller.desiredSize ?? 0)) {
                    if (sharedGuest && item.op === 'file.download' && item.received > accounted) {
                        const bytes = item.received - accounted;
                        accounted = item.received;
                        await pace(bytes);
                        continue;
                    }
                    item.outstanding++;
                    await send(id, MORE).catch(close);
                }
            },
            cancel() { cancel(id); },
        }, { highWaterMark: 4 });
    }
    async function write(id: number, item: Transfer, body: ReadableStream<Uint8Array> | null) {
        const reader = body?.getReader();
        const abort = () => { void reader?.cancel().catch(() => {}); };
        item.stop.signal.addEventListener('abort', abort, { once: true });
        let total = 0;
        try {
            while (reader && !item.stop.signal.aborted) {
                const { value, done } = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > byteLimit(item.op, !dispatch)) throw failure();
                for (let pos = 0; pos < value.byteLength; pos += CHUNK) {
                    item.stop.signal.throwIfAborted();
                    if (!item.credit) await new Promise<void>(resolve => { item.wake = resolve; });
                    item.stop.signal.throwIfAborted();
                    const chunk = value.subarray(pos, pos + CHUNK);
                    if (sharedGuest && item.op === 'file.upload') {
                        await pace(chunk.byteLength);
                        item.stop.signal.throwIfAborted();
                    }
                    item.credit--;
                    await send(id, DATA, chunk);
                }
            }
            if (!item.stop.signal.aborted) await send(id, END);
        } finally {
            item.stop.signal.removeEventListener('abort', abort);
            if (reader) await reader.cancel().catch(() => {});
        }
    }
    // Only signed file bodies get the file policy ceiling. The storage provider
    // enforces the individual grant and the channel still grants four chunks at a time.
    function byteLimit(op: WorkspaceOp, request: boolean) {
        return op === (request ? 'file.upload' : 'file.download') ? MAX_UPLOAD_BYTES : MAX_RESPONSE_BYTES;
    }
    function start(id: number, op: WorkspaceOp) {
        if (active.size >= MAX_OPEN_REQUESTS || !id || closed || active.has(id)) throw failure();
        const item: Transfer = { op, stop: new AbortController(), received: 0, credit: 0, outstanding: 0 };
        active.set(id, item);
        return item;
    }
    async function serve(id: number, item: Transfer, op: WorkspaceOp, hints: WorkspaceHints) {
        const res = await dispatch!(op, stream(id, item), hints, item.stop.signal);
        if (item.stop.signal.aborted) { await res.body?.cancel(); return; }
        const headers: Record<string, string> = {};
        for (const key of workspaceResponseHeaders(op === 'file.download')) {
            const value = res.headers.get(key);
            if (value && value.length < 256) headers[key] = value;
        }
        await send(id, META, encoder.encode(JSON.stringify({ status: res.status, headers })));
        await write(id, item, res.body);
        finish(id);
    }
    function receive(frame: Uint8Array) {
        if (frame.byteLength < HEADER || frame.byteLength > MAX_FRAME_BYTES) throw failure();
        const id = new DataView(frame.buffer, frame.byteOffset).getUint32(1);
        const kind = frame[0], bytes = frame.subarray(HEADER);
        if (kind === META && bytes.length > 2048) throw failure();
        if (kind === META && dispatch) {
            if (id <= serial) throw failure();
            serial = id;
            const { op, hints } = decode(bytes);
            if (!operations.some(name => name === op) || !hints || typeof hints !== 'object' || Array.isArray(hints)) throw failure();
            if (Object.entries(hints).some(([k, v]) => !['user', 'account', 'installation', 'file'].includes(k)
                || typeof v !== 'string' || v.length > 512)) throw failure();
            const item = start(id, op as WorkspaceOp);
            void serve(id, item, op as WorkspaceOp, hints).catch(() => cancel(id));
            return;
        }
        const item = active.get(id);
        if (!item) return; // In-flight response to a cancelled request.
        if (kind === CANCEL) return finish(id, failure());
        if (kind === MORE) {
            if (++item.credit > 8) throw failure();
            item.wake?.();
            item.wake = undefined;
            return;
        }
        if (kind === META && item.resolve) {
            const { status, headers } = decode(bytes);
            if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599
                || !headers || typeof headers !== 'object' || Array.isArray(headers) ||
                Object.entries(headers).some(([k, v]) => !workspaceResponseHeaders(item.op === 'file.download').includes(k) || typeof v !== 'string')) throw failure();
            const body = stream(id, item);
            item.resolve(new Response(status === 204 || status === 205 || status === 304 ? null : body, { status, headers: headers as Record<string, string> }));
            item.resolve = undefined;
            return;
        }
        if (!item.input || item.end) throw failure();
        if (kind === END) {
            if (dispatch) { item.end = true; item.input.close(); }
            else finish(id);
            return;
        }
        if (kind !== DATA || !bytes.length || !item.outstanding || (item.input.desiredSize ?? 0) <= 0) throw failure();
        item.outstanding--;
        item.received += bytes.length;
        if (item.received > byteLimit(item.op, !!dispatch)) throw failure();
        item.input.enqueue(bytes);
    }
    const done = (async () => {
        try { for await (const frame of pipe.messages) receive(frame); }
        catch { /* All pending callers receive the same safe transport error. */ }
        finally { close(); }
    })();
    void pipe.closed.then(close);
    async function request(op: WorkspaceOp, input: unknown, signal?: AbortSignal, hints: WorkspaceHints = {}) {
        signal?.throwIfAborted();
        if (dispatch) throw failure();
        const meta = encoder.encode(JSON.stringify({ op, hints }));
        if (meta.length > 2048) throw failure();
        const id = ++serial;
        const item = start(id, op);
        const abort = () => cancel(id, signal?.reason);
        item.cleanup = () => signal?.removeEventListener('abort', abort);
        signal?.addEventListener('abort', abort, { once: true });
        return new Promise<Response>((resolve, reject) => {
            item.resolve = resolve;
            item.reject = reject;
            void send(id, META, meta).then(() => {
                const body = input instanceof Blob ? input : new Blob([JSON.stringify(input)]);
                return write(id, item, body.stream());
            }).catch(() => cancel(id));
        });
    }
    return { done, request, close };
}
