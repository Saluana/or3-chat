import { browserKeyAlgorithm, browserLink, encodeBrowserProof } from '~/utils/agents-browser-link';
import { connectorApi, CSRF_HEADER, SESSION_HEADER } from '~~/shared/agents/connector-api';

export class AgentRequestError extends Error {
    constructor(
        /** Null when no answer arrived, so the outcome is unknown. */
        readonly status: number | null,
        readonly code?: string,
        message = 'The connector didn’t answer.'
    ) {
        super(message);
        this.name = 'AgentRequestError';
    }
}

export interface AgentEventHandlers {
    event(value: unknown): void;
    /** An unreadable or skipped event: reload state. */
    refresh(): void;
    /** A conversation was deleted, here or in another tab. */
    deleted(threadId: string): void;
    lost(error?: unknown): void;
    restored(): void;
}

export type AgentRequestMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface AgentTransport {
    clear?(forgetLink: boolean): void;
    exchange(launchNonce: string): Promise<void>;
    request<T>(method: AgentRequestMethod, path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
    subscribe(handlers: AgentEventHandlers, lastEventId?: number): () => void;
}

export function isTrustedAgentClient(): boolean {
    return import.meta.dev === true && typeof window !== 'undefined' && window.location.origin === 'http://127.0.0.1:3000';
}

interface Credentials { sessionSecret: string; csrfToken: string; expiresAt: number }

export function createLoopbackTransport(identity: () => string): AgentTransport {
    let origin = '';
    let credentials: Credentials | null = null;
    let scope = identity();
    let generation = 0;
    let resuming: Promise<void> | undefined;

    function clear(forgetLink: boolean) {
        generation++;
        credentials = null;
        origin = '';
        resuming = undefined;
        if (forgetLink) void browserLink(scope, null).catch(() => {});
        scope = identity();
    }

    function checkScope(epoch: number) {
        if (epoch !== generation || identity() !== scope || !isTrustedAgentClient())
            throw new AgentRequestError(401, 'session_required');
    }

    async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
        const epoch = generation;
        checkScope(epoch);
        const auth = credentials;
        let response: Response;
        try {
            response = await fetch(origin + path, {
                method,
                credentials: 'include',
                redirect: 'error',
                cache: 'no-store',
                signal: path.startsWith('/api/local/session/') || path === connectorApi.state() ||
                    path === connectorApi.eventTicket() ? AbortSignal.timeout(15_000) : signal,
                headers: {
                    Accept: 'application/json',
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                    ...(auth ? { [SESSION_HEADER]: auth.sessionSecret, [CSRF_HEADER]: auth.csrfToken } : {}),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
        } catch {
            throw new AgentRequestError(null);
        }
        const value = (await response.json().catch(() => null)) as (T & { code?: string; message?: string }) | null;
        checkScope(epoch);
        if (!response.ok) {
            if (value?.code === 'session_required' && credentials === auth) credentials = null;
            throw new AgentRequestError(response.status, value?.code, value?.message);
        }
        return value as T;
    }

    async function resume() {
        const epoch = generation;
        const link = await browserLink(scope).catch(() => undefined);
        checkScope(epoch);
        if (!link || !/^\d{1,5}$/.test(link.port) || link.keys.privateKey.extractable)
            throw new AgentRequestError(401, 'session_required');
        origin = 'http://127.0.0.1:' + link.port;
        const publicKey = encodeBrowserProof(await crypto.subtle.exportKey('spki', link.keys.publicKey));
        const { challenge } = await call<{ challenge: string }>('POST', connectorApi.challenge(), { publicKey });
        if (!/^[\w-]{43}$/.test(challenge)) throw new AgentRequestError(401, 'session_required');
        const proof = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' },
            link.keys.privateKey, new TextEncoder().encode(challenge));
        checkScope(epoch);
        const result = await call<Credentials>('POST', connectorApi.resumeSession(), {
            publicKey, challenge, signature: encodeBrowserProof(proof),
        });
        checkScope(epoch);
        credentials = result;
    }

    async function ensureSession(epoch: number) {
        if (credentials && credentials.expiresAt > Date.now()) return;
        credentials = null;
        resuming ??= resume().finally(() => { if (epoch === generation) resuming = undefined; });
        await resuming;
    }

    async function request<T>(method: AgentRequestMethod, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
        const epoch = generation;
        await ensureSession(epoch);
        checkScope(epoch);
        try {
            return await call<T>(method, path, body, signal);
        } catch (error) {
            // A restarted connector has no in-memory tab session. Retry only
            // safe reads and event subscriptions, never a send or approval.
            if (epoch !== generation || !(error instanceof AgentRequestError) || error.code !== 'session_required' ||
                (method !== 'GET' && path !== connectorApi.eventTicket())) throw error;
            await ensureSession(epoch);
            checkScope(epoch);
            return call<T>(method, path, body, signal);
        }
    }

    return {
        clear,
        async exchange(launchNonce) {
            const match = /^(\d{1,5})\.([\w-]{43})$/.exec(launchNonce);
            if (!match || !isTrustedAgentClient()) throw new AgentRequestError(401);
            const port = match[1]!;
            const epoch = ++generation;
            credentials = null;
            resuming = undefined;
            scope = identity();
            const saved = await browserLink(scope).catch(() => undefined);
            const keys = saved?.keys ?? await crypto.subtle.generateKey(browserKeyAlgorithm, false, ['sign', 'verify']);
            const publicKey = encodeBrowserProof(await crypto.subtle.exportKey('spki', keys.publicKey));
            checkScope(epoch);
            origin = 'http://127.0.0.1:' + port;
            const result = await call<Credentials>('POST', connectorApi.exchange(), { nonce: match[2], publicKey });
            checkScope(epoch);
            credentials = result;
            await browserLink(scope, { port, keys }).catch(() => { /* This tab can still use its live session. */ });
        },
        request,
        subscribe(handlers, lastEventId) {
            let source: EventSource | undefined;
            let closed = false;

            async function open() {
                const { ticket } = await request<{ ticket: string }>('POST', connectorApi.eventTicket(), { lastEventId });
                if (closed) return;
                source = new EventSource(origin + connectorApi.events(ticket), { withCredentials: true });
                source.onopen = () => { if (!closed) handlers.restored(); };
                source.onmessage = (message) => {
                    if (closed) return;
                    try { handlers.event(JSON.parse(message.data)); }
                    catch { handlers.refresh(); }
                };
                source.addEventListener('reset', () => { if (!closed) handlers.refresh(); });
                source.addEventListener('thread-deleted', (message) => {
                    if (closed) return;
                    try { handlers.deleted(String(JSON.parse(message.data).threadId)); }
                    catch { handlers.refresh(); }
                });
                source.onerror = () => {
                    source?.close();
                    if (!closed) handlers.lost();
                };
            }

            void open().catch(error => { if (!closed) handlers.lost(error); });
            return () => {
                closed = true;
                source?.close();
            };
        },
    };
}
