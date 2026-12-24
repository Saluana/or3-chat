import { isDeepStrictEqual } from 'node:util';
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { EventStreams } from './event-stream.ts';
import {
    isSafeErrorCode,
    safeErrors,
    isRecord,
    isDeviceScope,
    isIdentifier,
    type AgentEvent,
    type AgentBinding,
    type AgentThread,
    type ApprovalRequest,
} from '../contracts/index.ts';
import type { JournalStore, NewTurn, QueuedMessage } from '../storage/index.ts';
import {
    HostAuthority,
    LOCAL_OWNER_ID,
    LOCAL_WORKSPACE_ID,
    sanitizeUntrustedTextBoundary,
} from '../trust/index.ts';
import { guardOutboundChannelText } from '../adapters/channel/channel-text-guard.ts';
import { answerMessage, checkAnswers } from '../adapters/acp/elicitation.ts';
import type { MediaFile, SteerOutcome } from '../adapters/types.ts';
import type { AdapterRuntime, TurnContext } from './runtime.ts';

const csp =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
// Browser enrollment requires a single-use launch from the trusted local app.
export const LOCAL_CHAT_ORIGIN = 'http://127.0.0.1:3000';
const token = () => randomBytes(32).toString('base64url');
const maxAge = 8 * 60 * 60;
const browserAge = 30 * 24 * 60 * 60;
const folderDialogMs = 5 * 60_000;

function browserKey(spki: unknown) {
    requireHttp(typeof spki === 'string' && spki.length === 124);
    const key = createPublicKey({ key: Buffer.from(spki, 'base64'), type: 'spki', format: 'der' });
    requireHttp(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1');
    return key;
}
class HttpError extends Error {
    status: number;
    constructor(status: number, code: string) {
        super(code);
        this.status = status;
    }
}
function requireHttp(condition: unknown, status = 400, code = 'invalid_request'): asserts condition {
    if (!condition) throw new HttpError(status, code);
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
type Outgoing = Pick<QueuedMessage, 'id' | 'text' | 'files'>;
/** `held` is set when the owner presses Stop while the message is on its way. */
interface Delivery { threadId: string; text: string; files: MediaFile[]; held: boolean; done?: Promise<FollowUp> }
type FollowUp = { outcome: 'sent' | 'queued'; message?: ReturnType<JournalStore['getMessage']> };

// Only authenticated message posts can carry files. Keep bytes out of journal events.
function readAttachments(input: unknown, binding: AgentBinding): MediaFile[] {
    if (input === undefined) return [];
    requireHttp(Array.isArray(input) && input.length <= 16, 422, 'unsupported_attachment');
    const rules = binding.capabilities.attachments;
    let remaining = Math.min(rules.maxBytes ?? 0, 5 * 1024 * 1024);
    return input.map(file => {
        requireHttp(rules.supported && isRecord(file), 422, 'unsupported_attachment');
        const { name, mimeType, dataBase64 } = file;
        requireHttp(typeof name === 'string' && name.trim() && name !== '.' && name !== '..' && name.length <= 255 &&
            !/[\/\\\p{Cc}\p{Bidi_Control}]/u.test(name) &&
            typeof mimeType === 'string' && rules.allowedMimeTypes?.includes(mimeType) &&
            typeof dataBase64 === 'string' && dataBase64.length > 0, 422, 'unsupported_attachment');
        const bytes = Buffer.from(dataBase64, 'base64');
        remaining -= bytes.length;
        requireHttp(remaining >= 0, 413, 'too_large');
        requireHttp(bytes.toString('base64') === dataBase64, 422, 'unsupported_attachment');
        return { name, mimeType, dataBase64, sizeBytes: bytes.length };
    });
}

async function readBody(req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        size += chunk.length;
        requireHttp(size <= limit, 413, 'too_large');
        chunks.push(chunk);
    }
    if (!size) return {};
    requireHttp(req.headers['content-type']?.split(';')[0]?.trim() === 'application/json', 415, 'json_required');
    try {
        const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (isRecord(data)) return data;
    } catch {
        /* Never echo private input. */
    }
    throw new HttpError(400, 'invalid_json');
}
interface Session {
    csrfToken: string;
    sessionSecret: string;
    cookie: string;
    cookieName: string;
    viewed?: string;
    viewUntil?: number;
    expiresAt: number;
}
export interface LoopbackServerOptions {
    store: JournalStore;
    runtime?: AdapterRuntime;
    allowExperimentalPairingForTests?: boolean;
    onExchange?: (nonce: string) => void;
    port?: number;
    ownerId?: string;
    workspaceId?: string;
}
export class LoopbackConnectorServer {
    readonly store: JournalStore;
    readonly authority: HostAuthority;
    readonly ownerId: string;
    readonly workspaceId: string;
    readonly runtime?: AdapterRuntime;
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
                const code =
                    error instanceof Error && isSafeErrorCode(error.message) ? error.message : 'agent_error';
                json(res, { code, message: safeErrors[code] }, error instanceof HttpError ? error.status : 409);
            });
        },
    );
    #origin = '';
    #launches = new Map<string, number>();
    #sessions = new Map<string, Session>();
    #challenges = new Map<string, { cookie: string; expiresAt: number }>();
    #tickets = new Map<string, { session: Session; expiresAt: number; after?: number }>();
    #streams: EventStreams;
    #pairing: boolean;
    #onExchange?: LoopbackServerOptions['onExchange'];
    #untrack?: () => void;
    #cursor = 0;
    #hostGeneration = 0;
    #hostPaused = false;
    #revision = 0;
    #stopped = new Map<string, number>();
    #controls = new Map<string, Promise<void>>();
    #connecting = new Set<string>();
    #modelRequests = new Set<string>();
    /** Conversations whose adapter hasn't let go of its last turn yet. */
    #dispatching = new Set<string>();
    /** Messages on their way to the agent, so a repeated request waits instead of sending twice. */
    #followUps = new Map<string, Delivery>();
    /** Lets a browser ignore a slow read that is older than what it already shows. */
    #queueRevision = Date.now();
    #folderDialog?: AbortController;
    #signingIn = false;
    #reconnecting = new Set<string>();
    #heartbeat?: NodeJS.Timeout;
    #timer?: NodeJS.Timeout;
    #unsubscribe?: () => void;
    #closing = false;
    constructor(opts: LoopbackServerOptions) {
        this.store = opts.store;
        this.ownerId = opts.ownerId ?? LOCAL_OWNER_ID;
        this.workspaceId = opts.workspaceId ?? LOCAL_WORKSPACE_ID;
        this.authority = new HostAuthority(this.store, this.ownerId);
        this.runtime = opts.runtime;
        this.#pairing = opts.allowExperimentalPairingForTests === true;
        this.#onExchange = opts.onExchange;
        this.#streams = new EventStreams(this.store, this.ownerId, this.workspaceId);
        this.port = opts.port ?? 0;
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
        requireHttp(address && typeof address !== 'string' && address.address === '127.0.0.1');
        // Reserve the previous port before touching interrupted work. Keep API requests
        // out until the journal and adapters agree on which bindings are available.
        const interrupted = recoverBindings ? this.store.reconcileOnRestart() : [];
        await this.runtime?.start?.();
        await this.restoreBindings(interrupted);
        this.#origin = 'http://127.0.0.1:' + address.port;
        this.#revision = this.store.externalRevision();
        this.#cursor = this.store.latestSeq();
        this.#hostGeneration = this.store.getHostState().hostGeneration;
        this.#hostPaused = this.store.getHostState().paused;
        this.#unsubscribe = this.store.subscribe(() => this.drain());
        this.#untrack = this.store.trackViews((id) =>
            [...this.#sessions.values()].some(
                (s) => s.expiresAt > this.store.now() && (s.viewUntil ?? 0) > this.store.now() && s.viewed === id,
            ),
        );
        this.#timer = setInterval(() => this.poll(), 500);
        this.#timer.unref();
        this.#heartbeat = setInterval(() => this.#streams.tick(true), 20_000);
        this.#heartbeat.unref();
        return { origin: this.origin, port: address.port, ...this.issueLaunch() };
    }
    issueLaunch() {
        requireHttp(this.origin && !this.#closing, 503);
        const launchNonce = token();
        this.#launches.set(launchNonce, this.store.now() + 120_000);
        return { launchNonce, launchUrl: LOCAL_CHAT_ORIGIN + '/chat#or3-agent=' + new URL(this.origin).port + '.' + launchNonce };
    }
    private control(key: string, work: () => Promise<void> | void) {
        const running = this.#controls.get(key);
        if (running) return running;
        const operation = Promise.resolve()
            .then(work)
            .finally(() => this.#controls.delete(key));
        this.#controls.set(key, operation);
        void operation.catch(() => {
            /* Durable authority has already been fenced. */
        });
        return operation;
    }
    private drain() {
        if (this.#closing) return;
        for (;;) {
            const batch = this.store.eventsSince(this.ownerId, this.#cursor);
            for (const event of batch) {
                this.#cursor = event.seq;
                if (this.store.getThread(this.ownerId, event.threadId).workspaceId !== this.workspaceId) continue;
                this.#streams.publish(event);
                if (event.type === 'turn.state') queueMicrotask(() => this.advanceQueue(event.threadId));
                if (
                    event.type === 'approval.resolved' &&
                    (event.status === 'expired' || event.status === 'cancelled')
                ) {
                    const reason = event.status;
                    void this.control('approval:' + event.approvalId, () =>
                        this.runtime?.cancelApproval(event.approvalId, reason),
                    );
                }
            }
            if (batch.length < 512) break;
        }
    }
    private stopBinding(id: string, disconnect = false) {
        return this.control((disconnect ? 'disconnect:' : 'pause:') + id, () =>
            disconnect ? this.runtime?.disconnectBinding(id) : this.runtime?.pauseBinding(id),
        );
    }
    // A CLI may change a binding before it has a thread (and therefore before
    // it has any journal events). data_version observes commits by other handles.
    private syncBindings() {
        const revision = this.store.externalRevision();
        const { hostGeneration: generation, paused } = this.store.getHostState();
        const hostChanged = generation !== this.#hostGeneration;
        if (!hostChanged && revision === this.#revision) return;
        for (const id of this.store.bindingIds(this.ownerId)) {
            try {
                const b = this.store.getBinding(this.ownerId, id);
                if (b.workspaceId !== this.workspaceId) continue;
                if (b.status === 'disconnected' || b.status === 'paused') {
                    if (this.#stopped.get(id) === b.bindingGeneration) continue;
                    this.#stopped.set(id, b.bindingGeneration);
                    void this.stopBinding(id, b.status === 'disconnected');
                    this.store.flushDeltas(undefined, id);
                } else if (hostChanged) {
                    void this.stopBinding(id);
                    if (b.status === 'connected') this.store.setBindingStatus(this.ownerId, id, 'offline');
                }
            } catch {
                // Fencing an unreadable record must not skip any other active children.
                void this.stopBinding(id);
            }
        }
        this.#revision = revision;
        this.#hostGeneration = generation;
        if (this.#hostPaused !== paused) {
            this.#hostPaused = paused;
            this.#streams.refreshHost();
        }
    }
    private poll() {
        try {
            this.syncBindings();
            this.store.expireApprovals();
            this.drain();
            this.authority.refreshSessions();
            const now = this.store.now();
            for (const [key, expiry] of this.#launches) if (expiry <= now) this.#launches.delete(key);
            for (const [key, entry] of this.#challenges) if (entry.expiresAt <= now) this.#challenges.delete(key);
            for (const [key, ticket] of this.#tickets) if (ticket.expiresAt <= now) this.#tickets.delete(key);
            for (const [key, session] of this.#sessions) if (session.expiresAt <= now) this.#sessions.delete(key);
            this.#streams.tick(false);
        } catch {
            this.#streams.close();
        }
    }
    async close() {
        this.#closing = true;
        this.#unsubscribe?.();
        this.#untrack?.();
        clearInterval(this.#timer);
        clearInterval(this.#heartbeat);
        this.#sessions.clear();
        this.#challenges.clear();
        this.#tickets.clear();
        this.#launches.clear();
        this.#streams.close();
        if (this.#http.listening) {
            const closing = new Promise<void>((resolve) => this.#http.close(() => resolve()));
            this.#http.closeAllConnections();
            await closing;
        }
        await Promise.allSettled(this.#controls.values());
        await this.runtime?.close?.();
    }
    private issueSession(res: ServerResponse, cookieName: string, cookie: string, linkedUntil: number) {
        const credentials = {
            sessionSecret: token(),
            csrfToken: token(),
            expiresAt: Math.min(this.store.now() + maxAge * 1000, linkedUntil),
        };
        this.#sessions.set(credentials.sessionSecret, { ...credentials, cookieName, cookie });
        return json(res, credentials);
    }
    private async handle(req: IncomingMessage, res: ServerResponse) {
        if (!this.origin) {
            if (req.headers.origin === LOCAL_CHAT_ORIGIN) {
                res.setHeader('Access-Control-Allow-Origin', LOCAL_CHAT_ORIGIN);
                res.setHeader('Access-Control-Allow-Credentials', 'true');
            }
            throw new HttpError(503, 'starting');
        }
        const method = req.method;
        const raw = req.url ?? '';
        requireHttp(
            req.headersDistinct.host?.length === 1 && 'http://' + req.headers.host === this.origin,
            403,
            'invalid_host',
        );
        requireHttp(raw.startsWith('/') && !raw.startsWith('//') && !/[\\%]|\.\./.test(raw.split('?')[0]!), 400);
        const url = new URL(raw, this.origin);
        const path = url.pathname;
        const origin = req.headers.origin;
        requireHttp(path.startsWith('/api/'), 404, 'not_found');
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
            requireHttp(origin === undefined || origin === this.origin, 403, 'invalid_origin');
            if (method === 'GET' && path === '/api/health') return json(res, { ok: true });
            requireHttp(origin === this.origin ||
                (method === 'GET' && req.headers['sec-fetch-site'] === 'same-origin'), 403, 'invalid_origin');
        }
        requireHttp(!this.#closing, 503, 'shutting_down');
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
            requireHttp(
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
                requireHttp(origin === LOCAL_CHAT_ORIGIN && typeof publicKey === 'string', 403);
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
        requireHttp(cookies.size, 401, 'session_required');
        if (method === 'POST' && (path === '/api/local/session/challenge' || path === '/api/local/session/resume')) {
            requireHttp(origin === LOCAL_CHAT_ORIGIN, 403);
            const body = await readBody(req, 1024);
            // Older browsers have a single unsuffixed enrollment.
            const selected = typeof body.publicKey === 'string' ? nameFor(body.publicKey) :
                cookies.size === 1 ? [...cookies.keys()][0]! : prefix;
            const name = cookies.has(selected) ? selected : prefix;
            const cookie = cookies.get(name);
            requireHttp(cookie, 401, 'session_required');
            const link = this.store.browserLink(cookie, ...scope);
            requireHttp(link && !this.#closing && (body.publicKey === undefined || link.publicKey === body.publicKey), 401, 'session_required');
            if (path.endsWith('/challenge')) {
                requireHttp(this.#challenges.size < 128, 429);
                const challenge = token();
                this.#challenges.set(challenge, { cookie, expiresAt: this.store.now() + 30_000 });
                return json(res, { challenge });
            }
            const { challenge, signature } = body;
            requireHttp(typeof challenge === 'string' && typeof signature === 'string', 401, 'session_required');
            const pending = this.#challenges.get(challenge);
            this.#challenges.delete(challenge);
            requireHttp(pending?.cookie === cookie && pending.expiresAt > this.store.now(), 401, 'session_required');
            requireHttp(verify('sha256', Buffer.from(challenge), {
                key: browserKey(link.publicKey), dsaEncoding: 'ieee-p1363',
            }, Buffer.from(signature, 'base64')), 401, 'session_required');
            return this.issueSession(res, name, cookie, link.expiresAt);
        }
        const stream = method === 'GET' && path === '/api/events';
        const ticketId = stream ? url.searchParams.get('ticket') : null;
        const ticket = ticketId ? this.#tickets.get(ticketId) : undefined;
        if (ticketId !== null) {
            this.#tickets.delete(ticketId);
            requireHttp(ticket && ticket.expiresAt > this.store.now(), 403);
        }
        const secret = req.headers['x-or3-session'];
        const session = ticket?.session ?? (typeof secret === 'string' ? this.#sessions.get(secret) : undefined);
        requireHttp(session && cookies.get(session.cookieName) === session.cookie, 403, 'session_required');
        requireHttp(session.expiresAt > this.store.now(), 401, 'session_required');
        requireHttp(ticket || req.headers['x-or3-csrf'] === session.csrfToken, 403, 'invalid_csrf');
        if (stream) {
            const after = Number(req.headers['last-event-id'] ?? ticket?.after ?? this.store.latestSeq());
            requireHttp(Number.isSafeInteger(after) && after >= 0);
            return this.#streams.open(res, session.expiresAt, after);
        }
        if (method === 'GET' && path === '/api/local/session') return json(res, { expiresAt: session.expiresAt });
        if (method === 'GET') return json(res, await this.read(url));
        const messagePost = method === 'POST' && /^\/api\/threads\/[^/]+\/(?:messages|queue|queue\/[^/]+\/restore)$/.test(path);
        const body = await readBody(req, messagePost ? 7 * 1024 * 1024 : undefined);
        requireHttp(!this.#closing && session.expiresAt > this.store.now(), 401, 'session_required');
        if (method === 'POST' && path === '/api/events/ticket') {
            const after = body.lastEventId;
            requireHttp(
                after === undefined || (typeof after === 'number' && Number.isSafeInteger(after) && after >= 0),
            );
            const tokenId = token(),
                expiresAt = Math.min(session.expiresAt, this.store.now() + 15000);
            this.#tickets.set(tokenId, { session, expiresAt, after: after ?? this.store.latestSeq() });
            return json(res, { ticket: tokenId, expiresAt });
        }
        if (
            method === 'POST' &&
            !this.#pairing &&
            (path === '/api/devices/invitations' || path.startsWith('/api/devices/invitations/'))
        )
            throw new HttpError(503, 'remote_access_disabled');
        // Dialogs and sign-ins stop when the browser gives up on them, or the connector closes.
        const gone = new AbortController();
        res.once('close', () => gone.abort());
        const result = await this.mutate(method ?? '', path, body, session, gone.signal);
        if (path.startsWith('/api/bindings') || (isRecord(result) && 'thread' in result))
            this.#streams.refreshHost();
        json(res, result);
    }
    private binding(id: string) {
        const b = this.store.getBinding(this.ownerId, id);
        requireHttp(b.workspaceId === this.workspaceId, 404, 'not_found');
        return b;
    }
    private thread(id: string) {
        const t = this.store.getThread(this.ownerId, id);
        requireHttp(t.workspaceId === this.workspaceId, 404, 'not_found');
        return t;
    }
    private async read(url: URL) {
        const { store, ownerId, workspaceId } = this;
        if (url.pathname === '/api/state') {
            const catalog = (await this.runtime?.detectCatalog()) ?? [];
            this.syncBindings();
            const host = store.getHostState();
            const all = store.listBindings(ownerId).filter((b) => b.workspaceId === workspaceId);
            const bindings = all.filter((b) => b.status !== 'disconnected');
            const pastBindings = all.filter((b) => b.status === 'disconnected');
            const threads = store.listThreads(ownerId).filter((t) => t.workspaceId === workspaceId);
            const ids = new Set(bindings.map((b) => b.id));
            const workspaceIds = new Set(all.map((b) => b.id));
            const { instanceEnabled, userEnabled, hostRemoteEnabled, hostGeneration } = host;
            return {
                host,
                toggles: { instanceEnabled, userEnabled, hostRemoteEnabled, hostGeneration },
                bindings,
                pastBindings,
                threads: threads.filter((t) => ids.has(t.bindingId) && !t.archived),
                pastThreads: threads.filter((t) => !ids.has(t.bindingId) || t.archived),
                lastEventId: store.latestSeq(),
                needsYou: store.getNeedsYouItems(ownerId).filter((i) => ids.has(i.bindingId)),
                devices: store
                    .listDevices()
                    .filter((d) => d.agentIds.every((id) => workspaceIds.has(id)) && d.revokedAt === undefined),
                catalog,
            };
        }
        if (url.pathname === '/api/search')
            return {
                results: store.search(ownerId, url.searchParams.get('q') ?? '', 50, workspaceId),
            };
        const media = /^\/api\/threads\/([^/]+)\/media\/([a-f0-9-]+)$/.exec(url.pathname);
        if (media) {
            const thread = this.thread(media[1]);
            const dataBase64 = store.readMedia(ownerId, thread.id, media[2]);
            requireHttp(dataBase64, 404, 'not_found');
            return { dataBase64 };
        }
        const match = /^\/api\/threads\/([^/]+)\/messages$/.exec(url.pathname);
        if (match) {
            const thread = this.thread(match[1]);
            if (url.searchParams.get('preview') === '1') {
                return { preview: store.latestMessagePreview(ownerId, thread.id) };
            }
            const messages = store.listMessages(ownerId, thread.id);
            const { activity, reasoning, partials } = store.listActivity(ownerId, thread.id);
            // Pre-media Codex messages have no inline bytes. Recover only a
            // completed generation recorded for this exact reply and session.
            const generations = activity.filter(call => call.requestId && call.status === 'completed' &&
                call.summary === 'Image generation');
            if (generations.length && this.runtime?.generatedImage) {
                const binding = this.binding(thread.bindingId);
                for (const message of messages) {
                    if (message.role !== 'assistant' || message.media?.length || !message.requestId) continue;
                    const images = [];
                    let remaining = 10 * 1024 * 1024;
                    for (const call of generations) {
                        if (call.requestId !== message.requestId || images.length >= 16) continue;
                        const file = this.runtime.generatedImage(binding, thread, call.toolCallId);
                        if (file && file.sizeBytes <= remaining) {
                            images.push(file);
                            remaining -= file.sizeBytes;
                        }
                    }
                    if (images.length) message.media = store.restoreGeneratedMedia(ownerId, message, images);
                }
            }
            return {
                thread,
                messages,
                lastEventId: store.latestSeq(),
                turns: store.listTurns(ownerId, thread.id),
                activity,
                reasoning,
                partials,
                approvals: store.listApprovals(ownerId, thread.id),
                ...this.queueState(thread.id),
            };
        }
        throw new HttpError(404, 'not_found');
    }
    /** The browser acted on this binding as it is now, not as it was before a pause or relink. */
    private requireGeneration(b: AgentBinding, body: Record<string, unknown>) {
        requireHttp(
            body.hostGeneration === b.hostGeneration && body.bindingGeneration === b.bindingGeneration,
            409,
            'stale_authority',
        );
    }
    private async chooseFolder(thread: AgentThread, body: Record<string, unknown>, signal: AbortSignal) {
        const { store, ownerId, runtime } = this;
        requireHttp(body.choice === 'choose' || body.choice === 'default');
        const requireOpen = () => {
            this.requireGeneration(this.binding(thread.bindingId), body);
            requireHttp(!this.#closing && !this.#modelRequests.has(thread.id) &&
                store.canChooseFolder(ownerId, thread.id), 409, 'not_sent');
        };
        requireOpen();
        if (body.choice === 'default') return store.setFolder(ownerId, thread.id);
        requireHttp(runtime?.chooseFolder, 409, 'folder_dialog_unavailable');
        // Asking again replaces a dialog that may be lost behind other windows.
        this.#folderDialog?.abort();
        const dialog = (this.#folderDialog = new AbortController());
        const folder = thread.workingDirectory ?? this.binding(thread.bindingId).workingDirectory;
        try {
            const picked = await runtime.chooseFolder(
                folder.path,
                AbortSignal.any([signal, dialog.signal, AbortSignal.timeout(folderDialogMs)]),
            );
            if (!picked || signal.aborted || dialog.signal.aborted) return { thread: this.thread(thread.id) };
            requireOpen();
            return store.setFolder(ownerId, thread.id, picked.isDefaultSafeDir ? undefined : picked);
        } finally {
            if (this.#folderDialog === dialog) this.#folderDialog = undefined;
        }
    }
    private async deleteThread(thread: AgentThread, body: Record<string, unknown>) {
        const { store, ownerId, runtime } = this;
        const { id } = thread;
        const binding = this.binding(thread.bindingId);
        this.requireGeneration(binding, body);
        requireHttp(body.deleteAgentCopy === undefined || typeof body.deleteAgentCopy === 'boolean');
        requireHttp(!body.deleteAgentCopy || binding.capabilities.sessionDelete, 409, 'unsupported');
        requireHttp(!this.#modelRequests.has(id), 409, 'agent_still_running');
        // Nothing new may start in a conversation that is going away.
        this.#modelRequests.add(id);
        this.holdQueue(id);
        try {
            for (const { requestId, state } of store.listTurns(ownerId, id)) {
                if (state === 'stored') store.markCancelled(ownerId, requestId);
                if (state !== 'dispatched' && state !== 'agent_accepted') continue;
                const stopped = binding.capabilities.cancellation && (await runtime?.cancel?.(this.context(id, requestId)));
                const current = store.getTurn(ownerId, requestId).state;
                if (stopped && (current === 'dispatched' || current === 'agent_accepted')) store.markCancelled(ownerId, requestId);
            }
            requireHttp(!store.hasRunningTurn(id), 409, 'agent_still_running');
            await runtime?.removeThread?.(binding, this.thread(id), body.deleteAgentCopy === true);
            store.deleteThread(ownerId, id);
        } finally {
            this.#modelRequests.delete(id);
        }
        this.#streams.threadDeleted(id);
        return { ok: true };
    }
    private readMessage(thread: AgentThread, body: Record<string, unknown>): Outgoing {
        const id = body.idempotencyKey;
        requireHttp(isIdentifier(id), 409, 'stale_authority');
        const binding = this.binding(thread.bindingId);
        const files = readAttachments(body.attachments, binding);
        const raw = body.text ?? body.userText;
        const text = files.length && raw === '' ? '' : sanitizeUntrustedTextBoundary(raw).text;
        // Refused here, it never becomes part of the conversation. The channel checks again before sending.
        requireHttp(binding.protocol !== 'channel' || guardOutboundChannelText(text).allowed, 422, 'text_command_blocked');
        return { id, files, text };
    }
    /** `queued` moves a message out of the queue in the same transaction that sends it. */
    private startTurn(threadId: string, message: Outgoing, generation: Pick<NewTurn, 'hostGeneration' | 'bindingGeneration'>, queued = false) {
        const { store, ownerId } = this;
        const { id, text, files } = message;
        store.requireEnabled();
        requireHttp(this.runtime, 503, 'agent_offline');
        const result = store.transaction(() => {
            const saved = store.storeTurn(ownerId, {
                threadId,
                userText: text,
                media: files,
                attachmentNames: files.length ? files.map(file => file.name) : undefined,
                idempotencyKey: id,
                messageId: queued ? id : undefined,
                hostGeneration: generation.hostGeneration,
                bindingGeneration: generation.bindingGeneration,
            });
            if (saved.created) requireHttp(!store.hasUncertainTurn(threadId), 409, 'result_unconfirmed');
            if (queued) store.removeQueued(ownerId, id);
            return saved;
        });
        if (result.created) {
            store.markDispatched(ownerId, result.turn.requestId);
            const ctx = this.context(threadId, result.turn.requestId);
            ctx.attachments = files;
            void this.dispatch(ctx, queued ? message : undefined).catch(() => {
                /* Startup reconciliation preserves uncertainty. */
            });
        }
        return result;
    }
    /** Something has to finish before this conversation can take another turn. */
    private isBusy(threadId: string) {
        return this.#dispatching.has(threadId) || this.#modelRequests.has(threadId) || this.store.hasRunningTurn(threadId);
    }
    private queueState(threadId: string) {
        const queue = this.store.listQueued(this.ownerId, threadId)
            .map(item => item.state === 'unsure' && this.#followUps.has(item.id) ? { ...item, state: 'sending' } : item);
        return { queue, queueRevision: this.#queueRevision };
    }
    private queueChanged() {
        this.#queueRevision = Math.max(this.#queueRevision + 1, Date.now());
        this.#streams.refreshHost();
    }
    /** The owner said stop: nothing written before this goes out by itself, not even a message being handed over. */
    private holdQueue(threadId: string) {
        for (const delivery of this.#followUps.values()) if (delivery.threadId === threadId) delivery.held = true;
        if (this.store.holdQueued(this.ownerId, threadId)) this.queueChanged();
    }
    /** Sends the next waiting message. It runs here, so no browser tab has to stay open for it. */
    private advanceQueue(threadId: string) {
        if (this.#closing) return;
        const { store, ownerId } = this;
        try {
            if (this.isBusy(threadId)) return;
            const next = store.nextQueued(ownerId, threadId);
            if (!next) return;
            try {
                this.startTurn(threadId, next, this.binding(this.thread(threadId).bindingId), true);
            } catch {
                store.holdQueued(ownerId, threadId);
            }
            this.queueChanged();
        } catch {
            // The message is still stored. The next event, or the owner, tries again.
        }
    }
    private knownFollowUp(threadId: string, { id, text, files }: Outgoing) {
        const queued = this.store.getQueued(this.ownerId, threadId, id);
        if (queued) {
            requireHttp(queued.text === text && isDeepStrictEqual(queued.files, files), 409);
            return true;
        }
        const sent = this.store.getMessage(this.ownerId, threadId, id);
        if (!sent) return false;
        requireHttp(sent.role === 'user' && sent.content === text && this.store.matchesMedia(this.ownerId, sent, files), 409);
        return true;
    }
    /** Queue by default. Steering must be explicitly requested. */
    private followUp(thread: AgentThread, message: Outgoing, steer = false): Promise<FollowUp> {
        const known = this.#followUps.get(message.id);
        if (known) {
            requireHttp(known.threadId === thread.id && known.text === message.text && isDeepStrictEqual(known.files, message.files), 409, 'stale_authority');
            return known.done!;
        }
        const delivery: Delivery = { threadId: thread.id, text: message.text, files: message.files, held: false };
        this.#followUps.set(message.id, delivery);
        delivery.done = this.deliver(thread, message, delivery, steer).finally(() => this.#followUps.delete(message.id));
        return delivery.done;
    }
    private async deliver(thread: AgentThread, message: Outgoing, delivery: Delivery, steer: boolean): Promise<FollowUp> {
        const { store, ownerId, runtime } = this;
        const { id, text, files } = message;
        const outcome = (): FollowUp => {
            const sent = store.getMessage(ownerId, thread.id, id);
            return sent ? { outcome: 'sent', message: sent } : { outcome: 'queued' };
        };
        // Asked again after the first answer was lost.
        if (this.knownFollowUp(thread.id, message)) return outcome();
        const binding = store.requireActiveBinding(ownerId, thread.bindingId);
        requireHttp(!thread.archived, 409, 'agent_offline');
        const turn = store.runningTurn(ownerId, thread.id);
        const joins = steer && !!turn && turn.state !== 'stored' && !!runtime?.steer && binding.capabilities.steering === true &&
            !/^\s*\//.test(text) && !store.nextQueued(ownerId, thread.id);
        // Saved before it leaves. If the connector stops now, the owner still finds it.
        store.enqueue(ownerId, thread.id, { id, text, files, state: joins ? 'unsure' : 'waiting' });
        if (joins) {
            // A refusal means the agent did not take it, so it can still go out after the reply.
            let result: SteerOutcome = 'not_running';
            try {
                const ctx = this.context(thread.id, turn.requestId);
                ctx.attachments = files;
                result = await runtime!.steer!(ctx, { text });
            } catch { /* Not taken. */ }
            if (result === 'sent') {
                store.transaction(() => {
                    store.recordSteer(ownerId, thread.id, id, text, files);
                    store.removeQueued(ownerId, id);
                });
                return outcome();
            }
            if (result === 'not_running') {
                const failed = ['failed', 'uncertain'].includes(store.getTurn(ownerId, turn.requestId).state);
                store.setQueued(ownerId, id, delivery.held || failed ? 'held' : 'waiting');
            }
        } else if (!this.isBusy(thread.id)) {
            try {
                this.startTurn(thread.id, message, binding, true);
            } catch (error) {
                store.removeQueued(ownerId, id);
                throw error;
            }
        }
        this.advanceQueue(thread.id);
        this.queueChanged();
        return outcome();
    }
    /** The agent carried on without this answer, so it goes out as a message like any other. */
    private async answerDetached(a: ApprovalRequest, body: Record<string, unknown>) {
        const { store, ownerId } = this;
        const option = a.options.find(({ id }) => id === body.optionId);
        requireHttp(option);
        if (option.kind === 'answer' && a.status === 'pending') {
            const thread = this.thread(a.threadId);
            this.requireGeneration(this.binding(thread.bindingId), body);
            const answers = checkAnswers(a.form!, body.answers);
            const text = answers && answerMessage(a.form!, answers);
            requireHttp(text && text.length <= 64_000, 422, 'invalid_answer');
            await this.followUp(thread, { id: a.approvalId, text, files: [] });
        }
        const latest = store.getApproval(ownerId, a.approvalId);
        return {
            approval: latest.status === 'pending' ? store.closeDetachedQuestion(ownerId, a.approvalId, option.id) : latest,
            ...this.queueState(a.threadId),
        };
    }
    private context(threadId: string, id: string): TurnContext {
        const { store, ownerId } = this;
        const thread = this.thread(threadId);
        const binding = this.binding(thread.bindingId);
        const turn = store.getTurn(ownerId, id);
        requireHttp(turn.threadId === thread.id && turn.bindingId === binding.id);
        const requireCurrent = () => {
            const current = store.requireActiveBinding(ownerId, binding.id);
            requireHttp(
                !this.#closing &&
                    current.hostGeneration === turn.hostGeneration &&
                    current.bindingGeneration === turn.bindingGeneration,
                409,
                'stale_authority',
            );
            requireHttp(
                (turn.state === 'uncertain' ? ['uncertain'] : ['dispatched', 'agent_accepted']).includes(
                    store.getTurn(ownerId, id).state,
                ),
                409,
                'turn_closed',
            );
        };
        return { store, thread, binding, turn, requireCurrent };
    }
    private async dispatch(ctx: TurnContext, queued?: Outgoing) {
        const threadId = ctx.thread.id;
        this.#dispatching.add(threadId);
        try {
            ctx.requireCurrent();
            const result = await this.runtime!.sendTurn(ctx);
            if (this.#closing) return;
            const { store, ownerId } = this;
            const turn = store.getTurn(ownerId, ctx.turn.requestId);
            if (!['dispatched', 'agent_accepted'].includes(turn.state)) return;
            const id = turn.requestId;
            if (!result.dispatched) {
                store.transaction(() => {
                    store.markFailed(ownerId, id, result.code, true);
                    // Nobody may have been watching, so it stays ready to send. Its old key belongs to the failed turn.
                    if (queued) store.enqueue(ownerId, threadId, {
                        id: randomUUID(), text: queued.text, files: queued.files, state: 'held',
                    }, true);
                });
                if (queued) this.queueChanged();
                return;
            }
            if (result.accepted && turn.state === 'dispatched') store.markAgentAccepted(ownerId, id);
            if (result.uncertain) store.markUncertain(ownerId, id);
            else if (result.completed) store.markCompleted(ownerId, id);
            else if (!result.accepted) {
                if (result.code) store.markFailed(ownerId, id, result.code);
                else store.markUncertain(ownerId, id);
            }
        } catch {
            if (this.#closing) return;
            const turn = this.store.getTurn(this.ownerId, ctx.turn.requestId);
            if (['dispatched', 'agent_accepted'].includes(turn.state))
                this.store.markUncertain(this.ownerId, turn.requestId);
        } finally {
            this.#dispatching.delete(threadId);
            this.advanceQueue(threadId);
        }
    }
    private async restoreBindings(interrupted: AgentBinding[]) {
        // Only bindings interrupted by this restart qualify. Never replay a turn.
        const host = this.store.getHostState();
        if (host.paused || !host.userEnabled) return;
        await Promise.allSettled(interrupted.map(async previous => {
            if (previous.ownerId !== this.ownerId || previous.workspaceId !== this.workspaceId) return;
            const binding = this.binding(previous.id);
            if (binding.status !== 'offline' || binding.bindingGeneration !== previous.bindingGeneration ||
                binding.hostGeneration !== previous.hostGeneration) return;
            await this.reconnect(binding, 'reconnect');
        }));
    }
    private async reconnect(b: AgentBinding, action: 'resume' | 'reconnect') {
        const { ownerId, store, runtime } = this;
        const { id } = b;
        const host = store.requireEnabled();
        requireHttp(
            runtime &&
                !this.#reconnecting.has(id) &&
                (action === 'resume'
                    ? b.status === 'paused'
                    : ['offline', 'needs_auth', 'error'].includes(b.status)),
            409,
            'agent_offline',
        );
        this.#reconnecting.add(id);
        try {
            await this.#controls.get('pause:' + id);
            const capabilities = await (action === 'resume'
                ? runtime.resumeBinding(id)
                : runtime.reconnectBinding(id));
            if (
                this.#closing ||
                store.getHostState().hostGeneration !== host.hostGeneration ||
                this.binding(id).bindingGeneration !== b.bindingGeneration
            ) {
                await runtime.pauseBinding(id);
                throw Error('stale_authority');
            }
            const binding = store.setBindingStatus(ownerId, id, 'connected', capabilities || undefined);
            runtime.bindingConnected?.(binding);
            return { binding };
        } finally {
            this.#reconnecting.delete(id);
        }
    }
    private async mutate(method: string, path: string, body: Record<string, unknown>, session: Session, signal: AbortSignal) {
        const { ownerId, workspaceId, store, authority, runtime } = this;
        const [, api, resource, id, action, requestId, verb, ...extra] = path.split('/');
        requireHttp(
            api === 'api' && !extra.length && !path.includes('//') && !path.endsWith('/'),
            404,
            'not_found',
        );
        const post = method === 'POST';
        this.syncBindings();
        if (post && path === '/api/catalog/detect') return { catalog: (await runtime?.detectCatalog()) ?? [] };
        if (post && path === '/api/sign-in') {
            store.requireEnabled();
            const profileId = body.profileId ?? 'default';
            requireHttp(isIdentifier(body.agentKey) && isIdentifier(profileId));
            requireHttp(runtime?.signIn, 409, 'sign_in_unavailable');
            requireHttp(!this.#signingIn, 409, 'sign_in_failed');
            this.#signingIn = true;
            try {
                await runtime.signIn(body.agentKey, profileId, signal);
            } finally {
                this.#signingIn = false;
            }
            return { ok: true };
        }
        if (post && path === '/api/bindings') {
            const host = store.requireEnabled();
            requireHttp(runtime, 503, 'agent_offline');
            const profileId = body.profileId ?? 'default';
            requireHttp(isIdentifier(body.agentKey) && isIdentifier(profileId));
            const key = JSON.stringify([ownerId, body.agentKey, profileId]);
            store.requireUniqueBinding(ownerId, body.agentKey, profileId);
            requireHttp(!this.#connecting.has(key), 409, 'duplicate_binding');
            const input = {
                agentKey: body.agentKey,
                profileId,
                ownerId,
                workspaceId,
                id: randomUUID(),
                hostName: host.hostName,
                hostGeneration: host.hostGeneration,
                bindingGeneration: 1,
            };
            this.#connecting.add(key);
            try {
                const binding = await runtime.connect(input);
                try {
                    requireHttp(
                        !this.#closing &&
                            Object.entries(input).every(
                                ([k, v]) =>
                                    (k === 'id' &&
                                        binding.protocol === 'channel' &&
                                        /^chb_[a-f0-9-]+$/i.test(binding.id)) ||
                                    binding[k as keyof AgentBinding] === v,
                            ),
                    );
                    requireHttp(
                        binding.workingDirectory.isDefaultSafeDir || binding.workingDirectory.hostConfirmed,
                        409,
                        'working_dir_unconfirmed',
                    );
                    store.createBinding(binding);
                } catch (error) {
                    await runtime.disconnectBinding(binding.id);
                    throw error;
                }
                runtime.bindingConnected?.(binding);
                return { binding };
            } finally {
                this.#connecting.delete(key);
            }
        }
        if (resource === 'bindings' && id && !requestId) {
            const b = this.binding(id);
            if (method === 'PATCH' && !action) {
                requireHttp(typeof body.displayName === 'string');
                return { binding: store.renameBinding(ownerId, id, body.displayName) };
            }
            if ((method === 'DELETE' && !action) || (post && action === 'pause')) {
                const binding = store.setBindingStatus(ownerId, id, action ? 'paused' : 'disconnected');
                this.#stopped.set(id, binding.bindingGeneration);
                await this.stopBinding(id, !action);
                return { binding };
            }
            if (post && (action === 'resume' || action === 'reconnect')) {
                return this.reconnect(b, action);
            }
        }
        if (post && path === '/api/threads') {
            requireHttp(isIdentifier(body.bindingId));
            this.binding(body.bindingId);
            return {
                thread: store.createThread(ownerId, {
                    bindingId: body.bindingId,
                    title: typeof body.title === 'string' ? body.title : 'New chat',
                }),
            };
        }
        if (resource === 'threads' && id) {
            const thread = this.thread(id);
            if (method === 'DELETE' && !action) return this.deleteThread(thread, body);
            if (post && action === 'folder' && !requestId) return this.chooseFolder(thread, body, signal);
            if (method === 'PATCH' && !action && body.title !== undefined) {
                requireHttp(typeof body.title === 'string' && Object.keys(body).length === 1);
                const renamed = store.renameThread(ownerId, id, body.title);
                // The agent's own list is a convenience. OR3 keeps the name either way.
                void runtime?.renameSession?.(this.binding(thread.bindingId), renamed).catch(() => {});
                return { thread: renamed };
            }
            if (method === 'PATCH' && !action) {
                requireHttp(
                    !thread.archived && this.binding(thread.bindingId).status !== 'disconnected',
                    409,
                    'agent_offline',
                );
                if (body.viewed === true) {
                    session.viewed = id;
                    session.viewUntil = store.now() + 45000;
                }
                if (body.viewed === false && session.viewed === id) session.viewed = undefined;
                return {
                    thread: store.updateThread(ownerId, id, {
                        muted: typeof body.muted === 'boolean' ? body.muted : undefined,
                        markRead: body.markRead === true || body.read === true,
                    }),
                };
            }
            if (post && action === 'fresh-session' && !requestId) {
                requireHttp(!this.#modelRequests.has(id), 409, 'agent_error');
                requireHttp(body.summaryText === undefined || typeof body.summaryText === 'string');
                return { thread: store.freshSession(ownerId, id, body.summaryText) };
            }
            if (post && (action === 'models' || action === 'fork') && !requestId) {
                const binding = this.binding(thread.bindingId);
                requireHttp(runtime?.sessionModels && !thread.archived && (binding.protocol === 'acp' ||
                    (action === 'models' && binding.capabilities.modelSelection)), 409, 'agent_offline');
                requireHttp(binding.protocol === 'acp' || body.permissionId === undefined);
                requireHttp(body.modelId === undefined || isIdentifier(body.modelId));
                requireHttp(body.effortId === undefined || (isIdentifier(body.effortId) && body.modelId === undefined));
                requireHttp(body.permissionId === undefined || (isIdentifier(body.permissionId) &&
                    body.confirmed === true && body.modelId === undefined && body.effortId === undefined));
                // Looking at a channel's settings opens nothing, so messages need not wait for it.
                const reading = binding.protocol === 'channel' && body.modelId === undefined && body.effortId === undefined;
                requireHttp(reading || (!this.#modelRequests.has(id) && !store.hasOpenTurn(id)), 409, 'agent_error');
                const requireCurrent = () => {
                    const current = store.requireActiveBinding(ownerId, binding.id);
                    requireHttp(!this.#closing && !this.thread(id).archived &&
                        current.hostGeneration === body.hostGeneration &&
                        current.bindingGeneration === body.bindingGeneration, 409, 'stale_authority');
                };
                requireCurrent();
                if (reading) return await runtime.sessionModels(binding, thread, requireCurrent);
                this.#modelRequests.add(id);
                try {
                    if (action === 'fork') {
                        requireHttp(runtime.forkThread && thread.remoteSessionId && !thread.errorCode &&
                            body.permissionId === undefined && body.modelId === undefined && body.effortId === undefined,
                            409, 'not_sent');
                        return { thread: await runtime.forkThread(binding, thread, requireCurrent) };
                    }
                    return await runtime.sessionModels(binding, thread, requireCurrent, body.modelId, body.effortId, body.permissionId);
                } finally {
                    this.#modelRequests.delete(id);
                    this.advanceQueue(id);
                }
            }
            if (post && action === 'messages' && !requestId) {
                const { hostGeneration, bindingGeneration } = body;
                requireHttp(
                    typeof hostGeneration === 'number' && typeof bindingGeneration === 'number', 409, 'stale_authority',
                );
                const message = this.readMessage(thread, body);
                // The sender may not know yet that a reply is running, or that this message already arrived.
                if (!store.hasTurn(ownerId, message.id) &&
                    (this.isBusy(id) || store.getQueued(ownerId, id, message.id) || store.getMessage(ownerId, id, message.id))) {
                    this.requireGeneration(this.binding(thread.bindingId), body);
                    return { ...(await this.followUp(thread, message)), ...this.queueState(id) };
                }
                const result = this.startTurn(id, message, { hostGeneration, bindingGeneration });
                return { turn: store.getTurn(ownerId, result.turn.requestId), duplicate: !result.created };
            }
            if (post && action === 'queue' && !requestId) {
                const message = this.readMessage(thread, body);
                this.requireGeneration(this.binding(thread.bindingId), body);
                return { ...(await this.followUp(thread, message, body.steer === true)), ...this.queueState(id) };
            }
            if (post && action === 'queue' && requestId && verb === 'restore') {
                this.requireGeneration(this.binding(thread.bindingId), body);
                const message = this.readMessage(thread, body);
                requireHttp(!thread.archived && message.id === requestId && !this.#followUps.has(requestId), 409, 'stale_authority');
                if (!this.knownFollowUp(id, message)) {
                    store.restoreQueued(ownerId, id, {
                        ...message, state: body.unsure === true ? 'unsure' : 'held',
                    }, typeof body.before === 'string' ? body.before : undefined);
                    this.queueChanged();
                }
                return this.queueState(id);
            }
            if (action === 'queue' && requestId && (post ? verb === 'send' : method === 'DELETE' && !verb)) {
                const item = store.getQueued(ownerId, id, requestId);
                requireHttp(item && !this.#followUps.has(item.id), 404, 'not_found');
                if (!post) {
                    store.removeQueued(ownerId, item.id);
                    this.queueChanged();
                    const { text, files } = item;
                    return { message: { text, attachments: files }, ...this.queueState(id) };
                }
                const binding = this.binding(thread.bindingId);
                this.requireGeneration(binding, body);
                if (this.isBusy(id)) store.setQueued(ownerId, item.id, 'waiting');
                else this.startTurn(id, item, binding, true);
                this.queueChanged();
                return this.queueState(id);
            }
            if (post && action === 'turns' && requestId) {
                const ctx = this.context(id, requestId);
                if (verb === 'check') {
                    if (
                        ctx.turn.state === 'uncertain' &&
                        runtime?.check &&
                        ctx.binding.status === 'connected' &&
                        ctx.binding.hostGeneration === ctx.turn.hostGeneration &&
                        ctx.binding.bindingGeneration === ctx.turn.bindingGeneration
                    ) {
                        await runtime.check(ctx);
                    }
                } else if (verb === 'acknowledge') {
                    requireHttp(!thread.archived && ctx.binding.status !== 'disconnected', 409, 'agent_offline');
                    store.acknowledge(ownerId, requestId);
                } else if (verb === 'cancel') {
                    this.holdQueue(id);
                    // The reply may have ended a moment ago, with the next message already in its place.
                    const next = ctx.turn.state === 'completed' && store.runningTurn(ownerId, id);
                    const target = next ? this.context(id, next.requestId) : ctx;
                    const stopping = target.turn.requestId;
                    if (target.turn.state === 'stored') store.markCancelled(ownerId, stopping);
                    else if (target.turn.state !== 'completed') {
                        requireHttp(ctx.binding.capabilities.cancellation && runtime?.cancel, 409, 'unsupported');
                        target.requireCurrent();
                        const confirmed = await runtime.cancel(target);
                        const current = store.getTurn(ownerId, stopping).state;
                        if (current !== 'completed' && current !== 'cancelled') {
                            requireHttp(confirmed, 409, 'agent_still_running');
                            store.markCancelled(ownerId, stopping);
                        }
                    }
                } else throw new HttpError(404, 'not_found');
                return { turn: store.getTurn(ownerId, requestId) };
            }
        }
        if (resource === 'approvals' && id && post && action === 'resolve' && !requestId) {
            requireHttp(runtime?.resolve, 409, 'unsupported');
            store.expireApprovals();
            const a = store.getApproval(ownerId, id);
            requireHttp(a.status !== 'expired', 409, 'approval_expired');
            if (a.detached) return this.answerDetached(a, body);
            const ctx = this.context(a.threadId, a.requestId);
            ctx.requireCurrent();
            requireHttp(
                isIdentifier(body.optionId) &&
                    typeof body.action === 'string' &&
                    typeof body.target === 'string' &&
                    typeof body.hostGeneration === 'number' &&
                    typeof body.bindingGeneration === 'number',
            );
            requireHttp(
                body.hostGeneration === a.hostGeneration && body.bindingGeneration === a.bindingGeneration,
                409,
                'stale_authority',
            );
            const answering = !!a.form && a.options.find((o) => o.id === body.optionId)?.kind === 'answer';
            // Checked before the claim, so a mistake leaves the card open.
            const answers = answering ? checkAnswers(a.form!, body.answers) : undefined;
            requireHttp(answering ? answers : body.answers === undefined, 422, 'invalid_answer');
            const decision = store.claimLocalDecision(ownerId, {
                approvalId: id,
                optionId: body.optionId,
                action: body.action,
                target: body.target,
                hostGeneration: body.hostGeneration,
                bindingGeneration: body.bindingGeneration,
            });
            let accepted = false;
            try {
                ctx.requireCurrent();
                accepted = await runtime.resolve(ctx, decision, answers);
            } catch {
                const turn = store.getTurn(ownerId, a.requestId);
                if (['agent_accepted', 'dispatched'].includes(turn.state))
                    store.markUncertain(ownerId, a.requestId);
                throw Error('agent_error');
            }
            const approval = store.settleLocalDecision(ownerId, id, accepted);
            requireHttp(accepted && approval.status !== 'expired', 409, 'approval_expired');
            return { approval };
        }
        if (post && path === '/api/devices/invitations') {
            const { agentIds, scope, ttlMs } = body;
            requireHttp(
                Array.isArray(agentIds) &&
                    agentIds.every(isIdentifier) &&
                    (ttlMs === undefined || typeof ttlMs === 'number') &&
                    (scope === undefined || isDeviceScope(scope)),
            );
            for (const agentId of agentIds) this.binding(agentId);
            return { invitation: authority.createPairingInvitation({ agentIds, scope, ttlMs }) };
        }
        if (post && resource === 'devices' && id === 'invitations' && action && !verb) {
            if (requestId === 'claim') {
                const { deviceName, publicKeyPem, signature } = body;
                requireHttp(
                    isIdentifier(deviceName) && typeof publicKeyPem === 'string' && typeof signature === 'string',
                );
                return {
                    invitation: authority.submitPairingClaim({
                        invitationId: action,
                        deviceName,
                        publicKeyPem,
                        signature,
                    }),
                };
            }
            if (requestId === 'approve') {
                requireHttp(typeof body.confirmedCode === 'string');
                return {
                    device: authority.approvePairingOnHost({
                        invitationId: action,
                        confirmedCode: body.confirmedCode,
                    }),
                };
            }
        }
        if (method === 'DELETE' && resource === 'devices' && id && !action) {
            const device = store.listDevices().find((d) => d.deviceId === id);
            requireHttp(device);
            for (const bid of device.agentIds) this.binding(bid);
            authority.removeDevice(id);
            return { ok: true };
        }
        if (post && path === '/api/remote/stop-all') {
            return { host: authority.stopAllRemoteAccess() };
        }
        if (method === 'PATCH' && path === '/api/host/toggles') {
            requireHttp(
                Object.keys(body).every(
                    (key) =>
                        ['hostRemoteEnabled', 'instanceEnabled', 'userEnabled'].includes(key) &&
                        typeof body[key] === 'boolean',
                ),
            );
            requireHttp(this.#pairing || body.hostRemoteEnabled !== true, 503, 'remote_access_disabled');
            const host = store.setToggles(body);
            this.poll();
            await Promise.allSettled(this.#controls.values());
            authority.refreshSessions();
            return { host, toggles: host };
        }
        throw new HttpError(404, 'not_found');
    }
}
