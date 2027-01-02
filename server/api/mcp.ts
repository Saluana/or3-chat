import { isPull } from '../mcp/clients';
import { pollMuse } from '../mcp/muse';
import { defineEventHandler, createError, getHeader, setResponseHeader } from 'h3';
import { readLimitedJsonBody } from '../utils/security/limited-json-body';
import { audit, availability, authorize, limit, visitor } from '../mcp/runtime';
import { registerDot } from '../mcp/dot';
import { registerInbox } from '../mcp/tools';
import { mcpHandler } from '../mcp/transport';
import { isMuse, scope } from '../mcp/issuer';

const handleMcp = mcpHandler(async event => {
    const app = await availability();
    if (typeof app === 'string') return null;
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const origin = getHeader(event, 'origin');
    if (origin && origin !== app.origin) throw createError({ statusCode: 403 });
    await limit(event, 'transport:' + visitor(event).address, 180);
    const bearer = /^Bearer ([\w.-]{16,2048})$/i.exec(getHeader(event, 'authorization') ?? '')?.[1];
    const access = async (handshake = false) => {
        const token = bearer && await app.verify(bearer);
        const g = token && await app.store.bound(token.binding);
        if (!token || !g || g.owner !== token.owner) {
            audit('authenticate', 'denied');
            setResponseHeader(event, 'WWW-Authenticate',
                `Bearer resource_metadata="${app.origin}/.well-known/oauth-protected-resource/api/mcp", scope="${scope}"`);
            throw createError({ statusCode: 401 });
        }
        try {
            const access = await authorize(g.id, handshake, app.store);
            if (access.grant.binding !== token.binding || access.grant.owner !== token.owner) throw Error('denied');
            return access;
        }
        catch {
            audit('authorize', 'denied', g.id);
            throw createError({ statusCode: 403 });
        }
    };
    const { grant } = await access(true);
    await limit(event, 'grant:' + grant.id, 90);
    if (event.method !== 'POST') throw createError({ statusCode: 405 });
    if (getHeader(event, 'content-type')?.split(';')[0] !== 'application/json') throw createError({ statusCode: 415 });
    // A 2 MiB binary reply grows to ~2.67 MiB on the wire. Keep the smaller
    // control-message budget for all other calls.
    const body = await readLimitedJsonBody(event, 3 * 1024 * 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw createError({ statusCode: 400 });
    const params = 'params' in body && body.params;
    const reply = 'method' in body && body.method === 'tools/call' && params && typeof params === 'object'
        && 'name' in params && params.name === 'inbox_reply';
    if (!reply && Buffer.byteLength(JSON.stringify(body)) > 65536) throw createError({ statusCode: 413 });
    return { body, register: server => {
        // ChatGPT scans tools at install time. Their calls still require owner confirmation.
        if (app.dot || grant.status !== 'confirm') registerInbox(server, access, audit, app, isMuse(grant.binding) ? event.node.res : undefined);
        if (app.dot && !isPull(grant.binding)) registerDot(server, app, access);
    } };
});

export default defineEventHandler(event => {
    if (event.method === 'GET' && event.node.req.url?.startsWith('/api/mcp?muse-signal=')) return pollMuse(event);
    return handleMcp(event);
});
