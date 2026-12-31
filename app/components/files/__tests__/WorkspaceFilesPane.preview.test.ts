import {
    backfill, explorer, filesPaneStubs, lookup, observers, onWorkspaceChange,
    read, resetFilesPane, row, writable,
} from './workspace-files-fixture';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import WorkspaceFilesPane from '../WorkspaceFilesPane.vue';

const upload = vi.fn();
const move = vi.fn();

vi.mock('~/utils/chat/workspace-access', () => ({
    captureWorkspaceOperation: () => ({
        writable: writable.value, assertCurrent: vi.fn(), db: { posts: { get: lookup }, file_meta: { get: async () => ({ kind: 'image', mime_type: 'image/webp' }) } },
    }),
}));
vi.mock('~/db/workspace-files', () => ({ importWorkspaceFile: (...args: unknown[]) => upload(...args) }));
vi.mock('~/db/explorer', () => ({
    importPreviewExplorerRecords: () => backfill(),
    moveExplorerRows: (...args: unknown[]) => move(...args),
}));
vi.mock('~/composables/auth/useLocalWorkspaceSession', () => ({ useLocalWorkspaceSession: () => ref(null) }));

let pane: VueWrapper;
beforeEach(() => {
    resetFilesPane();
    vi.stubGlobal('useRuntimeConfig', () => ({ public: {} }));
});
afterEach(() => {
    pane?.unmount();
    vi.unstubAllGlobals();
});

async function mountPane(recordId: string | null) {
    pane = mount(WorkspaceFilesPane, {
        attachTo: document.body, props: { recordId },
        global: { stubs: filesPaneStubs() },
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
    // The first catalog snapshot must render without advancing a debounce timer.
    await nextTick();
    expect(pane.find('button[aria-label="Open First"]').exists()).toBe(true);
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

it('discards a file picked for a previous workspace and accepts a fresh selection', async () => {
    writable.value = true;
    upload.mockReset().mockResolvedValue({ post: { id: 'saved' } });
    await mountPane(null);
    const select = async (name: string) => {
        const input = pane.get('input[type="file"]');
        Object.defineProperty(input.element, 'files', { configurable: true, value: [new File(['test'], name)] });
        await input.trigger('change');
        await flushPromises();
    };
    await pane.get('[aria-label="Upload"]').trigger('click');
    onWorkspaceChange();
    await flushPromises();
    await select('previous.txt');
    expect(upload).not.toHaveBeenCalled();
    await pane.get('[aria-label="Upload"]').trigger('click');
    await select('current.txt');
    await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
    expect(upload.mock.calls[0]![2]).toBe('current.txt');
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

it('keeps an unrelated failed upload available after another upload succeeds', async () => {
    writable.value = true;
    upload.mockReset().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ post: { id: 'saved' } });
    await mountPane(null);
    const first = new File(['first'], 'notes.txt');
    const second = new File(['second'], 'other.txt');
    for (const file of [first, second]) {
        await pane.get('[aria-label="Upload"]').trigger('click');
        const input = pane.get('input[type="file"]');
        Object.defineProperty(input.element, 'files', { configurable: true, value: [file] });
        await input.trigger('change');
        await flushPromises();
    }
    expect(upload).toHaveBeenCalledTimes(2);
    expect(pane.text()).toContain('Couldn’t upload notes.txt');
    await pane.get('[aria-label="Failed uploads"] button').trigger('click');
    await flushPromises();
    expect(upload.mock.calls[2]![1]).toBe(first);
    expect(pane.text()).not.toContain('Retry upload');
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
        static override createObjectURL() { return 'blob:' + ++index; }
        static override revokeObjectURL = revoke;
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

it('renders the first virtual range from a single snapshot without a resize event', async () => {
    explorer.value = true;
    await mountPane(null);
    expect(observers).toHaveLength(1);
    const state = { tree: {
        folders: new Map(), children: new Map(), placements: new Map(), path: () => [],
    } };
    observers[0]!.next({
        projects: [], rows: Array.from({ length: 100 }, (_, i) => row('Document ' + i)),
        metadata: {}, more: false, foldersResult: { state, message: '' },
    });
    await nextTick();
    expect(pane.find('button[aria-label="Open Document 0"]').exists()).toBe(true);
    expect(pane.findAll('[data-list-index]')).toHaveLength(12);
    expect(pane.findAll('.files-row-actions u-dropdown-menu-stub')).toHaveLength(0);
    const trigger = pane.get('button[aria-label="More actions for Document 0"]');
    expect(trigger.attributes('aria-haspopup')).toBe('menu');
    await trigger.trigger('keydown', { key: 'ArrowDown' });
    expect(pane.findAll('.files-row-actions u-dropdown-menu-stub')).toHaveLength(1);
    expect(pane.get('[data-list-index="0"]').attributes('data-selected')).toBe('false');
    await pane.get('input[aria-label="Select Document 0"]').trigger('click');
    await pane.get('button[aria-label="More actions for Document 1"]').trigger('click');
    expect(pane.get('[data-list-index="0"]').attributes('data-selected')).toBe('true');
    expect(pane.get('[data-list-index="1"]').attributes('data-selected')).toBe('false');
    onWorkspaceChange();
    observers[0]!.next({ projects: [], rows: [row('Retired')], metadata: {}, more: false });
    await nextTick();
    expect(pane.text()).not.toContain('Retired');
    expect(pane.text()).not.toContain('Document 0');
});

it('starts catalog backfill once after the current workspace has rendered its first result', async () => {
    explorer.value = true;
    writable.value = true;
    // Hold migration open so no image scan is needed in this fixture.
    backfill.mockReturnValue(new Promise<void>(() => {}));
    await mountPane(null);
    expect(backfill).not.toHaveBeenCalled();
    onWorkspaceChange();
    const snapshot = { projects: [], rows: [], metadata: {}, more: false };
    observers[0]!.next(snapshot);
    await nextTick();
    expect(backfill).not.toHaveBeenCalled();
    observers[1]!.next(snapshot);
    await nextTick();
    expect(backfill).toHaveBeenCalledOnce();
    observers[1]!.next(snapshot);
    await nextTick();
    expect(backfill).toHaveBeenCalledOnce();
});

it('retries a failed drop into its original subfolder while browsing Files root', async () => {
    explorer.value = true;
    writable.value = true;
    move.mockReset();
    upload.mockReset().mockRejectedValueOnce(new Error('offline'));
    await mountPane(null);
    const folder = { id: 'child', payload: { name: 'Notes' }, deleted: false, updatedAt: 1 };
    const state = { tree: {
        folders: new Map([[folder.id, folder]]), children: new Map([[null, [folder]]]),
        placements: new Map(), folderLocations: new Map(), path: () => [], label: () => 'Notes',
    } };
    observers[0]!.next({ rows: [], projects: [], metadata: {}, more: false, foldersResult: { state, message: '' } });
    await nextTick();
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    await pane.get('[data-list-index="0"]').trigger('drop', {
        dataTransfer: { types: ['Files'], items: [], files: [file] },
    });
    await vi.waitFor(() => expect(pane.text()).toContain('Retry upload'));
    // The same File object can also have a failed drop in a different folder.
    upload.mockReset().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ post: { id: 'saved' } });
    await flushPromises();
    await pane.get('.files-list').trigger('drop', {
        dataTransfer: { types: ['Files'], items: [], files: [file] },
    });
    await flushPromises();
    expect(pane.findAll('[aria-label="Failed uploads"] button')).toHaveLength(2);
    await pane.get('[aria-label="Failed uploads"] button').trigger('click');
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    await flushPromises();
    expect(move).toHaveBeenCalledTimes(1);
    expect(move.mock.calls[0]![3]).toBe('child');
    expect(pane.findAll('[aria-label="Failed uploads"] button')).toHaveLength(1);
    await pane.get('[aria-label="Failed uploads"] button').trigger('click');
    await flushPromises();
    expect(upload).toHaveBeenCalledTimes(3);
    expect(move).toHaveBeenCalledOnce();
    expect(pane.text()).not.toContain('Retry upload');
});

it.each(['success', 'failure'])('releases upload controls on workspace switch and ignores late %s', async outcome => {
    writable.value = true;
    let finishOld!: () => void;
    let finishNew!: () => void;
    let lateProgress!: () => void;
    upload.mockReset()
        .mockImplementationOnce((_origin, _file, _name, options: { onDirectUpload: () => void }) => {
            lateProgress = options.onDirectUpload;
            return new Promise((resolve, reject) => {
                finishOld = () => outcome === 'success' ? resolve({ post: row('old') }) : reject(new Error('Old failure'));
            });
        })
        .mockReturnValueOnce(new Promise(resolve => { finishNew = () => resolve({ post: row('new') }); }));
    await mountPane(null);
    const pick = async (name: string) => {
        await pane.get('[aria-label="Upload"]').trigger('click');
        const input = pane.get('input[type="file"]');
        Object.defineProperty(input.element, 'files', { configurable: true, value: [new File(['test'], name)] });
        await input.trigger('change');
        await flushPromises();
    };
    await pick('previous.txt');
    expect(pane.text()).toContain('previous.txt');
    onWorkspaceChange();
    await flushPromises();
    expect(pane.text()).not.toContain('previous.txt');
    expect(pane.get('[aria-label="Upload"]').attributes('disabled')).toBeUndefined();
    await pick('current.txt');
    lateProgress();
    await nextTick();
    expect(pane.text()).toContain('current.txt');
    finishOld();
    await flushPromises();
    expect(pane.text()).toContain('current.txt');
    expect(pane.text()).not.toContain('previous.txt');
    expect(pane.find('[role="alert"]').exists()).toBe(false);
    expect(pane.get('[aria-label="Upload"]').attributes('disabled')).toBeDefined();
    finishNew();
    await flushPromises();
    expect(pane.text()).toContain('Saved locally');
    expect(pane.get('[aria-label="Upload"]').attributes('disabled')).toBeUndefined();
});
