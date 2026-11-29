const protocolVersion = '2025-06-18';
const maxResponseBytes = 512 * 1024;
export const CONNECTOR_TIMEOUT_MS = 8_000;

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

async function readReply(response: Response, id: number, initializing: boolean, answer: (body: object) => Promise<void>) {
    if (response.status === 204 || response.status === 205 || !response.body)
        throw new ConnectorRequestError('temporary-failure');
    const contentType = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'text/event-stream' && contentType !== 'application/json') {
        // Only a non-empty foreign reply is evidence of incompatibility.
        const reader = response.body.getReader();
        const first = initializing && contentType ? await reader.read().catch(() => undefined) : undefined;
        void reader.cancel().catch(() => {});
        throw new ConnectorRequestError(first && !first.done && first.value.byteLength ? 'incompatible' : 'temporary-failure');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let bytes = 0;
    let data: string[] = [];
    let previousChunkEndedInCr = false;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > maxResponseBytes) throw new ConnectorRequestError('temporary-failure');
            const chunk = decoder.decode(value, { stream: true });
            buffer += previousChunkEndedInCr && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
            if (contentType !== 'text/event-stream') continue;
            if (chunk) previousChunkEndedInCr = chunk.endsWith('\r');
            const lines = buffer.split(/\r\n|\r|\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
                if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
                if (line === '' && data.length) {
                    const event = data.join('\n');
                    data = [];
                    if (!event) continue; // Stream priming event.
                    const reply = await parseReply(event, id, initializing, answer);
                    if (reply) return reply;
                }
            }
        }
        if (contentType === 'text/event-stream') throw new ConnectorRequestError('temporary-failure');
        const reply = await parseReply(buffer + decoder.decode(), id, initializing, answer);
        if (!reply) throw new ConnectorRequestError('temporary-failure');
        return reply;
    } finally {
        void reader.cancel().catch(() => {});
    }
}

export interface McpSession {
    list(): Promise<unknown[]>;
    call(name: string, args: Record<string, unknown>, beforeDispatch?: () => void | Promise<void>): Promise<Record<string, unknown>>;
}

/** One bounded Streamable HTTP session per discovery or invocation. */
export async function withMcpSession<T>(
    url: string,
    key: string | undefined,
    operation: (session: McpSession) => Promise<T>,
    parentSignal?: AbortSignal,
    assertAuthorized?: () => Promise<void>,
    transport: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<T> {
    const deadline = AbortSignal.timeout(CONNECTOR_TIMEOUT_MS);
    const signal = parentSignal ? AbortSignal.any([parentSignal, deadline]) : deadline;
    let protocol: string | undefined;
    let sessionId: string | undefined;
    let sequence = 0;

    const send = (method: 'POST' | 'DELETE', body?: object, requestSignal = signal) => transport(url, {
        method,
        body: body ? JSON.stringify({ jsonrpc: '2.0', ...body }) : undefined,
        headers: {
            Accept: 'application/json, text/event-stream',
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
    });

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
            if (initializing && (response.status === 404 || response.status === 405))
                throw new ConnectorRequestError('incompatible');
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
        if (initializing) sessionId = response.headers.get('Mcp-Session-Id') ?? undefined;
        return readReply(response, id, initializing, acknowledge);
    };

    const initialize = async () => {
        const result = await request('initialize', {
            protocolVersion,
            capabilities: {},
            clientInfo: { name: 'OR3 Chat', version: '1' },
        });
        const version = result.protocolVersion;
        if (typeof version !== 'string' || !version.trim()) throw new ConnectorRequestError('temporary-failure');
        if (version !== protocolVersion) throw new ConnectorRequestError('incompatible');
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
        protocol = version;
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
        await retryDiscovery(initialize, true);

        return await operation({
            list: () => retryDiscovery(async () => {
                const actions: unknown[] = [];
                const cursors = new Set<string>();
                let cursor: string | undefined;
                do {
                    const page = await request('tools/list', cursor ? { cursor } : undefined);
                    if (!Array.isArray(page.tools)) throw new ConnectorRequestError('temporary-failure');
                    actions.push(...page.tools);
                    if (page.nextCursor === undefined) return actions;
                    if (typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor) || cursors.size >= 15)
                        throw new ConnectorRequestError('temporary-failure');
                    cursor = page.nextCursor;
                    cursors.add(cursor);
                } while (true);
            }),
            call: (name, args, beforeDispatch) => request('tools/call', { name, arguments: args }, beforeDispatch),
        });
    } catch (error) {
        if (error instanceof ConnectorRequestError) throw error;
        throw new ConnectorRequestError('temporary-failure');
    } finally {
        if (sessionId && protocol && !signal.aborted) {
            const cleanupDeadline = AbortSignal.timeout(1_000);
            void send('DELETE', undefined, AbortSignal.any([signal, cleanupDeadline]))
                .then(response => response.body?.cancel()).catch(() => {});
        }
    }
}
