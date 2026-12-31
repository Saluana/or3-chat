// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { removeStrayRoutines } from '../routine';
import type { InboxStore } from '../store';
import { testRuntimeConfig } from '../../../tests/setup';

const binding = { path: '/catalog', namespace: 'test', vaultId: 'v' };
const vault = vi.hoisted(() => ({
    catalog: vi.fn(), scopes: vi.fn(), forget: vi.fn(), remove: vi.fn(),
    inspect: vi.fn(async () => ({ ref: { id: 'key', revision: 3 }, state: 'available' })),
}));
vi.mock('../../secrets/account-catalog', () => ({ accountScopes: vault.scopes, forgetScope: vault.forget }));
vi.mock('../../secrets/registry', () => ({
    accountVaultInventory: vault.catalog,
    embeddedInventory: () => ({ ownerScopes: vault.scopes }),
    getActiveSecretStore: () => ({ inspect: vault.inspect, delete: vault.remove }),
}));
const store = { get: (id: string) => id === 'known' ? { id } : undefined } as unknown as InboxStore;

beforeEach(() => {
    vi.clearAllMocks();
    vault.catalog.mockReturnValue(binding);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    testRuntimeConfig.value = { ...(testRuntimeConfig.value as object), secrets: { namespace: 'test' } };
});

it('removes only the keys of agents a restored database doesn’t know, once', async () => {
    vault.scopes.mockReturnValue([
        { workspaceId: 'ws', consumerId: '@or3.mcp.known' },
        { workspaceId: 'left', consumerId: '@or3.mcp.stray' },
        { workspaceId: '@account', consumerId: '@or3.openrouter' },
    ]);
    await removeStrayRoutines(store, 'alice');
    await removeStrayRoutines(store, 'alice');
    const scope = { namespace: 'test', ownerUserId: 'alice', workspaceId: 'left', consumerId: '@or3.mcp.stray' };
    expect(vault.remove).toHaveBeenCalledExactlyOnceWith({ scope, name: 'routine', expectedRevision: 3 }, { actorId: 'alice' });
    expect(vault.forget).toHaveBeenCalledExactlyOnceWith(binding, scope);
    expect(vault.scopes).toHaveBeenCalledTimes(1);
});

it('uses the embedded owner inventory without an external catalog', async () => {
    vault.catalog.mockReturnValueOnce(undefined);
    vault.scopes.mockReturnValue([{ workspaceId: 'former', consumerId: '@or3.mcp.stray' }]);
    await removeStrayRoutines(store, 'carol');
    expect(vault.scopes).toHaveBeenCalledExactlyOnceWith('carol');
    expect(vault.remove).toHaveBeenCalledExactlyOnceWith({
        scope: { namespace: 'test', ownerUserId: 'carol', workspaceId: 'former', consumerId: '@or3.mcp.stray' },
        name: 'routine', expectedRevision: 3,
    }, { actorId: 'carol' });
    expect(vault.forget).not.toHaveBeenCalled();
});

it('keeps the record when the vault won’t delete, and holds nobody up', async () => {
    vault.scopes.mockReturnValue([{ workspaceId: 'ws', consumerId: '@or3.mcp.stray' }]);
    vault.remove.mockRejectedValueOnce(new Error('down'));
    await removeStrayRoutines(store, 'bob');
    expect(vault.forget).not.toHaveBeenCalled();
});
