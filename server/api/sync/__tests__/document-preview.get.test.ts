import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import handler from '../document-preview.get';

const mocks = vi.hoisted(() => ({
    auth: vi.fn(),
    can: vi.fn(),
    cloud: vi.fn(),
    adapter: vi.fn(),
    store: vi.fn(),
    memberships: vi.fn(),
    revision: vi.fn(),
    enabled: vi.fn(),
    rate: vi.fn(),
    noCache: vi.fn(),
    query: vi.fn(),
    header: vi.fn(),
    setHeader: vi.fn(),
    read: vi.fn(),
}));
vi.mock('h3', async original => ({ ...await original<typeof import('h3')>(),
    getQuery: mocks.query, getHeader: mocks.header, setResponseHeader: mocks.setHeader }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ sync: { provider: 'sqlite' }, public: {} }) }));
vi.mock('../../../auth/session', () => ({ resolveSessionContext: mocks.auth, getAuthorizationRevision: mocks.revision }));
vi.mock('../../../auth/can', () => ({ requireCan: mocks.can }));
vi.mock('../../../auth/store/registry', () => ({ getAuthWorkspaceStore: mocks.store }));
vi.mock('../../../cloud/access', () => ({ requireCloudAccess: mocks.cloud }));
vi.mock('../../../sync/gateway/registry', () => ({ getActiveSyncGatewayAdapter: mocks.adapter }));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: mocks.enabled }));
vi.mock('../../../utils/headers', () => ({ setNoCacheHeaders: mocks.noCache }));
vi.mock('../../../utils/rate-limit', () => ({ checkRateLimit: mocks.rate }));
vi.mock('../../../utils/sync/is-sync-enabled', () => ({ isSyncEnabled: mocks.enabled }));

const event = {} as H3Event;
const session = { authenticated: true, provider: 'basic-auth', providerUserId: 'external',
    user: { id: 'user-1' }, workspace: { id: 'ws-1' }, role: 'viewer', authorizationRevision: 4 };
const memberships = [{ id: 'ws-1', isActive: true, role: 'viewer' }];
const preview = { workspaceId: 'ws-1', documentId: 'doc-1', title: 'Example', excerpt: '<b>Plain text</b>' };

beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.auth.mockResolvedValue(session);
    mocks.query.mockReturnValue({ workspace_id: 'ws-1', document_id: 'doc-1' });
    mocks.header.mockReturnValue('user-1');
    mocks.enabled.mockReturnValue(true);
    mocks.rate.mockResolvedValue(true);
    mocks.store.mockReturnValue({ listUserWorkspaces: mocks.memberships });
    mocks.memberships.mockResolvedValue(memberships);
    mocks.adapter.mockReturnValue({ readDocumentPreview: mocks.read });
    mocks.revision.mockReturnValue(4);
    mocks.read.mockResolvedValue(preview);
    mocks.can.mockImplementation((resolved: typeof session, _, resource: { id: string }) => {
        if (resolved.workspace.id !== resource.id) throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
    });
});

describe('GET /api/sync/document-preview', () => {
    it('returns bounded, identity-matched plaintext and strips anything outside the response contract', async () => {
        mocks.read.mockResolvedValue({ ...preview, content: { confidential: 'not an excerpt field' } });
        await expect(handler(event)).resolves.toEqual(preview);
        expect(mocks.noCache).toHaveBeenCalledWith(event);
        expect(mocks.memberships).toHaveBeenCalledTimes(2);
        expect(mocks.cloud).toHaveBeenCalledWith(event, session);
        expect(mocks.read).toHaveBeenCalledWith(event, { workspaceId: 'ws-1', principalId: 'user-1',
            documentId: 'doc-1', signal: expect.any(AbortSignal) });
    });

    it.each([
        ['no credentials', () => mocks.auth.mockResolvedValue({ authenticated: false }), 401],
        ['wrong principal', () => mocks.header.mockReturnValue('stale-account'), 401],
        ['different workspace', () => mocks.query.mockReturnValue({ workspace_id: 'ws-2', document_id: 'doc-1' }), 403],
        ['unsafe ID', () => mocks.query.mockReturnValue({ workspace_id: 'ws-1', document_id: 'bad\nkey' }), 400],
        ['unsupported provider', () => mocks.adapter.mockReturnValue({}), 404],
        ['disabled sync', () => mocks.enabled.mockReturnValue(false), 404],
        ['rate limit', () => mocks.rate.mockResolvedValue(false), 429],
        ['revoked membership', () => mocks.memberships.mockResolvedValue([]), 403],
        ['other active workspace', () => mocks.memberships.mockResolvedValue([
            { id: 'ws-2', isActive: true, role: 'viewer' }, { id: 'ws-1', role: 'viewer' }]), 403],
        ['free local', () => mocks.cloud.mockRejectedValue(Object.assign(new Error('No plan'), { statusCode: 402 })), 402],
    ])('fails closed before reading: %s', async (_, setup, statusCode) => {
        setup();
        await expect(handler(event)).rejects.toMatchObject({ statusCode });
        expect(mocks.read).not.toHaveBeenCalled();
    });

    it('ends the HTTP request when a provider ignores cancellation', async () => {
        const deadline = new AbortController();
        const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
        try {
            mocks.read.mockImplementation(() => {
                queueMicrotask(() => deadline.abort());
                return new Promise(() => {});
            });
            await expect(handler(event)).rejects.toMatchObject({ statusCode: 503 });
        } finally {
            timeout.mockRestore();
        }
    });

    it('discards a provider response after an active-workspace, role or membership change', async () => {
        mocks.memberships.mockResolvedValueOnce(memberships).mockResolvedValueOnce([{ ...memberships[0], role: 'editor' }]);
        await expect(handler(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(mocks.read).toHaveBeenCalledOnce();
    });

    it('rejects a late authorization revision even when the active workspace still matches', async () => {
        mocks.read.mockImplementation(async () => {
            mocks.revision.mockReturnValue(5);
            return preview;
        });
        await expect(handler(event)).rejects.toMatchObject({ statusCode: 403 });
    });

    it.each([
        null,
        { ...preview, workspaceId: 'ws-2' },
        { ...preview, documentId: 'other' },
        { ...preview, excerpt: 'x'.repeat(901) },
    ])('does not publish missing or invalid provider results', async result => {
        mocks.read.mockResolvedValue(result);
        await expect(handler(event)).rejects.toMatchObject({ statusCode: 404 });
    });
});
