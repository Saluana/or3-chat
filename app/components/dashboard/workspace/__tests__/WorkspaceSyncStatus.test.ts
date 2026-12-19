import { mount, enableAutoUnmount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WorkspaceSyncStatus from '../WorkspaceSyncStatus.vue';

const history = vi.fn();
const db = { sync_state: { get: history } };
let generation = 1;
const recover = vi.fn();
const discard = vi.fn();
const item = { id: 'one', tableName: 'posts' };
vi.mock('~/db/client', () => ({
    getDb: () => db, getWorkspaceGeneration: () => generation,
    getActiveWorkspaceId: () => 'workspace', subscribeActiveWorkspaceDb: () => () => {},
}));
vi.mock('dexie', async original => ({
    ...await original<typeof import('dexie')>(),
    liveQuery: () => ({ subscribe: () => ({ unsubscribe: vi.fn() }) }),
}));
vi.mock('~/core/sync/sync-quarantine', () => ({
    captureHistoryReview: async (_db: unknown, _scope: unknown, _item: unknown, history: string) => ({ history }),
    visibleQuarantineEntry: () => true,
    LEGACY_EVIDENCE_STORES: [], recoverHistoryPut: (...args: unknown[]) => recover(...args),
    discardQuarantined: (...args: unknown[]) => discard(...args),
}));
vi.mock('~/core/sync/outbox-manager', () => ({}));
vi.mock('~/core/sync/sync-provider-registry', () => ({ getActiveSyncProvider: () => ({}) }));
vi.mock('~/core/cloud/access', () => ({ useCloudAccess: () => ({ value: true }) }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { value: { session: { role: 'owner', user: { id: 'user' } } } } }),
}));
vi.mock('~/composables/core/useWorkspaceBackup', () => ({ useWorkspaceBackup: () => ({}) }));
vi.mock('~/composables/useOr3Config', () => ({ isFeatureEnabled: () => false }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({ value: {} }) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => '' }));
vi.mock('../../DashboardListRow.vue', () => ({ default: { template: '<div />' } }));
enableAutoUnmount(afterEach);
beforeEach(() => {
    history.mockResolvedValue({ historyIncarnation: 'current' });
    vi.stubGlobal('useNuxtApp', () => ({}));
});
afterEach(() => vi.unstubAllGlobals());

function mountStatus() {
    return mount(WorkspaceSyncStatus, { global: { stubs: { UButton: true, USelect: true, UInput: true, UFormField: true } } }).vm as unknown as {
        reviewHeld(entry: typeof item): Promise<void>;
        discardHeld(entry: typeof item): Promise<void>;
        heldReview: string;
        heldError: string;
    };
}

it('reports history read failure and already resolved recovery without claiming success', async () => {
    const vm = mountStatus();
    history.mockRejectedValueOnce(new Error('history unavailable'));
    await vm.reviewHeld(item);
    expect(vm.heldError).toMatch(/history unavailable/);
    recover.mockResolvedValueOnce(false);
    await vm.reviewHeld(item);
    await vm.reviewHeld(item);
    expect(vm.heldReview).toMatch(/no longer recoverable/);
    expect(vm.heldError).toBe('');
});

it('reports a refused discard and catches a rejected discard', async () => {
    const vm = mountStatus();
    discard.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('offline'));
    await vm.discardHeld(item);
    await vm.discardHeld(item);
    expect(vm.heldReview).toMatch(/already resolved/);
    await vm.discardHeld(item);
    await vm.discardHeld(item);
    expect(vm.heldError).toMatch(/could not discard/i);
});

it.each(['read', 'recover', 'discard'])('drops stale %s results when the same DB is reselected', async stage => {
    const vm = mountStatus();
    const action = stage === 'discard' ? vm.discardHeld : vm.reviewHeld;
    if (stage !== 'read') await action(item);
    const operation = stage === 'read' ? history : stage === 'recover' ? recover : discard;
    operation.mockImplementationOnce(async () => {
        generation += 2;
        if (stage === 'discard') throw new Error('late failure');
        return stage === 'read' ? { historyIncarnation: 'current' } : true;
    });
    await action(item);
    expect(vm.heldReview).toBe('');
    expect(vm.heldError).toBe('');
});
