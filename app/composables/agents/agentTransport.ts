import { browserKeyAlgorithm, browserLink, encodeBrowserProof } from '~/utils/agents-browser-link';
import { connectorApi, CSRF_HEADER, SESSION_HEADER } from '~~/shared/agents/connector-api';
import { findDesktopBridge, type ApiEvent } from '../../../packages/agent-link/src/contract';
import { createDesktopTransport } from './desktopTransport';
import { hasLinkedSupport, useLinkedConnection } from './linkedTransport';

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
    /** An install or a link moved on. Only on the computer running the agents. */
    changed?(what: Extract<ApiEvent, { type: 'changed' }>['what']): void;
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

/**
 * How this page reaches agents.
 *   desktop  the Mac app's own window, through its bridge
 *   local    the development page on the computer running them
 *   linked   another browser, linked to that computer
 *   none     nothing private can be loaded or sent
 */
export type AgentClientKind = 'local' | 'desktop' | 'linked' | 'none';

export function agentClientKind(): AgentClientKind {
    if (typeof window === 'undefined') return 'none';
    // The app's window has its own address. On a website a script could have put that object there.
    if ((import.meta.dev || !/^https?:$/.test(window.location.protocol)) && findDesktopBridge(window)) return 'desktop';
    if (import.meta.dev && window.location.origin === 'http://127.0.0.1:3000') return 'local';
    return hasLinkedSupport() ? 'linked' : 'none';
}

/** This page is on the computer running the agents, so it may manage them. */
export function isHostClient(): boolean {
    const kind = agentClientKind();
    return kind === 'local' || kind === 'desktop';
}

/** Null where agents can't be reached. */
export function createAgentTransport(identity: () => string): AgentTransport | null {
    switch (agentClientKind()) {
        case 'desktop': return createDesktopTransport(findDesktopBridge(window)!);
        case 'local': return createLoopbackTransport(identity);
        case 'linked': return useLinkedConnection()?.transport ?? null;
        default: return null;
    }
}

/** An answer that arrived whole over the bridge or a link. */
export function readAnswer<T>({ status, body }: { status: number; body: unknown }): T {
    if (status >= 200 && status < 300) return body as T;
    const { code, message } = (body ?? {}) as { code?: string; message?: string };
    throw new AgentRequestError(status, code, message);
}

export function deliverApiEvent(item: ApiEvent, handlers: AgentEventHandlers) {
    switch (item.type) {
        case 'ready': return handlers.restored();
        case 'event': return handlers.event(item.event);
        case 'reset': return handlers.refresh();
        case 'deleted': return handlers.deleted(item.threadId);
        case 'changed': return handlers.changed?.(item.what);
    }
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
        if (epoch !== generation || identity() !== scope || agentClientKind() !== 'local')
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
            if (!match || agentClientKind() !== 'local') throw new AgentRequestError(401);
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
                source.addEventListener('changed', (message) => {
                    if (closed) return;
                    try { handlers.changed?.(JSON.parse(message.data).what); }
                    catch { handlers.refresh(); }
                });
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
