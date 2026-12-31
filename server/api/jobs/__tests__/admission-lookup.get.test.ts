import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetJobRoute, route } from './route-unit-fixture';

const {
    getRouterParam: getRouterParamMock,
    requireJobWorkspaceAccess: requireAccessMock,
    setResponseStatus: setResponseStatusMock,
    getJobProvider: getJobProviderMock,
    resolveSessionContext: resolveSessionContextMock,
} = route;

let handler: (event: unknown) => Promise<unknown>;

beforeEach(async () => {
    resetJobRoute();
    route.getQuery.mockReturnValue({ workspaceId: 'workspace-1' });
    const mod = await import('../admission/[admissionId].get');
    handler = mod.default as (event: unknown) => Promise<unknown>;
});

afterEach(() => vi.unstubAllGlobals());

describe('GET /api/jobs/admission/:admissionId', () => {
    it('returns the committed job for a known admission', async () => {
        getRouterParamMock.mockReturnValue('admission-1');
        getJobProviderMock.mockResolvedValue({
            findJobByIdempotencyKey: vi.fn(async () => ({
                id: 'job-1',
                status: 'streaming',
                threadId: 'thread-1',
                messageId: 'message-1',
                execution: { workspaceId: 'workspace-1', history: { version: 1 } },
            })),
        });

        const result = await handler({});
        expect(result).toMatchObject({
            jobId: 'job-1',
            status: 'streaming',
        });
        expect(setResponseStatusMock).not.toHaveBeenCalled();
        const provider = await getJobProviderMock.mock.results[0]!.value;
        expect(provider.findJobByIdempotencyKey).toHaveBeenCalledWith(
            JSON.stringify(['or3-admission-v1', 'user-1', 'workspace-1', 'admission-1']), 'user-1');
        expect(requireAccessMock).toHaveBeenCalledWith({}, expect.anything(), 'workspace-1', 'workspace.read');
    });

    it('returns 404 when no job was committed for the admission', async () => {
        getRouterParamMock.mockReturnValue('admission-missing');
        getJobProviderMock.mockResolvedValue({
            findJobByIdempotencyKey: vi.fn(async () => null),
        });

        const result = await handler({});
        expect(setResponseStatusMock).toHaveBeenCalledWith(
            expect.anything(),
            404
        );
        expect(result).toMatchObject({
            error: 'No job for this admission',
        });
    });

    it('returns 401 without an authenticated session', async () => {
        getRouterParamMock.mockReturnValue('admission-1');
        resolveSessionContextMock.mockResolvedValue({
            authenticated: false,
        });

        await handler({});
        expect(setResponseStatusMock).toHaveBeenCalledWith(
            expect.anything(),
            401
        );
    });

    it('returns 400 for a missing or oversized admission ID', async () => {
        getRouterParamMock.mockReturnValue('');
        await handler({});
        expect(setResponseStatusMock).toHaveBeenCalledWith(
            expect.anything(),
            400
        );

        vi.clearAllMocks();
        getRouterParamMock.mockReturnValue('x'.repeat(129));
        await handler({});
        expect(setResponseStatusMock).toHaveBeenCalledWith(
            expect.anything(),
            400
        );
    });

    it('returns 501 when the provider cannot look up admissions', async () => {
        getRouterParamMock.mockReturnValue('admission-1');
        getJobProviderMock.mockResolvedValue({});

        await handler({});
        expect(setResponseStatusMock).toHaveBeenCalledWith(
            expect.anything(),
            501
        );
    });
    it('refuses revoked originating workspace access before provider lookup', async () => {
        getRouterParamMock.mockReturnValue('admission-1');
        requireAccessMock.mockRejectedValueOnce(new Error('Forbidden'));
        await expect(handler({})).rejects.toThrow('Forbidden');
        expect(getJobProviderMock).not.toHaveBeenCalled();
    });
});
