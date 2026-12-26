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

it.each(['bob', undefined])('uses the authenticated customer with expected account %s', async owner => {
    service.portal.mockResolvedValueOnce('https://billing.stripe.com/test');
    await expect(portal(request(owner))).resolves.toEqual({ url: 'https://billing.stripe.com/test' });
    expect(service.portal).toHaveBeenCalledExactlyOnceWith('bob');
});
