import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { testRuntimeConfig } from '../../../../tests/setup';

const setResponseHeaderMock = vi.fn();
const resolveSessionContextMock = vi.fn();
const isSsrAuthEnabledMock = vi.fn(() => true);
const checkSyncRateLimitMock = vi.fn();
const recordSyncRequestMock = vi.fn();
const getSyncRateLimitStatsMock = vi.fn();
const getClientIpMock = vi.fn(() => '127.0.0.1');
const normalizeProxyTrustConfigMock = vi.fn(() => ({}));
const canMock = vi.fn();
const resolveEntitlementsMock = vi.fn();
const getActiveSyncGatewayAdapterMock = vi.fn();
vi.mock('../../../sync/gateway/registry', () => ({ getActiveSyncGatewayAdapter: getActiveSyncGatewayAdapterMock }));

vi.mock('h3', () => ({
    defineEventHandler: (handler: unknown) => handler,
    setResponseHeader: setResponseHeaderMock,
    getRequestHeader: (event: H3Event, name: string) => event.node.req.headers[name],
    createError: (opts: { statusCode: number; statusMessage?: string }) => {
        const err = new Error(opts.statusMessage ?? 'Error') as Error & {
            statusCode: number;
        };
        err.statusCode = opts.statusCode;
        return err;
    },
}));

vi.mock('../../../auth/session', () => ({
    resolveSessionContext: resolveSessionContextMock as any,
}));

vi.mock('../../../auth/can', () => ({
    can: canMock as any,
}));

vi.mock('../../../auth/entitlements/registry', () => ({
    resolveEntitlements: resolveEntitlementsMock as any,
}));

vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({
    isSsrAuthEnabled: isSsrAuthEnabledMock as any,
}));

vi.mock('../../../utils/sync/rate-limiter', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../../utils/sync/rate-limiter')>(),
    checkSyncRateLimit: checkSyncRateLimitMock,
    recordSyncRequest: recordSyncRequestMock,
    getSyncRateLimitStats: getSyncRateLimitStatsMock,
}));

vi.mock('../../../utils/net/request-identity', () => ({
    getClientIp: getClientIpMock as any,
    normalizeProxyTrustConfig: normalizeProxyTrustConfigMock as any,
}));

let handler: (event: H3Event) => Promise<unknown>;

function makeEvent(headers: Record<string, string> = {}): H3Event {
    return {
        context: {},
        node: {
            req: {
                headers,
                socket: {
                    remoteAddress: '127.0.0.1',
                },
            },
        },
    } as H3Event;
}

beforeAll(async () => {
    const globalAny = globalThis as typeof globalThis & {
        defineEventHandler?: (handler: unknown) => unknown;
        useRuntimeConfig?: () => unknown;
    };

    if (!globalAny.defineEventHandler) {
        globalAny.defineEventHandler = (handler) => handler;
    }
    globalAny.useRuntimeConfig = () => testRuntimeConfig.value;

    const mod = await import('../session.get');
    handler = mod.default as (event: H3Event) => Promise<unknown>;
});

describe('GET /api/auth/session', () => {
    beforeEach(async () => {
        const { resetSyncRateLimits } = await import('../../../utils/sync/rate-limiter');
        resetSyncRateLimits();
        testRuntimeConfig.value.limits.operationRateLimits = {};
        setResponseHeaderMock.mockReset();
        resolveSessionContextMock.mockReset().mockResolvedValue({ authenticated: false });
        isSsrAuthEnabledMock.mockReset().mockReturnValue(true);
        checkSyncRateLimitMock.mockReset().mockReturnValue({ allowed: true });
        recordSyncRequestMock.mockReset();
        getSyncRateLimitStatsMock
            .mockReset()
            .mockReturnValue({ limit: 100, remaining: 99 });
        getClientIpMock.mockReset().mockReturnValue('127.0.0.1');
        normalizeProxyTrustConfigMock.mockReset().mockReturnValue({});
        canMock.mockReset().mockReturnValue({ allowed: true });
        resolveEntitlementsMock.mockReset().mockResolvedValue([]);
        getActiveSyncGatewayAdapterMock.mockReset().mockReturnValue(null);
    });

    afterEach(async () => {
        const { resetSyncRateLimits } = await import('../../../utils/sync/rate-limiter');
        resetSyncRateLimits();
        vi.restoreAllMocks();
    });

    it('bounds concurrent anonymous session lookups and permits retry after expiry', async () => {
        const limiter = await vi.importActual<typeof import('../../../utils/sync/rate-limiter')>(
            '../../../utils/sync/rate-limiter'
        );
        checkSyncRateLimitMock.mockImplementation(limiter.checkSyncRateLimit);
        recordSyncRequestMock.mockImplementation(limiter.recordSyncRequest);
        getSyncRateLimitStatsMock.mockImplementation(limiter.getSyncRateLimitStats);
        testRuntimeConfig.value.limits.operationRateLimits = {
            'auth:session': { maxRequests: 2, windowMs: 60_000 },
        };
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        resolveSessionContextMock.mockImplementation(async () => {
            await gate;
            return { authenticated: false };
        });
        const requests = Array.from({ length: 3 }, () => handler(makeEvent()).then(
            () => 200,
            (error: { statusCode: number }) => error.statusCode
        ));
        try {
            await vi.waitFor(() => expect(resolveSessionContextMock.mock.calls.length).toBeGreaterThanOrEqual(2));
        } finally {
            release();
        }
        expect((await Promise.all(requests)).sort()).toEqual([200, 200, 429]);
        expect(resolveSessionContextMock).toHaveBeenCalledTimes(2);
        expect(setResponseHeaderMock).toHaveBeenCalledWith(expect.anything(), 'Retry-After', 60);
        expect(setResponseHeaderMock).toHaveBeenCalledWith(expect.anything(), 'X-RateLimit-Remaining', '0');

        now += 60_000;
        await expect(handler(makeEvent())).resolves.toEqual({ session: null, appAccessAllowed: false });
    });

    it('limits each verified account independently on one IP and never trusts invalid credential bytes', async () => {
        const limiter = await vi.importActual<typeof import('../../../utils/sync/rate-limiter')>(
            '../../../utils/sync/rate-limiter'
        );
        checkSyncRateLimitMock.mockImplementation(limiter.checkSyncRateLimit);
        recordSyncRequestMock.mockImplementation(limiter.recordSyncRequest);
        getSyncRateLimitStatsMock.mockImplementation(limiter.getSyncRateLimitStats);
        testRuntimeConfig.value.limits.operationRateLimits = {
            'auth:session': { maxRequests: 1 },
            'auth:session:account': { maxRequests: 1 },
            'auth:session:verify': { maxRequests: 5 },
        };
        resolveSessionContextMock.mockImplementation(async (event, admit) => {
            // Substitute only identity verification; production quota decisions and buckets are real.
            const credential = event.node.req.headers.authorization;
            const providerUserId = credential === 'Bearer valid-a' ? 'a' :
                credential === 'Bearer valid-b' ? 'b' : undefined;
            admit?.(providerUserId ? { provider: 'clerk', providerUserId } : null);
            return providerUserId
                ? { authenticated: true, user: { id: providerUserId } }
                : { authenticated: false };
        });

        const request = (authorization: string) => handler(makeEvent({ authorization }));
        await expect(request('Bearer valid-a')).resolves.toMatchObject({ session: { user: { id: 'a' } } });
        await expect(request('Bearer valid-a')).rejects.toMatchObject({ statusCode: 429 });
        await expect(request('Bearer invalid-a')).resolves.toMatchObject({ session: null });
        await expect(request('Bearer invalid-b')).rejects.toMatchObject({ statusCode: 429 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 429 });
        await expect(request('Bearer valid-b')).resolves.toMatchObject({ session: { user: { id: 'b' } } });
        await expect(request('Bearer valid-b')).rejects.toMatchObject({ statusCode: 429 });
        expect(resolveSessionContextMock).toHaveBeenCalledTimes(5);
    });

    it('returns null session payload when SSR auth is disabled', async () => {
        isSsrAuthEnabledMock.mockReturnValue(false);

        await expect(handler(makeEvent())).resolves.toEqual({
            session: null,
            appAccessAllowed: false,
        });
        expect(setResponseHeaderMock).toHaveBeenCalledWith(
            expect.anything(),
            'Cache-Control',
            'no-store'
        );
    });

    it('includes workspace.read access in the session payload', async () => {
        resolveSessionContextMock.mockResolvedValue({
            authenticated: true,
            user: { id: 'user-1' },
            workspace: { id: 'workspace-1', name: 'Workspace' },
            role: 'owner',
        });
        canMock.mockReturnValue({ allowed: false });

        await expect(handler(makeEvent())).resolves.toEqual({
            session: {
                authenticated: true,
                user: { id: 'user-1' },
                workspace: { id: 'workspace-1', name: 'Workspace' },
                role: 'owner',
                entitlements: [],
            },
            appAccessAllowed: false,
            shopEnabled: false,
            canManageWorkspacePlugins: false,
        });
        expect(canMock).toHaveBeenCalledWith(
            expect.objectContaining({ authenticated: true }),
            'workspace.read',
            {
                kind: 'workspace',
                id: 'workspace-1',
            }
        );
    });

    it('includes resolved entitlements in the client session', async () => {
        const session = {
            authenticated: true,
            user: { id: 'user-1' },
            workspace: { id: 'workspace-1', name: 'Workspace' },
            role: 'owner',
        };
        resolveSessionContextMock.mockResolvedValue(session);
        resolveEntitlementsMock.mockResolvedValue(['paid', 'beta']);

        await expect(handler(makeEvent())).resolves.toMatchObject({
            session: {
                ...session,
                entitlements: ['paid', 'beta'],
            },
        });
        expect(resolveEntitlementsMock).toHaveBeenCalledWith(
            expect.anything(),
            session
        );
    });

    it.each([
        { allowed: true, capability: 'v1', expected: 'v1' },
        { allowed: true, capability: undefined, expected: undefined },
        { allowed: false, capability: 'v1', expected: undefined },
    ])('exposes Files only for an admitted workspace and capable adapter: $allowed/$capability', async ({ allowed, capability, expected }) => {
        resolveSessionContextMock.mockResolvedValue({ authenticated: true, user: { id: 'user-1' }, workspace: { id: 'workspace-1' }, role: 'viewer' });
        canMock.mockReturnValue({ allowed });
        getActiveSyncGatewayAdapterMock.mockReturnValue({ capabilities: { workspaceItems: capability } });
        const response = await handler(makeEvent()) as { workspaceItemCapability?: string };
        expect(response.workspaceItemCapability).toBe(expected);
    });
    it.each([
        [true, true, true, 'v1'],
        [false, true, true, undefined],
        [true, false, true, undefined],
        [true, true, false, undefined],
    ])('only advertises document previews when authorized, supported and sync-enabled', async (allowed, supported, syncEnabled, expected) => {
        resolveSessionContextMock.mockResolvedValue({ authenticated: true, user: { id: 'user-1' }, workspace: { id: 'workspace-1' }, role: 'viewer' });
        canMock.mockReturnValue({ allowed });
        getActiveSyncGatewayAdapterMock.mockReturnValue(supported ? { readDocumentPreview: vi.fn() } : {});
        const enabled = testRuntimeConfig.value.sync.enabled;
        testRuntimeConfig.value.sync.enabled = syncEnabled;
        try {
            const response = await handler(makeEvent()) as { documentPreviewCapability?: string };
            expect(response.documentPreviewCapability).toBe(expected);
        } finally { testRuntimeConfig.value.sync.enabled = enabled; }
    });
});
