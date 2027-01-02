import { createError, defineEventHandler } from 'h3';
import { takePermit } from '../remote-workspace/permit';

export default defineEventHandler(event => {
    const req = event.node.req;
    const key = req.headers['x-or3-mac-workspace'];
    if (key === undefined) return;
    delete req.headers['x-or3-mac-workspace'];
    const check = process.env.OR3_MAC_MANAGED_LOCAL === 'true' && req.socket.remoteAddress === '127.0.0.1'
        && typeof key === 'string' && takePermit(key, req.method ?? '', req.url ?? '');
    if (!check) throw createError({ statusCode: 403 });
    event.context.remoteWorkspace = true;
    return check(event);
});
