import 'fake-indexeddb/auto';
import { computed, effectScope, ref } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkspaceBootstrapStatus, type WorkspaceBootstrapScope } from '../useWorkspaceBootstrapStatus';
import { Or3DB } from '~/db/client';
import { getSyncStateId } from '~/core/sync/cursor-manager';

const disposers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const stop of disposers.splice(0)) await stop(); });
const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function setup() {
    const db = new Or3DB('or3-bootstrap-status-' + crypto.randomUUID());
    const current = ref<WorkspaceBootstrapScope | null>({ workspaceId: 'one', principalId: 'owner', allowColdWait: true });
    const online = ref(true);
    const component = effectScope();
    disposers.push(async () => { component.stop(); await db.delete(); });
    const status = component.run(() => useWorkspaceBootstrapStatus(computed(() => current.value), () => online.value, () => db))!;
    const cover = (scope = current.value!) => db.sync_state.put({ id: getSyncStateId(scope), cursor: 1, deviceId: 'device', lastSyncAt: Date.now() });
    return { current, online, status, cover };
}
describe('first-sync workspace status', () => {
    it('waits before showing, pauses offline, and disappears when ready', async () => {
        const { online, status, cover } = setup();
        await tick(100);
        expect(status.value).toBeNull();
        await vi.waitFor(() => expect(status.value?.status).toBe('syncing'), { timeout: 2000 });
        online.value = false;
        expect(status.value?.status).toBe('offline');
        online.value = true;
        expect(status.value?.status).toBe('syncing');
        await cover();
        await vi.waitFor(() => expect(status.value).toBeNull());
    });
    it('does not flash for a quick sync or a local-only session', async () => {
        const { status, cover, current } = setup();
        await cover();
        await tick(1150);
        expect(status.value).toBeNull();
        current.value = { workspaceId: 'two', principalId: 'owner', allowColdWait: false };
        await tick(1150);
        expect(status.value).toBeNull();
    });
    it('clears immediately on account change and never reuses another principal’s cursor', async () => {
        const { status, cover, current } = setup();
        await cover();
        current.value = { ...current.value!, principalId: 'another' };
        await vi.waitFor(() => expect(status.value?.status).toBe('syncing'), { timeout: 2000 });
        current.value = null;
        expect(status.value).toBeNull();
    });
});
