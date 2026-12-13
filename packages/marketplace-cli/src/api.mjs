/** Small authenticated HTTP client shared by CLI commands and local contract tests. */
export function createMarketplaceRequest(extraHTTPHeaders = {}) {
    async function send(url, options = {}) {
        const response = await fetch(url, {
            method: options.method ?? 'GET',
            headers: { ...options.headers, ...(typeof extraHTTPHeaders === 'function' ? await extraHTTPHeaders() : extraHTTPHeaders) },
            redirect: 'error',
            ...(options.data === undefined ? {} : { body: options.data }),
            signal: AbortSignal.timeout(options.timeout ?? 30_000),
        });
        return {
            ok: () => response.ok,
            status: () => response.status,
            text: () => response.text(),
        };
    }
    return {
        fetch: send,
        put: (url, options) => send(url, { ...options, method: 'PUT' }),
        dispose: async () => {},
    };
}

export function marketplaceOrigin(value) {
    let url;
    try { url = new URL(value); } catch { /* avoid echoing an invalid URL */ }
    if (!url || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) {
        throw Object.assign(new Error('Use an HTTPS marketplace origin or HTTP loopback for local development.'), { code: 'invalid-origin' });
    }
    return url.origin;
}

export async function apiJson(request, origin, method, path, body) {
    const response = await request.fetch(`${origin}${path}`, {
        method,
        headers: { origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { data: JSON.stringify(body) }),
        timeout: 30_000,
    });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    if (!response.ok()) {
        const details = data?.data?.error ?? data?.error;
        const error = new Error(details?.message ?? data?.message ?? `Marketplace request failed (${response.status()})`);
        error.status = response.status();
        error.code = details?.code ?? data?.statusMessage;
        error.action = details?.action;
        error.reference = details?.reference;
        throw error;
    }
    return data;
}
