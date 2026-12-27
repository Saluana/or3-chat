import { beforeEach, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import portal from '../runtime/server/routes/portal';
import checkout from '../runtime/server/routes/checkout';
import refresh from '../runtime/server/routes/refresh';
import status from '../runtime/server/routes/status';

const trial = vi.hoisted(() => vi.fn());
const service = vi.hoisted(() => ({
    store: {}, portal: vi.fn(), checkout: vi.fn(), refresh: vi.fn(), status: vi.fn(),
}));
vi.mock('../runtime/server/runtime', () => ({ useBillingService: () => service }));
vi.mock('../runtime/server/trial', () => ({ ensureTrial: trial }));
vi.mock('../../../server/auth/session', () => ({
    resolveSessionContext: async () => ({ authenticated: true, user: { id: 'bob' } }),
}));
vi.mock('../../../server/auth/can', () => ({ requireCan: vi.fn() }));
vi.mock('../../../server/utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));
vi.mock('../../../server/utils/security/limited-json-body', () => ({ readLimitedJsonBody: async () => ({}) }));
vi.mock('../../../server/utils/rate-limit/store', () => ({ getRateLimitProvider: () => ({ checkAndRecord: vi.fn() }) }));
vi.mock('../../../server/utils/rate-limit/enforce', () => ({ enforceRateLimit: vi.fn() }));

function request(owner?: string) {
    const headers = owner === undefined ? {} : { 'x-or3-account-id': owner };
    return { node: { req: { headers }, res: { setHeader: vi.fn() } } } as unknown as H3Event;
}

beforeEach(() => { vi.clearAllMocks(); });

it.each(['portal', 'checkout', 'refresh', 'status'] as const)('rejects a stale %s before trial or billing work', async name => {
    const handler = { portal, checkout, refresh, status }[name];
    await expect(handler(request('alice'))).rejects.toMatchObject({ statusCode: 401 });
    expect(trial).not.toHaveBeenCalled();
    expect(service[name]).not.toHaveBeenCalled();
});

it.each(['portal', 'checkout'] as const)('blocks headerless %s until the tab reloads with its account', async name => {
    const handler = { portal, checkout }[name];
    const url = name === 'checkout' ? 'https://checkout.stripe.com/test' : 'https://billing.stripe.com/test';
    service[name].mockResolvedValueOnce(url);
    await expect(handler(request())).rejects.toMatchObject({ statusCode: 401, statusMessage: 'Workspace session changed' });
    expect(trial).not.toHaveBeenCalled();
    expect(service[name]).not.toHaveBeenCalled();

    await expect(handler(request('bob'))).resolves.toEqual({ url });
    expect(trial).toHaveBeenCalledOnce();
    if (name === 'portal') expect(service.portal).toHaveBeenCalledExactlyOnceWith('bob');
    else expect(service.checkout).toHaveBeenCalledExactlyOnceWith('bob', 'year', undefined);
});

it.each(['status', 'refresh'] as const)('keeps headerless %s available for older tabs', async name => {
    const handler = { status, refresh }[name];
    service[name].mockResolvedValueOnce({ userId: 'bob' });
    await expect(handler(request())).resolves.toEqual({ userId: 'bob' });
    expect(service[name]).toHaveBeenCalledExactlyOnceWith('bob');
});
