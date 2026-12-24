import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { ApiEvent } from '../../../agent-link/src/contract/index.ts';
import { isRecord } from '../contracts/index.ts';
import type { JournalStore } from '../storage/index.ts';
import type { HostAuthority } from '../trust/index.ts';
import {
    AgentApi, ApiError, bodyLimit, errorResult, isApiPath, requireApi, type AgentApiOptions, type ApiClient,
} from './agent-api.ts';
import type { AdapterRuntime } from './runtime.ts';

const csp =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
// Browser enrollment requires a single-use launch from the trusted local app.
export const LOCAL_CHAT_ORIGIN = 'http://127.0.0.1:3000';
const token = () => randomBytes(32).toString('base64url');
const maxAge = 8 * 60 * 60;
const browserAge = 30 * 24 * 60 * 60;

function browserKey(spki: unknown) {
    requireApi(typeof spki === 'string' && spki.length === 124);
    const key = createPublicKey({ key: Buffer.from(spki, 'base64'), type: 'spki', format: 'der' });
    requireApi(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1');
    return key;
}
function json(res: ServerResponse, value: unknown, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
}
function secure(res: ServerResponse) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
}
/** One server-sent event. */
function frame(item: ApiEvent) {
    switch (item.type) {
        case 'ready': return ': connected\n\n';
        case 'event': return 'id: ' + item.seq + '\ndata: ' + JSON.stringify(item.event) + '\n\n';
        case 'reset': return (item.seq === undefined ? '' : 'id: ' + item.seq + '\n') + 'event: reset\ndata: {}\n\n';
        case 'deleted': return 'event: thread-deleted\ndata: ' + JSON.stringify({ threadId: item.threadId }) + '\n\n';
        case 'changed': return 'event: changed\ndata: ' + JSON.stringify({ what: item.what }) + '\n\n';
    }
}

async function readBody(req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        size += chunk.length;
        requireApi(size <= limit, 413, 'too_large');
        chunks.push(chunk);
    }
    if (!size) return {};
    requireApi(req.headers['content-type']?.split(';')[0]?.trim() === 'application/json', 415, 'json_required');
    try {
        const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (isRecord(data)) return data;
    } catch {
        /* Never echo private input. */
    }
    throw new ApiError(400, 'invalid_json');
}
interface Session {
    csrfToken: string;
    sessionSecret: string;
    cookie: string;
    cookieName: string;
    client: ApiClient;
    expiresAt: number;
}
export interface LoopbackServerOptions extends AgentApiOptions {
    onExchange?: (nonce: string) => void;
    port?: number;
}
export class LoopbackConnectorServer {
    readonly api: AgentApi;
    readonly port: number;
    #http = createServer(
        { requestTimeout: 15_000, headersTimeout: 10_000, requireHostHeader: false },
        (req, res) => {
            secure(res);
            this.handle(req, res).catch((error) => {
                if (res.headersSent) {
                    res.end();
                    return;
                }
                const { status, body } = errorResult(error);
                json(res, body, status);
            });
        },
    );
    #origin = '';
    #launches = new Map<string, number>();
    #sessions = new Map<string, Session>();
    #challenges = new Map<string, { cookie: string; expiresAt: number }>();
    #tickets = new Map<string, { session: Session; expiresAt: number; after?: number }>();
    #streams = new Map<ServerResponse, number>();
    #onExchange?: LoopbackServerOptions['onExchange'];
    #heartbeat?: NodeJS.Timeout;
    #timer?: NodeJS.Timeout;
    #closing = false;
    /** Asked again after reading a body, because stopping can start in between. */
    #isOpen = () => !this.#closing;
    constructor(opts: LoopbackServerOptions) {
        this.api = new AgentApi(opts);
        this.#onExchange = opts.onExchange;
        this.port = opts.port ?? 0;
    }
    get store(): JournalStore {
        return this.api.store;
    }
    get authority(): HostAuthority {
        return this.api.authority;
    }
    get ownerId() {
        return this.api.ownerId;
    }
    get workspaceId() {
        return this.api.workspaceId;
    }
    get runtime(): AdapterRuntime | undefined {
        return this.api.runtime;
    }
    get origin() {
        return this.#origin;
    }
    async start({ recoverBindings = false, fallbackPort = false } = {}) {
        const listen = (port: number) => new Promise<void>((resolve, reject) => {
            const failed = (error: Error) => {
                this.#http.off('listening', ready);
                reject(error);
            };
            const ready = () => {
                this.#http.off('error', failed);
                resolve();
            };
            this.#http.once('error', failed).once('listening', ready);
            this.#http.listen(port, '127.0.0.1');
        });
        try {
            await listen(this.port);
        } catch (error) {
            if (!fallbackPort || !this.port || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
            await listen(0);
        }
        const address = this.#http.address();
        requireApi(address && typeof address !== 'string' && address.address === '127.0.0.1');
        // Reserve the previous port before touching interrupted work. Keep API requests
        // out until the journal and adapters agree on which bindings are available.
        await this.api.start({ recoverBindings });
        this.#origin = 'http://127.0.0.1:' + address.port;
        this.#timer = setInterval(() => this.expire(), 500);
        this.#timer.unref();
        this.#heartbeat = setInterval(() => {
            for (const res of this.#streams.keys()) if (!res.writableNeedDrain) res.write(': heartbeat\n\n');
        }, 20_000);
        this.#heartbeat.unref();
        return { origin: this.origin, port: address.port, ...this.issueLaunch() };
    }
    issueLaunch() {
        requireApi(this.origin && !this.#closing, 503);
        const launchNonce = token();
        this.#launches.set(launchNonce, this.store.now() + 120_000);
        return { launchNonce, launchUrl: LOCAL_CHAT_ORIGIN + '/chat#or3-agent=' + new URL(this.origin).port + '.' + launchNonce };
    }
    private expire() {
        const now = this.store.now();
        for (const [key, expiry] of this.#launches) if (expiry <= now) this.#launches.delete(key);
        for (const [key, entry] of this.#challenges) if (entry.expiresAt <= now) this.#challenges.delete(key);
        for (const [key, ticket] of this.#tickets) if (ticket.expiresAt <= now) this.#tickets.delete(key);
        for (const [key, session] of this.#sessions) if (session.expiresAt <= now) {
            session.client.close();
            this.#sessions.delete(key);
        }
        for (const [res, expiresAt] of this.#streams) if (expiresAt <= now) res.end();
    }
    async close() {
        this.#closing = true;
        this.api.beginClose();
        clearInterval(this.#timer);
        clearInterval(this.#heartbeat);
        this.#sessions.clear();
        this.#challenges.clear();
        this.#tickets.clear();
        this.#launches.clear();
        if (this.#http.listening) {
            const closing = new Promise<void>((resolve) => this.#http.close(() => resolve()));
            this.#http.closeAllConnections();
            await closing;
        }
        await this.api.close();
    }
    private openStream(res: ServerResponse, session: Session, after: number) {
        this.#streams.set(res, session.expiresAt);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        const stop = session.client.subscribe({
            send: (item) => {
                if (res.destroyed || res.writableEnded) return;
                if (session.expiresAt <= this.store.now()) return void res.end();
                if (!res.write(frame(item))) return new Promise((resolve) => res.once('drain', resolve));
            },
            end: () => res.end(),
        }, after);
        const gone = () => {
            stop();
            this.#streams.delete(res);
        };
        res.once('close', gone);
        res.once('error', gone);
    }
    private issueSession(res: ServerResponse, cookieName: string, cookie: string, linkedUntil: number) {
        const credentials = {
            sessionSecret: token(),
            csrfToken: token(),
            expiresAt: Math.min(this.store.now() + maxAge * 1000, linkedUntil),
        };
        const session: Session = {
            ...credentials, cookieName, cookie,
            client: this.api.connect({ kind: 'local' }, () => session.expiresAt > this.store.now()),
        };
        this.#sessions.set(credentials.sessionSecret, session);
        return json(res, credentials);
    }
    private async handle(req: IncomingMessage, res: ServerResponse) {
        if (!this.origin) {
            if (req.headers.origin === LOCAL_CHAT_ORIGIN) {
                res.setHeader('Access-Control-Allow-Origin', LOCAL_CHAT_ORIGIN);
                res.setHeader('Access-Control-Allow-Credentials', 'true');
            }
            throw new ApiError(503, 'starting');
        }
        const method = req.method;
        const raw = req.url ?? '';
        requireApi(
            req.headersDistinct.host?.length === 1 && 'http://' + req.headers.host === this.origin,
            403,
            'invalid_host',
        );
        requireApi(isApiPath(raw), 400);
        const url = new URL(raw, this.origin);
        const path = url.pathname;
        const origin = req.headers.origin;
        requireApi(path.startsWith('/api/'), 404, 'not_found');
        if (origin === LOCAL_CHAT_ORIGIN) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Access-Control-Allow-Credentials', 'true');
            res.setHeader('Vary', 'Origin');
            if (method === 'OPTIONS') {
                res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE');
                res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-OR3-Session, X-OR3-CSRF');
                res.writeHead(204).end();
                return;
            }
        } else {
            requireApi(origin === undefined || origin === this.origin, 403, 'invalid_origin');
            if (method === 'GET' && path === '/api/health') return json(res, { ok: true });
            requireApi(origin === this.origin ||
                (method === 'GET' && req.headers['sec-fetch-site'] === 'same-origin'), 403, 'invalid_origin');
        }
        requireApi(!this.#closing, 503, 'shutting_down');
        // Browsers share loopback cookies across ports. Keep independent
        // connector instances from invalidating each other's sessions.
        const prefix = 'or3_local_' + url.port;
        const cookies = new Map<string, string>();
        for (const item of req.headers.cookie?.split(/;\s*/) ?? []) {
            const split = item.indexOf('=');
            const name = item.slice(0, split);
            if (name === prefix || name.startsWith(prefix + '_')) cookies.set(name, item.slice(split + 1));
        }
        const nameFor = (key: string) => prefix + '_' + createHash('sha256').update(key).digest('hex').slice(0, 32);
        const scope = [this.ownerId, this.workspaceId, this.origin, LOCAL_CHAT_ORIGIN];
        if (method === 'POST' && path === '/api/local/session/exchange') {
            const { nonce, publicKey } = await readBody(req);
            requireApi(
                typeof nonce === 'string' && (this.#launches.get(nonce) ?? 0) > this.store.now(),
                401,
                'invalid_launch',
            );
            this.#launches.delete(nonce);
            this.#onExchange?.(nonce);
            let name = prefix;
            let cookie = cookies.get(name);
            let key = cookie && [...this.#sessions.values()].some(s => s.cookie === cookie) ? cookie : token();
            let seconds = maxAge;
            if (publicKey !== undefined) {
                requireApi(origin === LOCAL_CHAT_ORIGIN && typeof publicKey === 'string', 403);
                browserKey(publicKey);
                name = nameFor(publicKey);
                cookie = cookies.get(name);
                const prior = cookie ? this.store.browserLink(cookie, ...scope) : undefined;
                if (cookie && prior?.publicKey === publicKey) {
                    key = cookie;
                    seconds = Math.ceil((prior.expiresAt - this.store.now()) / 1000);
                } else {
                    seconds = browserAge;
                    key = this.store.sealBrowserLink(publicKey, this.store.now() + seconds * 1000, ...scope);
                }
            }
            res.setHeader('Set-Cookie', name + '=' + key + '; Path=/api; HttpOnly; SameSite=Strict; Max-Age=' + seconds);
            return this.issueSession(res, name, key, this.store.now() + seconds * 1000);
        }
        requireApi(cookies.size, 401, 'session_required');
        if (method === 'POST' && (path === '/api/local/session/challenge' || path === '/api/local/session/resume')) {
            requireApi(origin === LOCAL_CHAT_ORIGIN, 403);
            const body = await readBody(req, 1024);
            // Older browsers have a single unsuffixed enrollment.
            const selected = typeof body.publicKey === 'string' ? nameFor(body.publicKey) :
                cookies.size === 1 ? [...cookies.keys()][0]! : prefix;
            const name = cookies.has(selected) ? selected : prefix;
            const cookie = cookies.get(name);
            requireApi(cookie, 401, 'session_required');
            const link = this.store.browserLink(cookie, ...scope);
            requireApi(link && this.#isOpen() && (body.publicKey === undefined || link.publicKey === body.publicKey), 401, 'session_required');
            if (path.endsWith('/challenge')) {
                requireApi(this.#challenges.size < 128, 429);
                const challenge = token();
                this.#challenges.set(challenge, { cookie, expiresAt: this.store.now() + 30_000 });
                return json(res, { challenge });
            }
            const { challenge, signature } = body;
            requireApi(typeof challenge === 'string' && typeof signature === 'string', 401, 'session_required');
            const pending = this.#challenges.get(challenge);
            this.#challenges.delete(challenge);
            requireApi(pending?.cookie === cookie && pending.expiresAt > this.store.now(), 401, 'session_required');
            requireApi(verify('sha256', Buffer.from(challenge), {
                key: browserKey(link.publicKey), dsaEncoding: 'ieee-p1363',
            }, Buffer.from(signature, 'base64')), 401, 'session_required');
            return this.issueSession(res, name, cookie, link.expiresAt);
        }
        const stream = method === 'GET' && path === '/api/events';
        const ticketId = stream ? url.searchParams.get('ticket') : null;
        const ticket = ticketId ? this.#tickets.get(ticketId) : undefined;
        if (ticketId !== null) {
            this.#tickets.delete(ticketId);
            requireApi(ticket && ticket.expiresAt > this.store.now(), 403);
        }
        const secret = req.headers['x-or3-session'];
        const session = ticket?.session ?? (typeof secret === 'string' ? this.#sessions.get(secret) : undefined);
        requireApi(session && cookies.get(session.cookieName) === session.cookie, 403, 'session_required');
        requireApi(session.expiresAt > this.store.now(), 401, 'session_required');
        requireApi(ticket || req.headers['x-or3-csrf'] === session.csrfToken, 403, 'invalid_csrf');
        if (stream) {
            const after = Number(req.headers['last-event-id'] ?? ticket?.after ?? this.store.latestSeq());
            requireApi(Number.isSafeInteger(after) && after >= 0);
            return this.openStream(res, session, after);
        }
        if (method === 'GET' && path === '/api/local/session') return json(res, { expiresAt: session.expiresAt });
        if (method === 'GET') {
            const { status, body } = await session.client.request({ method, path: raw });
            return json(res, body, status);
        }
        const body = await readBody(req, bodyLimit(method ?? '', path));
        requireApi(this.#isOpen() && session.expiresAt > this.store.now(), 401, 'session_required');
        if (method === 'POST' && path === '/api/events/ticket') {
            const after = body.lastEventId;
            requireApi(
                after === undefined || (typeof after === 'number' && Number.isSafeInteger(after) && after >= 0),
            );
            const tokenId = token(),
                expiresAt = Math.min(session.expiresAt, this.store.now() + 15000);
            this.#tickets.set(tokenId, { session, expiresAt, after: after ?? this.store.latestSeq() });
            return json(res, { ticket: tokenId, expiresAt });
        }
        // Dialogs and sign-ins stop when the browser gives up on them, or the connector closes.
        const gone = new AbortController();
        res.once('close', () => gone.abort());
        const result = await session.client.request({ method: method ?? '', path: raw, body, signal: gone.signal });
        json(res, result.body, result.status);
    }
}
