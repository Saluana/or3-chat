import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createError, defineEventHandler, type H3Event } from 'h3';

// One stateless server per request. Never share a tool closure between identities.
export function mcpHandler(resolve: (event: H3Event) => Promise<{
    register: (server: McpServer) => void;
    body: unknown;
} | null>) {
    return defineEventHandler(async event => {
        const request = await resolve(event);
        if (!request) throw createError({ statusCode: 404 });
        const server = new McpServer({ name: 'or3', version: '1' });
        request.register(server);
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined, enableJsonResponse: true,
        });
        event.node.res.once('close', () => void server.close());
        await server.connect(transport);
        await transport.handleRequest(event.node.req, event.node.res, request.body);
    });
}
