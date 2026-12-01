import { fetch as safeFetch } from 'undici';
import { createSsrfSafeAgent, isBlockedWebhookAddress } from '../utils/webhooks/ssrf-safe-agent';
import { readBoundedBody } from '../utils/plugins/connections/bounded-body';
import { connectorFailure } from './access';

const dispatcher = createSsrfSafeAgent();

function isLocalFixture(url: URL) {
    return import.meta.dev && process.env.TEST === 'true' && url.hostname === '127.0.0.1'
        && url.origin === process.env.OR3_CONNECTORS_E2E_ORIGIN;
}

export function connectorUrl(value: string, origin?: string, legacyMessages = false): URL {
    const url = new URL(value.trim());
    if (url.href.length > 2048 || url.username || url.password || url.hash || (!legacyMessages && url.search) ||
        (origin && url.origin !== origin) || (!isLocalFixture(url) &&
        (url.protocol !== 'https:' || isBlockedWebhookAddress(url.hostname) || url.hostname.endsWith('.localhost'))))
        throw new Error('Invalid connector destination');
    return url;
}

/** Resolve and vet DNS in the dispatcher so authorization covers the actual socket. */
export async function connectorFetch(url: URL, init: RequestInit = {},
    mcp?: { origin: string; legacyMessages?: boolean }): Promise<Response> {
    connectorUrl(url.href, mcp?.origin ?? url.origin, mcp?.legacyMessages);
    try {
        const signal = mcp && init.signal ? init.signal
            : AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(8_000)]);
        const response = await safeFetch(url, {
            method: init.method, body: typeof init.body === 'string' || init.body instanceof Uint8Array ? init.body : undefined,
            headers: Object.fromEntries(new Headers(init.headers)),
            signal,
            redirect: 'error', ...(isLocalFixture(url) ? {} : { dispatcher }),
        });
        return response as unknown as Response;
    } catch {
        throw connectorFailure('temporary-failure');
    }
}

type ConnectorJsonFailure = 'response-too-large' | 'response-unreadable' | 'response-invalid-json';

export async function connectorJson(response: Response, onFailure?: (reason: ConnectorJsonFailure) => void) {
    const body = await readBoundedBody(response, { maxBytes: 32_768 });
    if (!body.ok) {
        onFailure?.(body.code);
        throw connectorFailure('temporary-failure');
    }
    try {
        const value: unknown = JSON.parse(body.text);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* Upstream bodies are never returned as errors. */ }
    onFailure?.('response-invalid-json');
    throw connectorFailure('temporary-failure');
}
