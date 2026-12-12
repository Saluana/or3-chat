import { z } from 'zod';
import type { ProFailureCode, ProResult, ProRole } from '~~/shared/pro/connection';
import { readBoundedBody } from '../../utils/plugins/connections/bounded-body';
import { hostStatus, pairingId, polled, secret, started, token } from './contracts';

export function failure(
    code: ProFailureCode,
    retryAfterMs?: number
): Extract<ProResult<never>, { ok: false }> {
    return {
        ok: false,
        failure: {
            code,
            retryable: ['pro-rate-limited', 'pro-unreachable', 'pro-storage'].includes(code),
            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        },
    };
}

function rejected(response: Response, body: unknown) {
    const error = z.object({ error: z.object({ code: z.string() }) });
    const code =
        z.object({ data: error }).safeParse(body).data?.data.error.code ??
        error.safeParse(body).data?.error.code ??
        z.object({ statusMessage: z.string() }).safeParse(body).data?.statusMessage;
    const status = response.status;
    if (status === 429)
        return failure(
            'pro-rate-limited',
            Math.min(
                600_000,
                Math.max(5000, Number(response.headers.get('retry-after')) * 1000 || 30_000)
            )
        );
    if (status === 401 && code === 'pro-link-invalid') return failure('pro-link-invalid');
    if (status === 409 && code === 'pro-link-changed') return failure('pro-link-changed');
    if (status === 403 && code === 'pro-release-outside-window') return failure(code);
    if (
        (status === 400 && code === 'pro-invalid-input') ||
        (status === 422 && code === 'invalid-pro-request')
    )
        return failure('pro-invalid-input');
    if (code === 'pro-pairing-unavailable') return failure(code);
    return failure(status >= 500 ? 'pro-unreachable' : 'pro-rejected');
}

export function validRegistry(origin: string) {
    try {
        return new URL(origin).origin === origin && origin.startsWith('https://');
    } catch {
        return false;
    }
}

export function createProTransport(origin: string, timeoutMs = 10_000) {
    async function request<T>(
        path: string,
        schema: z.ZodType<T>,
        method: 'GET' | 'POST',
        body?: unknown,
        bearer?: string
    ): Promise<ProResult<T>> {
        if (!validRegistry(origin)) return failure('pro-unconfigured');
        if (bearer !== undefined && !token.safeParse(bearer).success) return failure('pro-link-invalid');
        try {
            const response = await fetch(origin + '/api/v1/pro/' + path, {
                method,
                redirect: 'error',
                cache: 'no-store',
                credentials: 'omit',
                signal: AbortSignal.timeout(timeoutMs),
                headers: {
                    accept: 'application/json',
                    ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
                    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
            const raw = await readBoundedBody(response, { maxBytes: path.startsWith('host/compatibility?') ? 1024 * 1024 : 64 * 1024 });
            if (!raw.ok)
                return failure(
                    raw.code === 'response-too-large' ? 'pro-invalid-response' : 'pro-unreachable'
                );
            let json: unknown;
            try {
                json = JSON.parse(raw.text);
            } catch {
                json = null;
            }
            if (!response.ok) return rejected(response, json);
            const parsed = schema.safeParse(json);
            return parsed.success ? { ok: true, value: parsed.data } : failure('pro-invalid-response');
        } catch {
            return failure('pro-unreachable');
        }
    }

    function host<T>(
        bearer: string,
        path: string,
        schema: z.ZodType<T>,
        method: 'GET' | 'POST' = 'GET',
        body?: unknown
    ): Promise<ProResult<T>> {
        if (
            !/^(?:status|disconnect|releases|guidance|compatibility|acquisitions(?:\/[a-zA-Z0-9_-]+)?)(?:\?[^#\\]*)?$/.test(
                path
            )
        ) {
            return Promise.resolve(failure('pro-invalid-input'));
        }
        const query = new URLSearchParams(path.split('?')[1]);
        if (
            query.has('siteId') ||
            [...query.values()].some(
                (value) => value.includes(bearer) || secret.safeParse(value).success
            )
        ) {
            return Promise.resolve(failure('pro-invalid-input'));
        }
        return request('host/' + path, schema, method, body, bearer);
    }
    return {
        host,
        async start(input: { label: string; role: ProRole; deploymentFingerprint: string }) {
            const result = await request('pairings', started, 'POST', input);
            if (!result.ok) return result;
            const p = result.value.pairing;
            if (
                p.verificationUrl !== origin + '/pro/connect' ||
                p.role !== input.role ||
                p.label !== input.label ||
                p.deploymentFingerprint !== input.deploymentFingerprint ||
                Date.parse(p.expiresAt) <= Date.now() ||
                Date.parse(p.expiresAt) > Date.now() + 610_000
            ) {
                return failure('pro-invalid-response');
            }
            return result;
        },
        async poll(id: string, value: string) {
            if (!pairingId.safeParse(id).success || !secret.safeParse(value).success)
                return failure('pro-invalid-input');
            return request('pairings/' + id + '/poll', polled, 'POST', { secret: value });
        },
        status: (bearer: string) => host(bearer, 'status', hostStatus),
        disconnect: (bearer: string) =>
            host(bearer, 'disconnect', z.object({ disconnected: z.literal(true) }).strict(), 'POST'),
    };
}
