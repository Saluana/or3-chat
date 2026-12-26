import { setResponseHeader, setResponseStatus, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import type { ProConnection, ProFailure, ProLink, ProResult } from '~~/shared/pro/connection';
import { resolveLibraryLinkConfig, type LibraryRuntimeConfig } from '../library/config';
import { resolveAdminDataDir } from '../auth/data-paths';
import { requireAdminApiContext } from '../api';
import { checkRateLimit } from '../../utils/rate-limit';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { createProService } from './service';
import { connectBody, disconnectBody, pollBody } from './contracts';
import { ConnectionChanged, createProStore, type ProConfig } from './store';
import { createProTransport, failure, validRegistry } from './transport';

async function configFor(event: H3Event): Promise<ProConfig | null> {
    const raw = process.env.OR3_MARKETPLACE_REGISTRY_ORIGIN?.trim().replace(/\/$/, '');
    if (!raw || !validRegistry(raw)) return null;
    const config = await resolveLibraryLinkConfig(useRuntimeConfig(event) as LibraryRuntimeConfig);
    if (!config.secret || raw !== config.registryOrigin) return null;
    return { ...config, secret: config.secret, directory: resolveAdminDataDir() };
}

export async function requireProAdmin(event: H3Event, mutation: boolean) {
    const transport: { node?: { res?: { headersSent?: boolean } } } = event;
    if (!transport.node?.res?.headersSent) setResponseHeader(event, 'Cache-Control', 'private, no-store');
    await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true, mutation });
}

export interface ProHostContext {
    link: ProLink;
    registryOrigin: string;
    token: string;
    whileCurrent: (commit: () => Promise<void>) => Promise<void>;
    transport: ReturnType<typeof createProTransport>;
}

/**
 * For admin requests only. Authentication runs before accessing the store. Never serialize this context.
 * The host endpoint validates the live link, including renewed inactivity dates.
 * A result cannot be used for another site if the local credential rotated.
 */
export async function withProLink<T>(
    event: H3Event,
    operation: (host: ProHostContext) => Promise<ProResult<T>>
): Promise<ProResult<T>> {
    await requireProAdmin(event, event.method !== 'GET');
    try {
        const config = await configFor(event);
        if (!config) return failure('pro-unconfigured');
        const store = createProStore(config);
        const {
            data: { active },
        } = await store.read();
        if (!active) return failure('pro-link-invalid');
        const { registryOrigin } = config;
        const result = await operation({
            ...active,
            whileCurrent: commit => store.whileCurrent(active.token, commit),
            registryOrigin,
            transport: createProTransport(registryOrigin),
        });
        if ((await store.read()).data.active?.token !== active.token) return failure('pro-link-changed');
        return result;
    } catch {
        return failure('pro-storage');
    }
}

const httpStatus: Record<ProFailure['code'], number> = {
    'pro-invalid-input': 400,
    'pro-link-invalid': 401,
    'pro-link-changed': 409,
    'pro-rate-limited': 429,
    'pro-invalid-response': 502,
    'pro-release-outside-window': 403,
    'pro-pairing-unavailable': 422,
    'pro-rejected': 422,
    'pro-unconfigured': 503,
    'pro-unreachable': 503,
    'pro-storage': 503,
};

export function proError(event: H3Event, error: ProFailure) {
    const status = httpStatus[error.code];
    setResponseStatus(event, status);
    if (error.retryAfterMs)
        setResponseHeader(event, 'Retry-After', Math.ceil(error.retryAfterMs / 1000));
    return { error };
}

export async function connectionRoute(
    event: H3Event,
    action: 'status' | 'connect' | 'poll' | 'disconnect'
): Promise<ProConnection | { error: ProFailure }> {
    await requireProAdmin(event, action !== 'status');
    if (event.path.includes('?')) return proError(event, failure('pro-invalid-input').failure);
    const body = action === 'status' ? undefined : await readLimitedJsonBody(event, 2048);
    const invalid = () => proError(event, failure('pro-invalid-input').failure);
    try {
        const config = await configFor(event);
        if (!config)
            return action === 'status'
                ? { state: 'unconfigured' }
                : proError(event, failure('pro-unconfigured').failure);
        const service = createProService(config);
        let result: ProResult<ProConnection>;
        switch (action) {
            case 'connect': {
                const input = connectBody.safeParse(body);
                if (!input.success) return invalid();
                if (!(await checkRateLimit('pro:start', { max: 6, window: 600 })))
                    return proError(event, failure('pro-rate-limited', 600_000).failure);
                result = await service.connect(input.data);
                break;
            }
            case 'poll': {
                const input = pollBody.safeParse(body);
                if (!input.success) return invalid();
                result = await service.poll(input.data.revision);
                break;
            }
            case 'disconnect': {
                const input = disconnectBody.safeParse(body);
                if (!input.success) return invalid();
                result = await service.disconnect(input.data);
                break;
            }
            case 'status':
                result = await service.status();
        }
        return result.ok ? result.value : proError(event, result.failure);
    } catch (error) {
        return proError(
            event,
            failure(error instanceof ConnectionChanged ? 'pro-link-changed' : 'pro-storage').failure
        );
    }
}
