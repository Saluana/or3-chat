import { defineEventHandler, getHeader, getRouterParam, setResponseHeaders, setResponseStatus } from 'h3';
import { randomBytes } from 'node:crypto';
import { openDownload } from '../../../mcp/downloads';
import { audit, authorize, limit, runtime, visitor } from '../../../mcp/runtime';

export default defineEventHandler(async event => {
    const refuse = () => { setResponseStatus(event, 404); return ''; };
    setResponseHeaders(event, { 'Cache-Control': 'private, no-store, no-transform', 'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow, noarchive' });
    const token = getRouterParam(event, 'token');
    if (!token || !/^[\w-]{43}$/.test(token) || !['GET', 'HEAD'].includes(event.method) ||
        /prefetch|preview/i.test([getHeader(event, 'purpose'), getHeader(event, 'sec-purpose')].join(' '))) return refuse();
    let grantId: string | undefined;
    try {
        await limit(event, 'download:' + visitor(event).address, 120);
        const app = await runtime();
        const transfer = await openDownload(app, token, id => authorize(id, false, app.store));
        const { bytes, file, grant } = transfer;
        grantId = grant.id;
        const range = getHeader(event, 'range');
        let start = 0;
        const name = encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
        if (transfer.used) {
            const offset = /^bytes=([1-9]\d*)-$/.exec(range ?? '');
            start = Number(offset?.[1]);
            if (event.method !== 'GET' || !offset || start >= bytes.length) return refuse();
            await transfer.resume(getHeader(event, 'if-range'));
        } else {
            if (range && range !== 'bytes=0-') return refuse();
            if (event.method === 'GET') await transfer.claim();
        }
        setResponseHeaders(event, { 'Content-Type': file.mimeType, 'Content-Length': bytes.length - start,
            'Content-Disposition': "attachment; filename*=UTF-8''" + name });
        if (event.method === 'HEAD') return '';
        if (range) {
            setResponseStatus(event, 206);
            setResponseHeaders(event, { 'Content-Range': 'bytes ' + start + '-' + (bytes.length - 1) + '/' + bytes.length });
        }
        if (!start) {
            // Only a broken transfer can resume, once, with the original response validator.
            const etag = '"' + randomBytes(24).toString('base64url') + '"';
            setResponseHeaders(event, { ETag: etag });
            const res = event.node.res;
            res.once('close', () => {
                if (res.writableFinished) return;
                void transfer.interrupted(etag).catch(() => audit('attachment_resume', 'denied', grant.id));
            });
        }
        audit(start ? 'attachment_resume' : 'attachment_download', 'claimed', grant.id);
        return bytes.subarray(start);
    } catch {
        audit('attachment_download', 'denied', grantId);
        return refuse();
    }
});
