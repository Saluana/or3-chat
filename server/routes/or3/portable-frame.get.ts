/**
 * Host-owned portable sandbox frame document.
 *
 * The containment CSP pins the only inline script by hash. Sandboxed without
 * `allow-same-origin`, so the frame (and the worker it creates) has an opaque
 * origin and cannot reach host IndexedDB, cookies or web storage.
 */
import { defineEventHandler, getQuery, setHeader } from 'h3';
import { PORTABLE_FRAME_CSP } from '~~/shared/plugins/isolation/containment-policy';
import { PORTABLE_FRAME_DOCUMENT, PORTABLE_FRAME_VERSION } from '~~/shared/plugins/isolation/portable-frame-document';

export default defineEventHandler((event) => {
    setHeader(event, 'content-type', 'text/html; charset=utf-8');
    setHeader(event, 'content-security-policy', PORTABLE_FRAME_CSP);
    setHeader(event, 'x-content-type-options', 'nosniff');
    setHeader(event, 'referrer-policy', 'no-referrer');
    const version = getQuery(event).v;
    setHeader(event, 'cache-control', version === PORTABLE_FRAME_VERSION
        ? 'public, max-age=31536000, immutable' : 'no-store');
    return PORTABLE_FRAME_DOCUMENT;
});
