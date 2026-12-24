// @vitest-environment node
import { expect, it } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createApp, readBody, toNodeListener } from 'h3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { mcpHandler } from '../transport';

it('negotiates over HTTP, validates tool input and disappears when disabled', async () => {
    const app = createApp();
    let enabled = true;
    app.use('/api/mcp', mcpHandler(async event => enabled ? {
        body: await readBody(event),
        register(server) {
            server.registerTool('probe', { inputSchema: z.strictObject({ value: z.literal(1) }) },
                () => ({ content: [{ type: 'text', text: 'ok' }] }));
        },
    } : null));
    const http = createServer(toNodeListener(app)).listen(0, '127.0.0.1');
    await once(http, 'listening');
    const address = http.address();
    if (!address || typeof address === 'string') throw Error();
    const url = new URL('http://127.0.0.1:' + address.port + '/api/mcp');
    const client = new Client({ name: 'test', version: '1' });
    const transport = new StreamableHTTPClientTransport(url);
    try {
        await client.connect(transport);
        expect(transport.protocolVersion).toBeTruthy();
        expect((await client.listTools()).tools.map(t => t.name)).toEqual(['probe']);
        expect((await client.callTool({ name: 'probe', arguments: { value: 1 } })).content)
            .toEqual([{ type: 'text', text: 'ok' }]);
        expect((await client.callTool({ name: 'probe', arguments: { value: 2 } })).isError).toBe(true);
        enabled = false;
        expect((await fetch(url)).status).toBe(404);
    } finally {
        await client.close();
        http.close();
        http.closeAllConnections();
    }
});
