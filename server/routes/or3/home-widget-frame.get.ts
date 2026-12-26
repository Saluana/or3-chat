import { createHash } from 'node:crypto';
import { defineEventHandler, getQuery, setResponseHeaders } from 'h3';
import { homeWidgetDocument, homeWidgetScript } from '~~/shared/workspace-chat-home/frame';
import { containedViewCsp } from '~~/shared/plugins/isolation/contained-view-policy';

const hash = createHash('sha256').update(homeWidgetScript).digest('base64');
export default defineEventHandler(event => {
    setResponseHeaders(event, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': containedViewCsp({}, 'sha256-' + hash),
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        // Only the fixed, hash-pinned renderer is cacheable. Each new app
        // build has a different URL. No workspace or widget bytes live here.
        'Cache-Control': getQuery(event).v ? 'public, max-age=31536000, immutable' : 'no-store',
    });
    return homeWidgetDocument;
});
