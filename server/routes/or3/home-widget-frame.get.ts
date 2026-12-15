import { createHash } from 'node:crypto';
import { defineEventHandler, setResponseHeaders } from 'h3';
import { homeWidgetDocument, homeWidgetScript } from '~~/shared/workspace-chat-home/frame';
import { containedViewCsp } from '~~/shared/plugins/isolation/contained-view-policy';

const hash = createHash('sha256').update(homeWidgetScript).digest('base64');
export default defineEventHandler(event => {
    setResponseHeaders(event, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': containedViewCsp({}, 'sha256-' + hash),
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
    });
    return homeWidgetDocument;
});
