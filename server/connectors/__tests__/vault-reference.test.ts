import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openVault } from '../store';
import type { ConnectorAccess } from '../access';

const store = vi.hoisted(() => ({ inspect: vi.fn(), resolve: vi.fn() }));
vi.mock('../../secrets/registry', () => ({ getActiveSecretStore: () => store }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ secrets: { namespace: 'connector-test' } }) }));

describe('Cloud connector vault reference resolution', () => {
    const access: ConnectorAccess = { userId: 'member', workspaceId: 'workspace', provider: 'basic-auth',
        authorize: async () => {}, canManage: false };
    const ref = { id: 'credential-id', revision: 1 };
    const rotated = { ref: { ...ref, revision: 2 }, state: 'available' };
    beforeEach(() => {
        vi.resetAllMocks();
        store.resolve.mockRejectedValue(Object.assign(new Error(), { code: 'not_found' }));
    });

    it('reports a conflict when custody has advanced since inspection', async () => {
        store.inspect.mockResolvedValue(rotated);
        await expect(openVault(access, 'notes').resolve(ref)).rejects.toMatchObject({ statusCode: 409 });
    });
    it('returns the tombstone for the sign-in expiry check', async () => {
        const deleted = { ...rotated, state: 'deleted' };
        store.inspect.mockResolvedValue(deleted);
        await expect(openVault(access, 'notes').resolve(ref)).resolves.toEqual({ credential: null, meta: deleted });
    });
    it('reports an outage if the vault cannot confirm the current revision', async () => {
        store.inspect.mockRejectedValue(new Error('socket unavailable'));
        await expect(openVault(access, 'notes').resolve(ref)).rejects.toMatchObject({ statusCode: 503, data: { status: 'vault-unavailable' } });
    });
});
