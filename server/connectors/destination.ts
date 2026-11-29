import { fetch as safeFetch } from 'undici';
import { createSsrfSafeAgent, isBlockedWebhookAddress } from '../utils/webhooks/ssrf-safe-agent';
import { readBoundedBody } from '../utils/plugins/connections/bounded-body';
import { connectorFailure } from './access';

const dispatcher = createSsrfSafeAgent();

function isLocalFixture(url: URL) {
    return import.meta.dev && process.env.TEST === 'true' && url.hostname === '127.0.0.1'
        && url.origin === process.env.OR3_CONNECTORS_E2E_ORIGIN;
}

export function connectorUrl(value: string, origin?: string): URL {
    const url = new URL(value.trim());
    if (url.href.length > 2048 || url.username || url.password || url.hash || url.search ||
        (origin && url.origin !== origin) || (!isLocalFixture(url) &&
        (url.protocol !== 'https:' || isBlockedWebhookAddress(url.hostname) || url.hostname.endsWith('.localhost'))))
        throw new Error('Invalid connector destination');
    return url;
}

/** Resolve and vet DNS in the dispatcher so authorization covers the actual socket. */
export async function connectorFetch(url: URL, init: RequestInit = {}): Promise<Response> {
    connectorUrl(url.href, url.origin);
    try {
        const response = await safeFetch(url, {
            method: init.method, body: typeof init.body === 'string' ? init.body : undefined,
            headers: Object.fromEntries(new Headers(init.headers)),
            signal: AbortSignal.any([init.signal ?? AbortSignal.timeout(8_000), AbortSignal.timeout(8_000)]),
            redirect: 'error', ...(isLocalFixture(url) ? {} : { dispatcher }),
        });
        return response as unknown as Response;
    } catch {
        throw connectorFailure('temporary-failure');
    }
}

export async function connectorJson(response: Response) {
    const body = await readBoundedBody(response, { maxBytes: 32_768 });
    if (!body.ok) throw connectorFailure('temporary-failure');
    try {
        const value: unknown = JSON.parse(body.text);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* Upstream bodies are never returned as errors. */ }
    throw connectorFailure('temporary-failure');
}
