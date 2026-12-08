import { isError } from 'h3';
import type { ConnectorCheck } from '~~/shared/shop/listings';
import { asConnectorRecord, ConnectorRequestError, withMcpSession } from '~/utils/connectors/mcp-client';
import { connectorFetch, connectorUrl } from '../connectors/destination';
import { discoverSignIn } from '../connectors/oauth';
import type { Service } from '../connectors/store';

export function shopConnectorUrl(value: string): URL {
    const url = connectorUrl(value);
    if (url.href.endsWith('?') || url.href.endsWith('#')) throw new Error('Invalid connector destination');
    return url;
}

function actionLabel(value: unknown) {
    if (typeof value === 'string') return value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, 120);
}

async function probe(url: URL, issuer: string | undefined, signal: AbortSignal): Promise<ConnectorCheck> {
    try {
        const tools = await withMcpSession(url.href, undefined, (session) => session.list(), signal, undefined,
            (address, init, legacyMessages) => connectorFetch(new URL(address), init, { origin: url.origin, legacyMessages }));
        const actions: string[] = [];
        for (const tool of tools) {
            const record = asConnectorRecord(tool);
            const label = actionLabel(record?.title) || actionLabel(record?.name);
            if (label) actions.push(label);
            if (actions.length === 50) break;
        }
        return { status: 'open', actions };
    } catch (error) {
        if (!(error instanceof ConnectorRequestError) || error.status === 'temporary-failure') return { status: 'unreachable' };
        if (error.status === 'incompatible') return { status: 'incompatible' };
    }

    const service: Service = { id: '', revision: '', name: '', url: url.href, issuer, actions: [], selectedActions: [], lastTestedAt: null };
    try {
        const signIn = await discoverSignIn(service, async () => signal.throwIfAborted());
        return { status: 'sign-in', needsClientId: typeof signIn.registrationEndpoint !== 'string' || !signIn.registrationEndpoint.trim() };
    } catch (error) {
        return signal.aborted || (isError(error) && error.statusCode === 503) ? { status: 'unreachable' } : { status: 'key-only' };
    }
}

export async function checkShopConnector(address: string, issuer?: string): Promise<ConnectorCheck> {
    let url: URL;
    try {
        url = shopConnectorUrl(address);
    } catch {
        return { status: 'invalid-address' };
    }

    const deadline = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ConnectorCheck>((resolve) => {
        timer = setTimeout(() => {
            deadline.abort();
            resolve({ status: 'unreachable' });
        }, 15_000);
    });
    try {
        return await Promise.race([probe(url, issuer, deadline.signal), timeout]);
    } finally {
        clearTimeout(timer);
    }
}
