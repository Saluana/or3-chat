import { vi } from 'vitest';

const {
    resolveSessionContextMock,
    requireCanMock,
    isSsrAuthEnabledMock,
    isStorageEnabledMock,
    getActiveStorageGatewayAdapterMock,
} = vi.hoisted(() => ({
    resolveSessionContextMock: vi.fn(),
    requireCanMock: vi.fn(),
    isSsrAuthEnabledMock: vi.fn(() => true),
    isStorageEnabledMock: vi.fn(() => true),
    getActiveStorageGatewayAdapterMock: vi.fn(),
}));

vi.mock('../../../auth/session', () => ({ resolveSessionContext: resolveSessionContextMock }));
vi.mock('../../../auth/can', () => ({ requireCan: requireCanMock }));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({
    isSsrAuthEnabled: isSsrAuthEnabledMock,
}));
vi.mock('../../../utils/storage/is-storage-enabled', () => ({
    isStorageEnabled: isStorageEnabledMock,
}));
vi.mock('../../../storage/gateway/registry', () => ({
    getActiveStorageGatewayAdapter: getActiveStorageGatewayAdapterMock,
}));

export function resetStorageSession() {
    resolveSessionContextMock.mockReset().mockResolvedValue({
        authenticated: true,
        user: { id: 'user-1' },
        workspace: { id: 'ws-1' },
    });
    requireCanMock.mockReset();
    isSsrAuthEnabledMock.mockReset().mockReturnValue(true);
    isStorageEnabledMock.mockReset().mockReturnValue(true);
}

export {
    resolveSessionContextMock,
    requireCanMock,
    isSsrAuthEnabledMock,
    isStorageEnabledMock,
    getActiveStorageGatewayAdapterMock,
};
