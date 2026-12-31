(() => {
    'use strict';
    if (window !== window.top || location.protocol !== 'tauri:' || location.host !== 'localhost') return;
    const send = window.webkit.messageHandlers.or3.postMessage.bind(window.webkit.messageHandlers.or3);
    const streams = new Map();
    let serial = 0;
    let looked;
    Object.defineProperty(window, '__or3Look', { value: (look) => looked?.(look) });
    Object.defineProperty(window, '__or3Event', {
        value(id, item) {
            const stream = streams.get(id);
            if (!stream) return;
            if (item) return stream.listener(item);
            streams.delete(id);
            stream.ended();
        },
    });
    Object.defineProperty(window, '__OR3_DESKTOP__', {
        value: Object.freeze({
            version: 1,
            async request({ method, path, body }, signal) {
                signal?.throwIfAborted();
                const id = ++serial;
                const abort = () => {
                    void send({ cmd: 'request', id, cancel: true }).catch(() => {});
                };
                signal?.addEventListener('abort', abort, { once: true });
                try {
                    return await send({
                        cmd: 'request',
                        id,
                        method,
                        path,
                        ...(body === undefined ? {} : { body }),
                    });
                } finally {
                    signal?.removeEventListener('abort', abort);
                }
            },
            events(after, listener, ended) {
                const id = ++serial;
                streams.set(id, { listener, ended });
                send({ cmd: 'events', id, ...(after === undefined ? {} : { after }) }).catch(() =>
                    window.__or3Event(id, null),
                );
                return () => {
                    if (streams.delete(id)) void send({ cmd: 'events', id, cancel: true }).catch(() => {});
                };
            },
            retryConnector() {
                return send({ cmd: 'retryConnector' });
            },
            finder({ threadId, mediaId, mimeType }) {
                return send({ cmd: 'finder', threadId, ...(mediaId === undefined ? {} : { mediaId, mimeType }) });
            },
            openLink(url) {
                return send({ cmd: 'openLink', url });
            },
            notify({ threadId } = {}) {
                return send({ cmd: 'notify', threadId: threadId ?? '' });
            },
            server(request = { action: 'status' }) {
                return send({ cmd: 'server', action: request.action, address: request.address, threadId: request.threadId });
            },
            localServer() {
                return send({ cmd: 'localServer' });
            },
            startLocalServer() {
                return send({ cmd: 'startLocalServer' });
            },
            manageLocalServer(action) {
                return send({ cmd: 'manageLocalServer', action });
            },
            ...(/*remote-access*/false && {
                remoteAccess(action = 'status', deviceId) {
                    return send({ cmd: 'remoteAccess', action, ...(deviceId && { deviceId }) });
                },
            }),
            localServers() {
                return send({ cmd: 'localServers' });
            },
            openRouter({ challenge, state }) {
                return send({ cmd: 'openRouter', challenge, state });
            },
            look(listener) {
                looked = listener;
                send({ cmd: 'look' }).then((look) => looked === listener && listener(look ?? null), () => {});
                return () => {
                    if (looked === listener) looked = undefined;
                };
            },
            settings(change = {}) {
                return send({ cmd: 'settings', change });
            },
        }),
    });
    // Nuxt's deferred stylesheets normally use inline onload handlers, blocked by CSP.
    document.addEventListener('DOMContentLoaded', () => {
        for (const link of document.querySelectorAll('link[data-or3-deferred]'))
            link.removeAttribute('media');
    });
})();
