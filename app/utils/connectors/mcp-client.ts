import { policyNumber } from '../../../shared/config/operator-policy';
import { containsConnectorKey } from './credential-echo';

const legacyProtocolVersion = '2024-11-05';
const protocolVersion = '2025-06-18';
const maxResponseBytes = 512 * 1024;
// Tool replies may carry inline images. Discovery and setup replies keep the smaller bound.
const maxCallResponseBytes = 24 * 1024 * 1024;
const discoveryTimeoutMs = policyNumber('integrations.connectors.discoveryTimeoutMs', 8000);
export const CONNECTOR_ACTION_TIMEOUT_MS = policyNumber('integrations.connectors.actionTimeoutMs', 60000);

export class ConnectorRequestError extends Error {
    constructor(readonly status: 'needs-key' | 'temporary-failure' | 'incompatible', message?: string) {
        super(message ?? {
            'needs-key': 'Enter your key again to reconnect.',
            'temporary-failure': 'Could not reach this connector right now. Try again.',
            incompatible: 'This address does not offer anything compatible with this app.',
        }[status]);
    }
}

export function asConnectorRecord(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

class LegacyMcpCandidate extends Error {}

class ExpiredMcpSession extends ConnectorRequestError {
    constructor() { super('temporary-failure'); }
}

async function parseReply(
    text: string,
    id: number,
    initializing: boolean,
    answer: (body: object) => Promise<void>,
) {
    let message: Record<string, unknown> | undefined;
    try {
        message = asConnectorRecord(JSON.parse(text));
    } catch {
        throw new ConnectorRequestError('temporary-failure');
    }
    if (message?.jsonrpc !== '2.0') throw new ConnectorRequestError('temporary-failure');
    if (typeof message.method === 'string') {
        if (typeof message.id === 'string' || typeof message.id === 'number') {
            await answer(message.method === 'ping'
                ? { id: message.id, result: {} }
                : { id: message.id, error: { code: -32601, message: 'Method not found' } });
        }
        return;
    }
    if (message.id !== id) return;
    if ('error' in message) {
        const code = asConnectorRecord(message.error)?.code;
        throw new ConnectorRequestError(initializing && code === -32601 ? 'incompatible' : 'temporary-failure');
    }
    const result = asConnectorRecord(message.result);
    if (!result) throw new ConnectorRequestError('temporary-failure');
    return result;
}

const responseType = (response: Response) => response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();

async function* readEvents(body: ReadableStream<Uint8Array>, maxBytes: number) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let bytes = 0;
    let event = '';
    let data: string[] = [];
    let previousChunkEndedInCr = false;
    try {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
            const { value } = next;
            bytes += value.byteLength;
            if (bytes > maxBytes) throw new ConnectorRequestError('temporary-failure');
            const chunk = decoder.decode(value, { stream: true });
            buffer += previousChunkEndedInCr && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
            if (chunk) previousChunkEndedInCr = chunk.endsWith('\r');
            // A long data line (an inline image) arrives over many chunks; rescan only when a line can end.
            if (!/[\r\n]/.test(chunk)) continue;
            const lines = buffer.split(/\r\n|\r|\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
                if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
                if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
                if (line === '') {
                    if (data.length) yield { event, data: data.join('\n') };
                    event = '';
                    data = [];
                }
            }
        }
    } finally {
        void reader.cancel().catch(() => {});
    }
}

async function readEventReply(events: ReturnType<typeof readEvents>, id: number, initializing: boolean,
    answer: (body: object) => Promise<void>) {
    // The legacy transport reuses this stream for subsequent replies.
    for (let next = await events.next(); !next.done; next = await events.next()) {
        const { event, data } = next.value;
        if (!data || (event && event !== 'message')) continue;
        const reply = await parseReply(data, id, initializing, answer);
        if (reply) return reply;
    }
    throw new ConnectorRequestError('temporary-failure');
}

async function readReply(response: Response, id: number, initializing: boolean, answer: (body: object) => Promise<void>,
    maxBytes: number) {
    if (response.status === 204 || response.status === 205 || !response.body)
        throw new ConnectorRequestError('temporary-failure');
    const contentType = responseType(response);
    if (contentType === 'text/event-stream') {
        const events = readEvents(response.body, maxBytes);
        try { return await readEventReply(events, id, initializing, answer); }
        finally { void events.return(undefined).catch(() => {}); }
    }
    const reader = response.body.getReader();
    if (contentType !== 'application/json') {
        // Only a non-empty foreign reply is evidence of incompatibility.
        const first = initializing && contentType ? await reader.read().catch(() => undefined) : undefined;
        void reader.cancel().catch(() => {});
        throw new ConnectorRequestError(first && !first.done && first.value.byteLength ? 'incompatible' : 'temporary-failure');
    }
    const decoder = new TextDecoder();
    let buffer = '';
    let bytes = 0;
    try {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
            const { value } = next;
            bytes += value.byteLength;
            if (bytes > maxBytes) throw new ConnectorRequestError('temporary-failure');
            buffer += decoder.decode(value, { stream: true });
        }
        const reply = await parseReply(buffer + decoder.decode(), id, initializing, answer);
        if (!reply) throw new ConnectorRequestError('temporary-failure');
        return reply;
    } finally {
        void reader.cancel().catch(() => {});
    }
}

export interface McpSession {
    list(): Promise<unknown[]>;
    instructions(otherKeys?: readonly string[]): string | undefined;
    call(name: string, args: Record<string, unknown>, beforeDispatch?: () => void | Promise<void>): Promise<Record<string, unknown>>;
}

/** One bounded MCP session per discovery or invocation. */
export async function withMcpSession<T>(
    url: string,
    key: string | undefined,
    operation: (session: McpSession) => Promise<T>,
    parentSignal?: AbortSignal,
    assertAuthorized?: () => Promise<void>,
    transport: (url: string, init: RequestInit, legacyMessages?: boolean) => Promise<Response> = fetch,
): Promise<T> {
    const deadline = new AbortController();
    let timer = setTimeout(() => deadline.abort(), discoveryTimeoutMs);
    const signal = parentSignal ? AbortSignal.any([parentSignal, deadline.signal]) : deadline.signal;
    let protocol: string | undefined;
    let sessionId: string | undefined;
    let instructions: unknown;
    let sequence = 0;
    let actionStarted = false;
    let legacyEvents: ReturnType<typeof readEvents> | undefined;
    let legacyUrl: string | undefined;

    const send = (method: 'GET' | 'POST' | 'DELETE', body?: object, requestSignal = signal) => transport(legacyUrl ?? url, {
        method,
        body: body ? JSON.stringify({ jsonrpc: '2.0', ...body }) : undefined,
        headers: {
            Accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
            ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}),
            ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
        signal: requestSignal,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
    }, legacyUrl !== undefined);

    const post = async (body: object, initializing = false, beforeDispatch?: () => void | Promise<void>) => {
        if (assertAuthorized) await assertAuthorized();
        signal.throwIfAborted();
        // A write records its dispatch after the final authorization check and before fetch.
        if (beforeDispatch) {
            await beforeDispatch();
            signal.throwIfAborted();
        }
        const response = await send('POST', body);
        if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            if (response.status === 401 || response.status === 403) throw new ConnectorRequestError('needs-key');
            if (sessionId && response.status === 404) throw new ExpiredMcpSession();
            if (initializing && !legacyUrl && (response.status === 404 || response.status === 405))
                throw new LegacyMcpCandidate();
            throw new ConnectorRequestError('temporary-failure');
        }
        return response;
    };

    const acknowledge = async (body: object) => {
        const response = await post(body);
        void response.body?.cancel().catch(() => {});
        if (response.status !== 202) throw new ConnectorRequestError('temporary-failure');
    };

    const request = async (method: string, params?: object, beforeDispatch?: () => void | Promise<void>) => {
        const id = ++sequence;
        const initializing = method === 'initialize';
        const response = await post({ id, method, params }, initializing, beforeDispatch);
        if (legacyEvents) {
            void response.body?.cancel().catch(() => {});
            if (response.status !== 202) throw new ConnectorRequestError('temporary-failure');
            return readEventReply(legacyEvents, id, initializing, acknowledge);
        }
        if (initializing) sessionId = response.headers.get('Mcp-Session-Id') ?? undefined;
        return readReply(response, id, initializing, acknowledge,
            method === 'tools/call' ? maxCallResponseBytes : maxResponseBytes);
    };

    const openLegacyStream = async () => {
        if (assertAuthorized) await assertAuthorized();
        signal.throwIfAborted();
        const response = await send('GET');
        if (!response.ok || responseType(response) !== 'text/event-stream' || !response.body) {
            void response.body?.cancel().catch(() => {});
            if (response.status === 401 || response.status === 403) throw new ConnectorRequestError('needs-key');
            if (!response.ok && response.status !== 404 && response.status !== 405)
                throw new ConnectorRequestError('temporary-failure');
            throw new ConnectorRequestError('incompatible');
        }
        // One legacy stream carries every reply in the session, including tool replies.
        legacyEvents = readEvents(response.body, maxCallResponseBytes);
        let first = await legacyEvents.next();
        while (!first.done && !first.value.data) first = await legacyEvents.next();
        if (first.done || first.value.event !== 'endpoint' || first.value.data.length > 2048)
            throw new ConnectorRequestError('incompatible');
        const address = first.value.data;
        let destination: URL;
        try { destination = new URL(address, url); }
        catch { throw new ConnectorRequestError('incompatible'); }
        if (destination.origin !== new URL(url).origin || destination.protocol !== new URL(url).protocol ||
            destination.username || destination.password || destination.hash || destination.href.length > 2048 ||
            containsConnectorKey(address, key) || containsConnectorKey(destination.href, key))
            throw new ConnectorRequestError('incompatible');
        legacyUrl = destination.href;
    };

    const initialize = async () => {
        const expectedVersion = legacyUrl ? legacyProtocolVersion : protocolVersion;
        const result = await request('initialize', {
            protocolVersion: expectedVersion,
            capabilities: {},
            clientInfo: { name: 'OR3 Chat', version: '1' },
        });
        const version = result.protocolVersion;
        if (typeof version !== 'string' || !version.trim()) throw new ConnectorRequestError('temporary-failure');
        if (version !== expectedVersion) throw new ConnectorRequestError('incompatible');
        const capabilities = asConnectorRecord(result.capabilities);
        if (!capabilities) throw new ConnectorRequestError('temporary-failure');
        for (const name of ['experimental', 'logging', 'completions', 'prompts', 'resources', 'tools']) {
            if (!Object.hasOwn(capabilities, name)) continue;
            const capability = asConnectorRecord(capabilities[name]);
            if (!capability
                || (name === 'experimental' && !Object.values(capability).every(asConnectorRecord))
                || (['prompts', 'resources', 'tools'].includes(name)
                    && Object.hasOwn(capability, 'listChanged') && typeof capability.listChanged !== 'boolean')
                || (name === 'resources' && Object.hasOwn(capability, 'subscribe') && typeof capability.subscribe !== 'boolean'))
                throw new ConnectorRequestError('temporary-failure');
        }
        if (!Object.hasOwn(capabilities, 'tools')) throw new ConnectorRequestError('incompatible');
        if (!legacyUrl) protocol = version;
        instructions = result.instructions;
        await acknowledge({ method: 'notifications/initialized' });
    };

    let restarted = false;
    const retryDiscovery = async <R>(discover: () => Promise<R>, initializing = false): Promise<R> => {
        try {
            return await discover();
        } catch (error) {
            if (!(error instanceof ExpiredMcpSession) || restarted) throw error;
            restarted = true;
            sessionId = undefined;
            protocol = undefined;
            if (!initializing) await initialize();
            return discover();
        }
    };

    try {
        try { await retryDiscovery(initialize, true); }
        catch (error) {
            if (!(error instanceof LegacyMcpCandidate)) throw error;
            await openLegacyStream();
            await initialize();
        }

        return await operation({
            instructions: (otherKeys = []) => {
                if (typeof instructions !== 'string' || containsConnectorKey(instructions, key) ||
                    otherKeys.some(secret => containsConnectorKey(instructions, secret))) return;
                return instructions.trim().slice(0, 1200) || undefined;
            },
            list: () => retryDiscovery(async () => {
                const actions: unknown[] = [];
                const cursors = new Set<string>();
                let cursor: string | undefined;
                for (;;) {
                    const page = await request('tools/list', cursor ? { cursor } : undefined);
                    if (!Array.isArray(page.tools)) throw new ConnectorRequestError('temporary-failure');
                    actions.push(...page.tools);
                    if (page.nextCursor === undefined) return actions;
                    if (typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor) || cursors.size >= 15)
                        throw new ConnectorRequestError('temporary-failure');
                    cursor = page.nextCursor;
                    cursors.add(cursor);
                }
            }),
            call: (name, args, beforeDispatch) => {
                signal.throwIfAborted();
                if (!actionStarted) {
                    actionStarted = true;
                    clearTimeout(timer);
                    timer = setTimeout(() => deadline.abort(), CONNECTOR_ACTION_TIMEOUT_MS);
                }
                return request('tools/call', { name, arguments: args }, beforeDispatch);
            },
        });
    } catch (error) {
        if (error instanceof ConnectorRequestError) throw error;
        throw new ConnectorRequestError('temporary-failure');
    } finally {
        clearTimeout(timer);
        if (legacyEvents) void legacyEvents.return(undefined).catch(() => {});
        if (sessionId && protocol && !signal.aborted) {
            const cleanupDeadline = AbortSignal.timeout(1_000);
            void send('DELETE', undefined, AbortSignal.any([signal, cleanupDeadline]))
                .then(response => response.body?.cancel()).catch(() => {});
        }
    }
}
