import { createError, defineEventHandler, getHeader } from 'h3';
import { limit, runtime, visitor } from '../../mcp/runtime';

export default defineEventHandler(async event => {
    const app = await runtime();
    const { address, host } = visitor(event);
    const path = event.path.slice('/api/mcp-issuer'.length);
    if (host !== new URL(app.origin).host || path.length > 8192 ||
        !(event.method === 'GET' && /^\/auth(?:\/[\w-]+)?(?:\?|$)/.test(path) ||
            event.method === 'POST' && path === '/token')) throw createError({ statusCode: 404 });
    await limit(event, 'issuer:' + address, 60);
    if (event.method === 'POST' && !(Number(getHeader(event, 'content-length')) <= 8192))
        throw createError({ statusCode: 413 });
    await app.serve(event.node.req, event.node.res, event.path);
});
