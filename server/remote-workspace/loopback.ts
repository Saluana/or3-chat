import { request } from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { issuePermit, type Check } from './permit';
import { workspaceResponseHeaders } from '../../shared/remote-access/workspace';
import { CLOUD_MUTATION_INTENT } from '../../shared/sync/types';

export interface Listener { loopbackOrigin: string; certificate: string | Buffer }
export interface LocalOperation {
    path: string;
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    body?: Buffer | ReadableStream<Uint8Array>;
    mime?: string;
    downloadRanges?: boolean;
    headers?: Record<string, string>;
}

/** One cookie jar per authenticated device and role. Never forward cookie, Location,
 * authorization, forwarding, or browser origin headers through the remote pipe. */
export function localSession({ loopbackOrigin, certificate }: Listener) {
    if (!/^https:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(loopbackOrigin)) throw new Error('Invalid local listener');
    const cookies = new Map<string, string>();
    let ended = false;
    const stop = new AbortController();
    return {
        close() { ended = true; cookies.clear(); stop.abort(); },
        async call(operation: LocalOperation, check: Check, caller: AbortSignal) {
            const { path, method, body } = operation;
            if (ended || !path.startsWith('/api/')) throw new Error('No local session');
            const signal = AbortSignal.any([stop.signal, caller]);
            signal.throwIfAborted();
            const permit = issuePermit(method, path, check);
            try {
                return await new Promise<Response>((resolve, reject) => {
                    const req = request(loopbackOrigin + path, {
                        method, agent: false, ca: certificate, signal,
                        headers: {
                            ...operation.headers,
                            origin: loopbackOrigin,
                            cookie: [...cookies.values()].join('; '),
                            'x-or3-mac-workspace': permit.key,
                            'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
                            'content-type': operation.mime ?? 'application/json',
                            ...(Buffer.isBuffer(body) ? { 'content-length': body.byteLength } : {}),
                        },
                    }, res => {
                        const status = res.statusCode ?? 502;
                        if (ended || signal.aborted || (status >= 300 && status < 400)) {
                            res.destroy();
                            reject(new Error('Local request declined'));
                            return;
                        }
                        for (const line of res.headers['set-cookie'] ?? []) {
                            const pair = line.split(';', 1)[0]!;
                            const i = pair.indexOf('=');
                            if (i <= 0) continue;
                            const name = pair.slice(0, i);
                            if (pair.length === i + 1 || /;\s*max-age=0\b/i.test(line)) cookies.delete(name);
                            else cookies.set(name, pair);
                        }
                        const headers = new Headers();
                        for (const name of workspaceResponseHeaders(operation.downloadRanges === true)) {
                            const value = res.headers[name];
                            if (typeof value === 'string') headers.set(name, value);
                        }
                        if (status === 204 || status === 205) {
                            res.resume();
                            resolve(new Response(null, { status, headers }));
                        } else resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
                    });
                    req.setTimeout(90_000, () => req.destroy(new Error('Local request timed out')));
                    req.on('error', reject);
                    if (!body || Buffer.isBuffer(body)) req.end(body);
                    else void pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream), req, { signal }).catch(reject);
                });
            } finally {
                permit.revoke();
            }
        },
    };
}
