import { library, resetLibraryRequest } from './library-request.fixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import type {
    LibraryEntitlementsView,
    LibraryLinkStatusView,
} from '../../../../admin/library/link-service';

const statusMock = vi.fn();
const startMock = vi.fn();
const disconnectMock = vi.fn();
const entitlementsMock = vi.fn();
vi.mock('../../../../admin/library/route-support', () => ({
    libraryLinkServiceFor: async () => ({
        configured: true,
        config: {
            registryOrigin: 'https://marketplace.example.test',
            secret: 'secret',
            instanceId: 'inst-1',
            requestTimeoutMs: 10_000,
        },
        service: {
            status: statusMock as never,
            start: startMock as never,
            disconnect: disconnectMock as never,
            entitlements: entitlementsMock as never,
        },
    }),
}));

vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({
        security: { proxy: { trustProxy: false } },
        admin: { libraryLinkSecret: 'secret' },
    }),
}));

const { default: statusRoute } = await import('../link.get');
const { default: startRoute } = await import('../link.post');
const { default: disconnectRoute } = await import('../link/disconnect.post');
const { default: entitlementsRoute } = await import('../entitlements.get');

const SESSION = {
    authenticated: true,
    provider: 'basic-auth',
    user: { id: 'user-1', email: 'user@example.test' },
    workspace: { id: 'ws-1', name: 'Workspace' },
    role: 'owner' as const,
};

beforeEach(() => {
    resetLibraryRequest();
    for (const mock of [statusMock, startMock, disconnectMock, entitlementsMock]) mock.mockReset();
    library.session.mockResolvedValue(SESSION);
});

it('refuses Marketplace pairing for a workspace owner without site admin access', async () => {
    library.siteAdmin.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }));
    await expect(startRoute(event())).rejects.toMatchObject({ statusCode: 403 });
    expect(library.siteAdmin).toHaveBeenCalledWith(expect.anything(), { superAdminOnly: true });
    expect(startMock).not.toHaveBeenCalled();
});

function event(): H3Event {
    return {
        context: {},
        // A TLS-terminating proxy is the documented deployment; the socket
        // flag keeps host/protocol resolution on the real code path.
        node: { req: { headers: { host: 'or3.example.test' }, socket: { encrypted: true } } },
        headers: {},
    } as unknown as H3Event;
}

const UNLINKED: LibraryLinkStatusView = { configured: true, state: 'unlinked' };

describe('library link routes', () => {
    it('guards both link mutations before resolving a cookie session', async () => {
        library.guard.mockImplementationOnce(() => {
            throw Object.assign(new Error('Forbidden origin'), { statusCode: 403 });
        });
        await expect(startRoute(event())).rejects.toMatchObject({ statusCode: 403 });
        expect(library.session).not.toHaveBeenCalled();

        library.guard.mockImplementationOnce(() => {
            throw Object.assign(new Error('Forbidden origin'), { statusCode: 403 });
        });
        await expect(disconnectRoute(event())).rejects.toMatchObject({ statusCode: 403 });
        expect(library.session).not.toHaveBeenCalled();
    });

    it('requires an authenticated local user', async () => {
        library.session.mockResolvedValue(null);
        await expect(statusRoute(event())).rejects.toMatchObject({ statusCode: 401 });
        await expect(startRoute(event())).rejects.toMatchObject({ statusCode: 401 });
        await expect(disconnectRoute(event())).rejects.toMatchObject({ statusCode: 401 });
        await expect(entitlementsRoute(event())).rejects.toMatchObject({ statusCode: 401 });
    });

    it('returns the caller’s own link state without credential fields', async () => {
        statusMock.mockResolvedValue(UNLINKED);
        const result = (await statusRoute(event())) as LibraryLinkStatusView & {
            token?: unknown;
            secret?: unknown;
        };
        expect(statusMock).toHaveBeenCalledWith('user-1');
        expect(result.state).toBe('unlinked');
        expect(result).not.toHaveProperty('token');
        expect(result).not.toHaveProperty('secret');
    });

    it('starts a pairing with this server’s own public host as label and origin', async () => {
        startMock.mockResolvedValue({
            ok: true,
            value: {
                configured: true,
                state: 'pending',
                pairing: {
                    code: 'ABCD-EFGH',
                    verificationUrl: 'https://marketplace.example.test/link?code=ABCD-EFGH',
                    expiresAt: '2026-09-17T12:10:00.000Z',
                    retryAfterMs: 5_000,
                },
            },
        });

        const result = (await startRoute(event())) as LibraryLinkStatusView;
        expect(startMock).toHaveBeenCalledWith('user-1', {
            label: 'or3.example.test',
            origin: 'https://or3.example.test',
        });
        expect(result.pairing?.code).toBe('ABCD-EFGH');
    });

    it('reports a retryable marketplace failure without pretending to be paired', async () => {
        startMock.mockResolvedValue({
            ok: false,
            failure: { code: 'central-unreachable', message: 'down', retryable: true },
        });
        const result = (await startRoute(event())) as {
            error: { code: string; retryable: boolean };
        };
        expect(result.error).toEqual({
            code: 'central-unreachable',
            message: 'down',
            retryable: true,
        });
    });

    it('disconnects the caller’s own link only', async () => {
        disconnectMock.mockResolvedValue({
            ok: true,
            value: { configured: true, state: 'revoked', centralRevokePending: true },
        });
        const result = (await disconnectRoute(event())) as LibraryLinkStatusView;
        expect(disconnectMock).toHaveBeenCalledWith('user-1');
        expect(result.state).toBe('revoked');
        expect(result.centralRevokePending).toBe(true);
    });
});

describe('library entitlements route', () => {
    it('returns the caller’s own purchases without credential fields', async () => {
        entitlementsMock.mockResolvedValue({
            configured: true,
            linked: true,
            accountId: 'central-user',
            plus: { status: 'none', until: null },
            acquired: [
                {
                    releaseId: 'rel_fixture_100',
                    pluginId: 'com.fixture.paid-plugin',
                    version: '1.0.0',
                    archiveSha256: `sha256-${'a'.repeat(64)}`,
                    coverageKind: 'update-pass',
                    coverageUntil: '2027-01-01T00:00:00.000Z',
                    acquiredAt: '2026-09-17T12:00:00.000Z',
                },
            ],
        });

        const result = (await entitlementsRoute(event())) as LibraryEntitlementsView & {
            token?: unknown;
        };
        expect(entitlementsMock).toHaveBeenCalledWith('user-1', {});
        expect(result.linked).toBe(true);
        expect(result.acquired?.[0]?.releaseId).toBe('rel_fixture_100');
        expect(result).not.toHaveProperty('token');
    });
});
