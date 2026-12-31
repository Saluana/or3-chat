import {
    backfill, explorer, filesPaneStubs, lookup, observers, onWorkspaceChange,
    resetFilesPane, row, writable,
} from './workspace-files-fixture';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick, ref, type ComponentPublicInstance } from 'vue';
import { renewExpiredSessionKey } from '~/composables/auth/session-renewal';
import WorkspaceFilesPane from '../WorkspaceFilesPane.vue';

const session = ref<{ session: { expiresAt: string } } | null>(null);
const renew = vi.fn<() => Promise<void> | undefined>();
const batch = vi.fn();
const equals = vi.fn();
const pending_ops = { where: () => ({ anyOf: () => ({ toArray: batch }), equals }) };

vi.mock('~/utils/chat/workspace-access', () => ({
    captureWorkspaceOperation: () => {
        if (session.value && Date.parse(session.value.session.expiresAt) <= Date.now()) throw new Error('Expired');
        return {
            writable: writable.value, assertCurrent: vi.fn(),
            db: { pending_ops, posts: { get: lookup }, file_meta: { get: async () => ({ kind: 'image', mime_type: 'image/webp' }) } },
        };
    },
}));
vi.mock('~/db/explorer', () => ({ importPreviewExplorerRecords: () => backfill() }));
vi.mock('~/composables/auth/useLocalWorkspaceSession', () => ({ useLocalWorkspaceSession: () => session }));

let pane: VueWrapper;
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    resetFilesPane();
    session.value = null;
    renew.mockReset();
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true } }));
});
afterEach(() => {
    pane?.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

async function mountPane(recordId: string | null) {
    pane = mount(WorkspaceFilesPane, {
        attachTo: document.body, props: { recordId },
        global: { provide: { [renewExpiredSessionKey]: renew }, stubs: filesPaneStubs() },
    });
    await flushPromises();
}

const snapshot = { projects: [], rows: [row('Existing')], metadata: {}, more: false };
it('orders files by type then title and reacts to sort changes', async () => {
    explorer.value = true;
    await mountPane(null);
    observers[0]!.next({
        ...snapshot,
        rows: [
            { ...row('Alpha'), postType: 'or3:file', file_hashes: '["pdf"]' },
            row('Zulu'), { ...row('Beta'), updated_at: 2 },
            { ...row('Gamma'), postType: 'or3:file' },
        ],
        metadata: { pdf: { mime_type: 'application/pdf' } },
    });
    await nextTick();
    const titles = () => pane.findAll('.files-name-button').map(button => button.text());
    const select = pane.getComponent<ComponentPublicInstance>('[aria-label="Sort Files"]');
    expect(titles()).toEqual(['Beta', 'Alpha', 'Gamma', 'Zulu']);
    select.vm.$emit('update:modelValue', 'type');
    await nextTick();
    expect(titles()).toEqual(['Beta', 'Zulu', 'Gamma', 'Alpha']);
    select.vm.$emit('update:modelValue', 'name');
    await nextTick();
    expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma', 'Zulu']);
    select.vm.$emit('update:modelValue', 'recent');
    await nextTick();
    expect(titles()).toEqual(['Beta', 'Alpha', 'Gamma', 'Zulu']);
});

it('holds the loading state through both retries and retains rows on a later transient failure', async () => {
    await mountPane(null);
    vi.advanceTimersByTime(3000);
    expect(observers).toHaveLength(1);
    for (const delay of [180, 600]) {
        const count = observers.length;
        observers.at(-1)!.error(new Error());
        expect(observers.at(-1)!.unsubscribe).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(delay - 1);
        await nextTick();
        expect(observers).toHaveLength(count);
        expect(pane.find('[role=alert]').exists()).toBe(false);
        expect(pane.text()).not.toContain('A home for your work');
        vi.advanceTimersByTime(1);
        expect(observers).toHaveLength(count + 1);
    }
    observers[2]!.next(snapshot);
    await nextTick();
    observers[2]!.error(new Error());
    vi.advanceTimersByTime(180);
    await nextTick();
    expect(observers).toHaveLength(4);
    expect(pane.text()).toContain('Existing');
});

it('waits for a pending session renewal before opening Files', async () => {
    session.value = { session: { expiresAt: new Date(Date.now() - 1000).toISOString() } };
    const renewal = Promise.withResolvers<void>();
    renew.mockReturnValueOnce(renewal.promise);
    await mountPane(null);
    expect(observers).toHaveLength(0);
    expect(pane.find('[role=alert]').exists()).toBe(false);
    session.value.session.expiresAt = new Date(Date.now() + 60_000).toISOString();
    renewal.resolve();
    await flushPromises();
    expect(observers).toHaveLength(1);
    observers[0]!.next(snapshot);
    await nextTick();
    expect(pane.text()).toContain('Existing');
});

it('reconnects after a late renewal without restarting healthy subscriptions', async () => {
    session.value = { session: { expiresAt: new Date(Date.now() - 1000).toISOString() } };
    await mountPane(null);
    expect(pane.find('[role=alert]').exists()).toBe(true);
    session.value.session.expiresAt = new Date(Date.now() + 60_000).toISOString();
    await flushPromises();
    expect(observers).toHaveLength(1);
    observers[0]!.next(snapshot);
    session.value.session.expiresAt = new Date(Date.now() + 120_000).toISOString();
    await nextTick();
    expect(pane.find('[role=alert]').exists()).toBe(false);
    expect(pane.text()).toContain('Existing');
    expect(observers).toHaveLength(1);
});

it('ignores a late renewal after the Files pane is closed', async () => {
    const renewal = Promise.withResolvers<void>();
    renew.mockReturnValueOnce(renewal.promise);
    await mountPane(null);
    pane.unmount();
    renewal.resolve();
    await flushPromises();
    expect(observers).toHaveLength(0);
});

it('cancels retries on workspace replacement and teardown', async () => {
    await mountPane(null);
    observers[0]!.error(new Error());
    onWorkspaceChange();
    await flushPromises();
    vi.advanceTimersByTime(1000);
    expect(observers).toHaveLength(2);
    observers[1]!.error(new Error());
    pane.unmount();
    vi.advanceTimersByTime(1000);
    expect(observers).toHaveLength(2);
});

it('looks up pending operations individually only after a batch failure', async () => {
    await mountPane('A');
    batch.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error());
    equals.mockReturnValue({ toArray: async () => [{ status: 'failed' }] });
    const status = observers[1]!;
    expect(await status.query()).toBe('Synced');
    expect(equals).not.toHaveBeenCalled();
    expect(await status.query()).toBe('Sync needs attention');
    expect(equals).toHaveBeenCalledWith(['posts', 'A']);
});

it('shows a catalog error instead of onboarding after exhaustion', async () => {
    await mountPane(null);
    observers[0]!.error(new Error());
    vi.advanceTimersByTime(180);
    observers[1]!.error(new Error());
    vi.advanceTimersByTime(600);
    observers[2]!.error(new Error());
    await nextTick();
    expect(pane.find('[role=alert]').exists()).toBe(true);
    expect(pane.text()).not.toContain('A home for your work');
    vi.advanceTimersByTime(3000);
    expect(observers).toHaveLength(3);
});
