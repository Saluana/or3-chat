import { createError, defineEventHandler, getHeader, getRequestIP } from 'h3';
import { limit, runtime } from '../../mcp/runtime';

export default defineEventHandler(async event => {
    const app = await runtime();
    const req = event.node.req;
    const path = event.path.slice('/api/mcp-issuer'.length);
    if (getHeader(event, 'host') !== new URL(app.origin).host || path.length > 8192 ||
        !(event.method === 'GET' && /^\/auth(?:\/[\w-]+)?(?:\?|$)/.test(path) ||
            event.method === 'POST' && path === '/token')) throw createError({ statusCode: 404 });
    await limit(event, 'issuer:' + getRequestIP(event), 60);
    if (event.method === 'POST' && !(Number(getHeader(event, 'content-length')) <= 8192))
        throw createError({ statusCode: 413 });
    const original = req.url;
    Object.assign(req, { originalUrl: event.path, url: path });
    try { await app.provider.callback()(req, event.node.res); }
    finally { req.url = original; }
});
