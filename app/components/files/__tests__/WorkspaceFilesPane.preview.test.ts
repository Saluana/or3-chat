import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { ref } from 'vue';
import WorkspaceFilesPane from '../WorkspaceFilesPane.vue';

type Observer = { next(value: unknown): void; error(error: Error): void; unsubscribe: () => void };
const observers: Observer[] = [];
const lookup = vi.fn();
const onWorkspaceChange = vi.fn();
const read = vi.fn();
const row = (id: string) => ({
    id, title: id, postType: 'doc', content: 'Contents of ' + id, updated_at: 1, file_hashes: '[]',
});

vi.mock('dexie', async importOriginal => ({
    ...await importOriginal<typeof import('dexie')>(),
    liveQuery: () => ({
        subscribe(observer: Observer) {
            const subscription = { ...observer, unsubscribe: vi.fn() };
            observers.push(subscription);
            return subscription;
        },
    }),
}));
vi.mock('~/utils/chat/workspace-access', () => ({
    captureWorkspaceOperation: () => ({
        writable: false, assertCurrent: vi.fn(), db: { posts: { get: lookup }, file_meta: { get: async () => ({ kind: 'image', mime_type: 'image/webp' }) } },
    }),
}));
vi.mock('~/utils/chat/workspace-items', () => ({
    readWorkspaceItem: (...args: unknown[]) => read(...args),
}));
vi.mock('~/db/files', () => ({ getFileBlob: vi.fn() }));
vi.mock('~/utils/files/image-previews', () => ({ imagePreview: async () => new Blob() }));
vi.mock('~/db/client', () => ({
    getActiveWorkspaceId: () => 'workspace',
    subscribeActiveWorkspaceDb: (callback: () => void) => { onWorkspaceChange.mockImplementation(callback); return vi.fn(); },
}));
vi.mock('~/db/explorer', () => ({}));
vi.mock('~/db/explorer-items', () => ({}));
vi.mock('~/db/explorer-admission', () => ({}));
vi.mock('~/utils/errors', () => ({ reportError: (_: unknown, options: { message: string }) => options }));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => ref('icon') }));
vi.mock('~/composables/auth/useLocalWorkspaceSession', () => ({ useLocalWorkspaceSession: () => ref(null) }));
vi.mock('~/composables/auth/offline-workspace', () => ({ useOfflineWorkspace: () => ref(null) }));
vi.mock('~/composables/files/useWorkspaceFileActions', () => ({ useWorkspaceFileActions: () => ref([]) }));
vi.mock('~/composables/explorer/explorer-availability', () => ({ useExplorerAvailable: () => ref(false) }));
vi.mock('~/composables/explorer/useExplorerReveal', () => ({
    useFilesExplorerReveal: () => ref(null), useProjectExplorerReveal: () => ref(null),
}));
vi.mock('~/composables/explorer/useExplorerUndo', () => ({ useExplorerUndo: () => ({ clear: vi.fn() }) }));
vi.mock('~/composables/sidebar/useProjectSidebar', () => ({ useProjectSidebar: () => ({}) }));
vi.mock('~/components/search/PaletteImageThumb.vue', () => ({ default: {} }));
vi.mock('~/components/ui/AppModal.vue', () => ({ default: { template: '<div />' } }));

let pane: VueWrapper;
beforeEach(() => {
    observers.length = 0;
    vi.stubGlobal('useRuntimeConfig', () => ({ public: {} }));
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    lookup.mockReset().mockImplementation(async (id: string) => row(id));
    read.mockReset().mockImplementation(async (_: unknown, { id }: { id: string }) => ({ row: row(id) }));
});
afterEach(() => {
    pane?.unmount();
    vi.unstubAllGlobals();
});

async function mountPane(recordId: string | null) {
    pane = mount(WorkspaceFilesPane, {
        attachTo: document.body, props: { recordId },
        global: { stubs: {
            WorkspaceFilePreview: { props: ['title', 'imageUrl'], template: '<p>{{ title }} {{ imageUrl }}</p>' },
            UButton: { props: ['label'], template: '<button>{{ label }}</button>' },
            UAlert: { props: ['description'], template: '<p role="alert">{{ description }}</p>' },
            UIcon: true, UInput: true, USelectMenu: true, USelect: true, UDropdownMenu: true,
            UCheckbox: true, UProgress: true, UTree: true, UTooltip: true, UBadge: true,
        } },
    });
    await flushPromises();
}

function holdLookup() {
    let resolve!: (value: ReturnType<typeof row>) => void;
    let reject!: (reason: Error) => void;
    const pending = new Promise<ReturnType<typeof row>>((done, fail) => { resolve = done; reject = fail; });
    lookup.mockReturnValueOnce(pending);
    return { resolve, reject };
}

it.each(['success', 'failure'])('keeps the new preview when a previous link finishes with %s', async outcome => {
    await mountPane(null);
    const held = holdLookup();
    await pane.setProps({ recordId: 'A' });
    await pane.setProps({ recordId: 'B' });
    await flushPromises();
    expect(pane.get('aside').text()).toContain('B');
    if (outcome === 'success') held.resolve(row('A'));
    else held.reject(new Error('Late lookup'));
    await flushPromises();
    expect(pane.get('aside').text()).toContain('B');
    expect(pane.find('[role="alert"]').exists()).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(pane.get('aside h2').element);
});

it('keeps a manual selection made while the initial lookup is pending', async () => {
    const held = holdLookup();
    await mountPane('A');
    observers[0]!.next({ projects: [], rows: [row('Manual')], metadata: {}, more: false });
    await vi.waitFor(() => expect(pane.find('button[aria-label="Open Manual"]').exists()).toBe(true));
    await pane.get('button[aria-label="Open Manual"]').trigger('click');
    await flushPromises();
    held.resolve(row('A'));
    await flushPromises();
    expect(pane.get('aside').text()).toContain('Manual');
    expect(read).toHaveBeenCalledOnce();
});

it('keeps the inspector mounted when selecting files and only reopens it after closing', async () => {
    await mountPane(null);
    observers[0]!.next({ projects: [], rows: [row('First'), row('Second')], metadata: {}, more: false });
    await vi.waitFor(() => expect(pane.find('button[aria-label="Open First"]').exists()).toBe(true));
    const click = async (title: string) => {
        await pane.get(`button[aria-label="Open ${title}"]`).trigger('click');
        await flushPromises();
    };
    await click('First');
    const inspector = pane.get('aside').element;
    const heading = pane.get('aside h2').element;
    let finish!: () => void;
    read.mockReturnValueOnce(new Promise(resolve => {
        finish = () => resolve({ row: row('Second') });
    }));
    await click('Second');
    expect(pane.get('aside').element).toBe(inspector);
    expect(pane.get('aside').text()).toContain('First');
    expect(pane.get('.files-inspector-body').attributes('aria-busy')).toBe('true');
    expect(pane.get('.files-inspector-body').attributes()).toHaveProperty('inert');
    finish();
    await flushPromises();
    expect(pane.get('aside').element).toBe(inspector);
    expect(pane.get('aside h2').element).toBe(heading);
    expect(pane.get('aside').text()).toContain('Second');
    expect(pane.get('.files-inspector-body').attributes()).not.toHaveProperty('inert');
    await click('Second');
    expect(pane.get('aside').element).toBe(inspector);
    expect(read).toHaveBeenCalledTimes(2);
    await pane.get('aside button[aria-label="Close"]').trigger('click');
    expect(pane.find('aside').exists()).toBe(false);
    await click('First');
    expect(pane.get('aside').element).not.toBe(inspector);
    expect(pane.get('aside').text()).toContain('First');
});

it('stays closed when a pending replacement finishes after dismissal', async () => {
    await mountPane('First');
    const held = holdLookup();
    await pane.setProps({ recordId: 'Second' });
    await pane.get('aside').trigger('keydown', { key: 'Escape' });
    held.resolve(row('Second'));
    await flushPromises();
    expect(pane.find('aside').exists()).toBe(false);
    expect(read).toHaveBeenCalledOnce();
});

it('clears the generic tab and ignores retired observers after reopening the same ID', async () => {
    await mountPane('A');
    expect(pane.get('aside').text()).toContain('A');
    const subscriptions = observers.slice(1);
    expect(subscriptions).toHaveLength(2);
    await pane.setProps({ recordId: null });
    expect(pane.find('aside').exists()).toBe(false);
    for (const sub of subscriptions) expect(sub.unsubscribe).toHaveBeenCalledOnce();
    await pane.setProps({ recordId: 'A' });
    await flushPromises();
    for (const sub of subscriptions) sub.error(new Error('Retired'));
    await flushPromises();
    expect(pane.get('aside').text()).toContain('A');
});

it('invalidates a pending read on navigation back to generic Files', async () => {
    const held = holdLookup();
    await mountPane('A');
    await pane.setProps({ recordId: null });
    held.resolve(row('A'));
    await flushPromises();
    expect(pane.find('aside').exists()).toBe(false);
    expect(read).not.toHaveBeenCalled();
});

it('ignores the old workspace completion even when the new workspace opens the same ID', async () => {
    const held = holdLookup();
    await mountPane('A');
    onWorkspaceChange();
    await flushPromises();
    held.reject(new Error('Old workspace'));
    await flushPromises();
    expect(pane.get('aside').text()).toContain('A');
    expect(pane.find('[role="alert"]').exists()).toBe(false);
});

it('does not replace a newer preview when the original content read fails', async () => {
    let fail!: (error: Error) => void;
    read.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await mountPane('A');
    expect(read).toHaveBeenCalledOnce();
    await pane.setProps({ recordId: 'B' });
    await flushPromises();
    fail(new Error('Old content unavailable'));
    await flushPromises();
    expect(pane.get('aside').text()).toContain('B');
    expect(pane.find('[role="alert"]').exists()).toBe(false);
});

it('explains an unavailable link and clears the notice when returning to generic Files', async () => {
    lookup.mockResolvedValueOnce(undefined);
    await mountPane('Missing');
    expect(pane.get('[role="alert"]').text()).toContain('no longer available');
    expect(pane.find('aside').exists()).toBe(false);
    await pane.setProps({ recordId: null });
    expect(pane.find('[role="alert"]').exists()).toBe(false);
});

it('swaps decoded images together with their titles and discards late frames', async () => {
    const file = (id: string) => ({ ...row(id), postType: 'or3:file', file_hashes: JSON.stringify([id]) });
    lookup.mockImplementation(async id => file(id));
    read.mockImplementation(async (_, { id }) => ({ row: file(id), content: '' }));
    const revoke = vi.fn();
    let index = 0;
    class PreviewURL extends URL {
        static createObjectURL() { return 'blob:' + ++index; }
        static revokeObjectURL = revoke;
    }
    vi.stubGlobal('URL', PreviewURL);
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    vi.stubGlobal('Image', class {
        src = '';
        decode() { return this.src === 'blob:2' ? delayed : Promise.resolve(); }
    });
    await mountPane('First');
    await vi.waitFor(() => expect(pane.get('aside').text()).toContain('First blob:1'));
    await pane.setProps({ recordId: 'Second' });
    await vi.waitFor(() => expect(index).toBe(2));
    expect(pane.get('aside').text()).toContain('First blob:1');
    expect(revoke).not.toHaveBeenCalled();
    await pane.setProps({ recordId: 'Third' });
    await vi.waitFor(() => expect(pane.get('aside').text()).toContain('Third blob:3'));
    finish();
    await flushPromises();
    expect(pane.get('aside').text()).toContain('Third blob:3');
    expect(revoke.mock.calls).toEqual([['blob:1'], ['blob:2']]);
});
