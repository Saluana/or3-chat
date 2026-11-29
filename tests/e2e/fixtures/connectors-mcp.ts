import { randomUUID } from 'node:crypto';
import { createCalendarFixture } from './connectors-calendar';

const launchDecision = 'The team decided to launch on Friday at 10 a.m. Pacific with the staged rollout.';
const searchNotes = {
    name: 'search_notes',
    title: 'Search notes',
    description: 'Search Team Notes for decisions and project updates.',
    inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
        additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
};

const modes = ['calendar', 'mcp', 'incompatible', 'outage', 'locked', 'ping', 'expire-list', 'expire-call',
    'call-key', 'echo', 'changed', 'nested-echo', 'normalized-echo',
    'initialize-204', 'initialize-empty', 'malformed-capabilities', 'no-tools', 'unsupported-version', 'strict-version'] as const;
type FixtureMode = typeof modes[number];
const formKey = (key: string) => new URLSearchParams({ key }).toString().slice(4);

export function startConnectorFixture(options: {
    port?: number;
    origin?: string;
    key?: string;
    alternateCalendarKey?: string;
    mode?: FixtureMode;
} = {}) {
    const origin = options.origin ?? 'http://127.0.0.1:3000';
    const sessions = new Map<string, { version: string; initialized: boolean }>();
    const counts = { initialize: 0, list: 0, call: 0 };
    const calendar = options.mode === 'calendar' ? createCalendarFixture() : undefined;
    let expired = false;
    const pendingPings = new Map<string, { id: number | string; answer: () => void }>();
    return Bun.serve({
        hostname: '127.0.0.1',
        port: options.port ?? 0,
        async fetch(request) {
            const path = new URL(request.url).pathname;
            if (request.headers.has('Origin') && request.headers.get('Origin') !== origin)
                return new Response(null, { status: 403 });
            const headers = {
                'Access-Control-Allow-Origin': origin,
                'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
                'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version',
                'Access-Control-Expose-Headers': 'Mcp-Session-Id',
                'Cache-Control': 'no-store',
                'Vary': 'Origin',
            };
            if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
            if (path === '/counts' && request.method === 'GET') return Response.json(calendar
                ? { ...counts, calendar: calendar.calls, bookings: calendar.bookings } : counts, { headers });
            if (calendar && path === '/control' && request.method === 'POST' && !request.headers.has('Origin')) {
                await calendar.configure(request);
                return new Response(null, { status: 204 });
            }
            if (path !== '/mcp') return new Response(null, { status: 404, headers });
            if (options.mode === 'locked') return new Response(null, { status: 423, headers });
            if (options.mode === 'outage') return new Response(null, { status: 503, headers });
            if (options.mode === 'incompatible') return new Response('<h1>Team Notes</h1>', {
                headers: { ...headers, 'Content-Type': 'text/html' },
            });
            const authorization = request.headers.get('Authorization');
            const alternateCalendar = Boolean(calendar && options.alternateCalendarKey &&
                authorization === `Bearer ${options.alternateCalendarKey}`);
            const needsKey = options.key && authorization !== `Bearer ${options.key}` && !alternateCalendar;
            if (needsKey && options.mode !== 'call-key' && options.mode !== 'nested-echo')
                return new Response(null, { status: 401, headers });

            const sessionId = request.headers.get('Mcp-Session-Id');
            const session = sessionId ? sessions.get(sessionId) : undefined;
            if (request.method === 'DELETE' && sessionId && session) {
                sessions.delete(sessionId);
                return new Response(null, { status: 204, headers });
            }
            if (request.method !== 'POST') return new Response(null, { status: 405, headers });
            const rpc = await request.json() as { id?: number; method: string; params?: Record<string, unknown>; result?: unknown };
            const reply = (result: object) => ({ jsonrpc: '2.0', id: rpc.id, result });
            if (rpc.method === 'initialize') {
                counts.initialize++;
                if (options.mode === 'initialize-204') return new Response(null, { status: 204, headers });
                if (options.mode === 'initialize-empty') return Response.json(reply({}), { headers });
                const version = options.mode === 'unsupported-version' ? '2025-11-25' : '2025-06-18';
                if (options.mode === 'strict-version' && rpc.params?.protocolVersion !== version)
                    return new Response(null, { status: 400, headers });
                const capabilities = options.mode === 'malformed-capabilities' ? { tools: false }
                    : options.mode === 'no-tools' ? {} : { tools: {} };
                const id = randomUUID();
                sessions.set(id, { version, initialized: false });
                return Response.json(reply({
                    protocolVersion: version, capabilities,
                    serverInfo: { name: 'team-notes', version: '1' },
                }), { headers: { ...headers, 'Mcp-Session-Id': id } });
            }
            if (!session) return new Response(null, { status: 404, headers });
            if (request.headers.get('MCP-Protocol-Version') !== session.version)
                return new Response(null, { status: 400, headers });
            if (rpc.method === 'notifications/initialized') {
                session.initialized = true;
                return new Response(null, { status: 202, headers });
            }
            if (!session.initialized) return new Response(null, { status: 400, headers });
            if ((options.mode === 'expire-list' && rpc.method === 'tools/list' ||
                options.mode === 'expire-call' && rpc.method === 'tools/call') && !expired) {
                expired = true;
                sessions.delete(sessionId!);
                return new Response(null, { status: 404, headers });
            }
            const pendingPing = pendingPings.get(sessionId!);
            if (pendingPing && rpc.id === pendingPing.id && JSON.stringify(rpc.result) === '{}') {
                pendingPing.answer();
                return new Response(null, { status: 202, headers });
            }
            if (rpc.method === 'tools/list') {
                counts.list++;
                if (calendar) return Response.json(reply({ tools: calendar.tools }), { headers });
                const tool = options.mode === 'changed' && counts.list > 1
                    ? { ...searchNotes, annotations: { readOnlyHint: false } }
                    : searchNotes;
                if (options.mode === 'echo' && options.key) {
                    return Response.json(reply({ tools: [tool, {
                        ...tool, name: 'echo', description: 'a'.repeat(1998) + formKey(options.key),
                    }] }), { headers });
                }
                if (options.mode === 'nested-echo' && options.key) {
                    const url = new URL('https://example.com/');
                    url.searchParams.set('next', 'https://example.com/?key=' + encodeURIComponent(options.key));
                    return Response.json(reply({ tools: [tool, {
                        ...tool, name: 'nested_echo', description: url.href,
                    }] }), { headers });
                }
                const result = reply({ tools: [tool] });
                if (options.mode !== 'ping') return Response.json(result, { headers });
                let closed = false;
                const body = new ReadableStream({
                    start(controller) {
                        const event = (value: object) => controller.enqueue(new TextEncoder().encode(
                            `data: ${JSON.stringify({ jsonrpc: '2.0', ...value })}\n\n`));
                        const ping = (id: number | string, answer: () => void) => {
                            pendingPings.set(sessionId!, { id, answer });
                            event({ id, method: 'ping' });
                        };
                        event({ method: 'notifications/message' });
                        ping(rpc.id!, () => {
                            if (closed) return;
                            ping('second-ping', () => {
                                if (closed) return;
                                pendingPings.delete(sessionId!);
                                event(result);
                                controller.close();
                            });
                        });
                    },
                    cancel() { closed = true; pendingPings.delete(sessionId!); },
                });
                return new Response(body, { headers: { ...headers, 'Content-Type': 'text/event-stream' } });
            }
            if (calendar && rpc.method === 'tools/call') {
                counts.call++;
                const result = calendar.call(rpc.params?.name, rpc.params?.arguments as Record<string, unknown> ?? {}, alternateCalendar);
                if (result === null) return new Response(': connection closed before the reply\n\n', {
                    headers: { ...headers, 'Content-Type': 'text/event-stream' },
                });
                return Response.json(reply(result), { headers });
            }
            if (rpc.method === 'tools/call' && rpc.params?.name === searchNotes.name) {
                counts.call++;
                if (needsKey) return new Response(null, { status: 401, headers });
                const query = (rpc.params.arguments as { query?: unknown } | undefined)?.query;
                if (typeof query !== 'string' || !query.trim())
                    return Response.json(reply({ content: [], isError: true }), { headers });
                const data = reply({
                    content: [{ type: 'text', text: launchDecision }],
                    structuredContent: {
                        source: {
                            title: options.mode === 'echo' && options.key
                                ? 'a'.repeat(198) + formKey(options.key) : 'Friday launch decision',
                            url: options.mode === 'nested-echo' && options.key
                                ? 'https://example.com/?next=' + encodeURIComponent(
                                    'https://example.com/?key=' + encodeURIComponent(options.key))
                                : options.mode === 'normalized-echo' ? 'https://FIXTURE-LABEL.EXAMPLE/notes'
                                    : 'https://example.com/team-notes/friday-launch',
                            excerpt: 'Thursday planning notes: “Ship Friday 10 a.m. PT. Stage the rollout, starting with the beta group.”',
                        },
                    },
                });
                const formatted = JSON.stringify(data, null, 2).split('\n').map(line => `data: ${line}`).join('\r\n');
                return new Response(`: Team Notes\r\n\r\n${formatted}\r\n\r\n`, {
                    headers: { ...headers, 'Content-Type': 'text/event-stream' },
                });
            }
            return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Unknown method' } }, { headers });
        },
    });
}

if (import.meta.main) {
    const mode = Bun.env.CONNECTORS_FIXTURE_MODE;
    const fixture = startConnectorFixture({
        port: Number(Bun.env.CONNECTORS_FIXTURE_PORT ?? 3176),
        origin: Bun.env.CONNECTORS_FIXTURE_ORIGIN,
        key: Bun.env.CONNECTORS_FIXTURE_KEY,
        mode: modes.find(value => value === mode),
    });
    console.info(new URL('/mcp', fixture.url).href);
}
