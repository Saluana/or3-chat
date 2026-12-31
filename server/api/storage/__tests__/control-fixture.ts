import type { H3Event } from 'h3';
import { expect, it, vi } from 'vitest';
import { createMockH3Event } from '../../../../tests/utils/mock-h3';

const control = vi.hoisted(() => ({
    readBodyMock: vi.fn(),
    setHeaderMock: vi.fn(),
    setResponseHeaderMock: vi.fn(),
    resolveSessionContextMock: vi.fn(),
    requireCanMock: vi.fn(),
    isSsrAuthEnabledMock: vi.fn(),
    isStorageEnabledMock: vi.fn(),
    getActiveStorageGatewayAdapterMock: vi.fn(),
}));

// Keep H3's header parsing and errors, including for streamed body limits.
// Routes choose their own mutation guards, membership checks and rate limiters.
vi.mock('h3', async original => ({
    ...await original<typeof import('h3')>(),
    readBody: control.readBodyMock,
    setHeader: control.setHeaderMock,
    setResponseHeader: control.setResponseHeaderMock,
}));
vi.mock('../../../auth/session', () => ({ resolveSessionContext: control.resolveSessionContextMock }));
vi.mock('../../../auth/can', () => ({ requireCan: control.requireCanMock }));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({
    isSsrAuthEnabled: control.isSsrAuthEnabledMock,
}));
vi.mock('../../../utils/storage/is-storage-enabled', () => ({
    isStorageEnabled: control.isStorageEnabledMock,
}));
vi.mock('../../../storage/gateway/registry', () => ({
    getActiveStorageGatewayAdapter: control.getActiveStorageGatewayAdapterMock,
}));

export const {
    readBodyMock, setResponseHeaderMock, resolveSessionContextMock,
    requireCanMock, getActiveStorageGatewayAdapterMock,
} = control;

export function makeEvent(headers: Record<string, string> = {}) {
    const event = createMockH3Event({ method: 'POST' });
    Object.assign(event.node.req.headers, headers);
    return event;
}

export function resetStorageControl() {
    for (const mock of Object.values(control)) mock.mockReset();
    resolveSessionContextMock.mockResolvedValue({
        authenticated: true,
        user: { id: 'user-1' },
        workspace: { id: 'ws-1' },
    });
    control.isSsrAuthEnabledMock.mockReturnValue(true);
    control.isStorageEnabledMock.mockReturnValue(true);
}

export function checkStorageControl(
    handler: (event: H3Event) => Promise<unknown>,
    makeValidBody: () => object
) {
    it('rejects a grant captured by another editor before dispatch', async () => {
        const event = makeEvent({ 'x-or3-account-id': 'previous-editor' });
        readBodyMock.mockResolvedValue(makeValidBody());
        await expect(handler(event)).rejects.toMatchObject({ statusCode: 401 });
        expect(getActiveStorageGatewayAdapterMock).not.toHaveBeenCalled();
    });

    it('returns 404 when auth or storage is disabled', async () => {
        control.isSsrAuthEnabledMock.mockReturnValue(false);
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });

        control.isSsrAuthEnabledMock.mockReturnValue(true);
        control.isStorageEnabledMock.mockReturnValue(false);
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(readBodyMock).not.toHaveBeenCalled();
        expect(getActiveStorageGatewayAdapterMock).not.toHaveBeenCalled();
    });
}
