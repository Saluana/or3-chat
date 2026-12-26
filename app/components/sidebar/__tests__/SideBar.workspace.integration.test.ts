import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, computed, h, ref, KeepAlive, nextTick } from 'vue';
import { mount, shallowMount, type VueWrapper } from '@vue/test-utils';
import Dexie from 'dexie';
import { Or3Scroll } from 'or3-scroll';
import { setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { createDocumentInDb } from '~/db/documents';
import { createThreadInDb } from '~/db/threads';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import * as nuxtImports from '#imports';
import { testRuntimeConfig } from '~~/tests/setup';

const session = vi.hoisted(() => ({ payload: null as any }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: computed(() => session.payload) }),
    getCachedSessionContext: () => session.payload?.session ?? null,
    getCachedSessionPayload: () => session.payload,
}));
// Keep UI-only registries/themes out of the fixture; data subscriptions,
// workspace switching, search and display projection are production owners.
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('~/composables/useOr3Config', () => ({
    useOr3Config: () => ({ features: { documents: { enabled: true } } }),
}));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => computed(() => ({})) }));
vi.mock('~/composables/search/useCommandPalette', () => ({ useCommandPalette: () => ({ open: () => {} }) }));
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({
    useActiveSidebarPage: () => ({ activePageId: ref('sidebar-home'), resetToDefault: () => {} }),
}));

import SideBar from '../SideBar.vue';
import SidebarEntityModals from '../SidebarEntityModals.vue';
import SidebarUnifiedItem from '../SidebarUnifiedItem.vue';
import SidebarFamilyItem from '../SidebarFamilyItem.vue';
import SidebarTimeGroupedList from '../SidebarTimeGroupedList.vue';
import SidebarProjectsSection from '../SidebarProjectsSection.vue';
import { createFamilyFallback, latestFamilyCompaction, readFamilyMembers, readFamilyPage } from '~/utils/sidebar/thread-families';

const Content = defineComponent({
    name: 'SidebarContentFixture',
    props: ['docs', 'items', 'projects', 'displayDocuments', 'sidebarQuery', 'observeSearchRows'],
    setup(props) {
        // Represent an extension using both sidebar environment getters.
        props.observeSearchRows('threads');
        props.observeSearchRows('documents');
    },
    emits: ['update:sidebar-query'],
    template: '<div />',
});
const Modals = defineComponent({
    name: 'SidebarEntityModals',
    props: ['showRenameModal', 'renameTitle'],
    emits: ['saveRename', 'update:renameTitle'],
    template: '<div />',
});
let wrapper: VueWrapper | undefined;
const workspaces: Array<{ id: string; name: string }> = [];

afterEach(async () => {
    wrapper?.unmount();
    wrapper = undefined;
    setActiveWorkspaceDb(null);
    for (const { id, name } of workspaces.splice(0)) {
        evictWorkspaceDb(id);
        await Dexie.delete(name);
    }
    setHookEngine(null);
    session.payload = null;
    vi.unstubAllGlobals();
});

describe('mounted sidebar workspace isolation', () => {
    // Idle mutations must not hydrate the entire workspace just to maintain search.
    it('avoids full thread and document reads on idle updates', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const id = `sidebar-idle-${crypto.randomUUID()}`; const db = setActiveWorkspaceDb(id); await db.open();
        workspaces.push({ id, name: db.name });
        const base = { status: 'ready', deleted: false, pinned: false, forked: false, created_at: 1, updated_at: 1, clock: 1 };
        await db.threads.bulkPut(Array.from({ length: 100 }, (_, i) => ({ ...base, id: `idle-${i}`, title: `Thread ${i}` })));
        const docs = await Promise.all(Array.from({ length: 20 }, (_, i) => createDocumentInDb(db, { title: `Doc ${i}` })));
        let threads = 0, posts = 0;
        const readThread = (row: unknown) => { threads++; return row; };
        const readPost = (row: unknown) => { posts++; return row; };
        db.threads.hook('reading', readThread); db.posts.hook('reading', readPost);
        try {
            wrapper = shallowMount(SideBar, { global: { stubs: { SidebarSideNavContent: Content,
                SidebarSideNavContentCollapsed: true, SidebarSideMobileBottomNav: true, SidebarEntityModals: true, UModal: true } } });
            await new Promise(resolve => setTimeout(resolve, 500));
            threads = 0; posts = 0;
            await db.threads.update('idle-0', { title: 'Updated thread' });
            await db.posts.update(docs[0]!.id, { title: 'Updated document' });
            await new Promise(resolve => setTimeout(resolve, 500));
            console.log(`sidebar idle reads: threads=${threads} posts=${posts}`);
            expect(threads).toBeLessThan(100);
            expect(posts).toBeLessThan(20);
            const view = wrapper.getComponent(Content);
            view.vm.$emit('update:sidebar-query', 'Updated');
            await vi.waitFor(() => expect(view.props('displayDocuments').map((d: { title: string }) => d.title)).toContain('Updated document'));
            await vi.waitFor(() => expect(view.props('items').some((t: { title: string }) => t.title === 'Updated thread')).toBe(true));
            view.vm.$emit('update:sidebar-query', '');
            await vi.waitFor(() => expect(view.props('items')).toHaveLength(0));
            expect(view.props('docs')).toHaveLength(0);
        } finally { db.threads.hook('reading').unsubscribe(readThread); db.posts.hook('reading').unsubscribe(readPost); }
    });
    // One journey crosses both database batch boundaries, exact UI pages,
    // and the partial final page while checking repeated-event admission.
    it('admits one pending page and reaches the final thread across database batches', async () => {
        const threadCount = 201;
        setHookEngine(createTypedHookEngine(createHookEngine()));
        vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
        const id = `sidebar-page-admission-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        await db.threads.bulkPut(Array.from({ length: threadCount }, (_, index) => ({
            id: `page-${index}`, title: `Page row ${index}`, status: 'ready',
            deleted: false, pinned: false, forked: false, clock: 1,
            created_at: 1000 - index, updated_at: 1000 - index,
        })));
        wrapper = mount(SidebarTimeGroupedList, { props: { type: 'thread', query: '', activeIds: [] },
            global: { stubs: { SidebarUnifiedItem: { template: '<div data-sidebar-page-row />' } } } });
        const scroller = () => wrapper!.findComponent(Or3Scroll);
        // Repeated component-wrapper construction registers native listeners
        // in Vue Test Utils. Observe the rendered fixture DOM directly.
        const rowCount = () => wrapper!.element.querySelectorAll('[data-sidebar-page-row]').length;
        // Native scroll events begin a new event-loop task, outside the
        // promise scope of the preceding IndexedDB subscription result.
        const reachBottom = (burst = 1) => new Promise<void>(resolve => {
            setTimeout(() => {
                for (let event = 0; event < burst; event++) scroller().vm.$emit('reachBottom');
                resolve();
            }, 0);
        });
        // Poll rendered rows synchronously; Vue flushes between attempts.
        const waitForRows = (count: number) => vi.waitFor(() => {
            expect(rowCount()).toBe(count);
        }, { timeout: 5000 });
        await waitForRows(50);
        await reachBottom(3);
        await waitForRows(100);
        for (let count = 150; count < threadCount + 50; count += 50) {
            await reachBottom();
            await waitForRows(Math.min(count, threadCount));
        }
    }, 30_000);

    // Failures: hidden KeepAlive views retain live queries; Home reads the full
    // project catalog before slicing, or bounded shortcuts break project search.
    // The live activity projection and project-filtered pagination must agree
    // with Files visibility; deleted=false alone does not mean a doc is active.
    it('hides Trash from activity, search and project pagination, and returns restored documents', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
        const id = `sidebar-trash-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const doc = await createDocumentInDb(db, { title: 'Trash regression document' });
        await db.projects.put({ id: 'trash-project', name: 'Trash project', data: [{ kind: 'doc', id: doc.id }],
            clock: 1, deleted: false, created_at: 1, updated_at: 1 });
        await db.posts.update(doc.id, { meta: JSON.stringify({ 'or3.workspace-item': { version: 1, trashed_at: 1 } }) });
        wrapper = mount(SidebarTimeGroupedList, { props: { type: 'document', query: '', activeIds: [] },
            global: { stubs: { SidebarUnifiedItem: true } } });
        await vi.waitFor(() => expect(wrapper!.text()).toContain('Nothing here yet'));
        expect(wrapper.findComponent({ name: 'SidebarUnifiedItem' }).exists()).toBe(false);
        for (const filter of [{}, { query: 'Trash regression' }, { projectId: 'trash-project' }]) {
            expect((await readFamilyPage(db, { type: 'document', limit: 50, filter })).items).toHaveLength(0);
        }
        await db.posts.update(doc.id, { meta: JSON.stringify({ 'or3.workspace-item': { version: 1, trashed_at: null } }) });
        await vi.waitFor(() => expect(wrapper!.findComponent({ name: 'SidebarUnifiedItem' }).props('item').id).toBe(doc.id));
        expect((await readFamilyPage(db, { type: 'document', limit: 50, filter: { projectId: 'trash-project' } })).items.map(item => item.id)).toEqual([doc.id]);
    });

    it('mounts row actions on keyboard activation and forwards the selected item', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const id = crypto.randomUUID();
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const item = { id: 'doc', type: 'document' as const, title: 'Manual', updatedAt: 1, createdAt: 1 };
        // The shared test shim returns a plain { value }. Menu dismissal
        // needs the reactive state Nuxt provides in the app.
        const state = vi.spyOn(nuxtImports, 'useState').mockReturnValue(ref(null));
        wrapper = mount(SidebarUnifiedItem, {
            props: { item, active: false, timeDisplay: '' },
            global: { stubs: {
                UIcon: true,
                UButton: { template: '<button><slot /></button>' },
                UPopover: { props: ['open'], template: '<div><slot /><slot v-if="open" name="content" /></div>' },
            } },
        });
        state.mockRestore();
        expect(wrapper.find('.or3-action-menu').exists()).toBe(false);
        await wrapper.get('.sb-item-action-anchor button').trigger('keydown', { key: 'Enter' });
        const rename = wrapper.get('.or3-action-menu').findAll('button').find(button => button.text() === 'Rename');
        await rename!.trigger('click');
        expect(wrapper.emitted('rename')).toEqual([[item]]);
        expect(wrapper.find('.or3-action-menu').exists()).toBe(false);
    });

    it('applies registered family preference filters even for an absent preference', async () => {
        const hooks = createTypedHookEngine(createHookEngine());
        setHookEngine(hooks);
        vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
        const id = crypto.randomUUID();
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const root = await createThreadInDb(db, { title: 'Original' });
        await createThreadInDb(db, { title: 'Branch', parent_thread_id: root.id });
        const filter = vi.fn(async () => ({
            id: 'preference', name: 'expanded', value: 'true', deleted: false, created_at: 1, updated_at: 1, clock: 1,
        }));
        hooks.addFilter('db.kv.getByName:filter:output', filter);
        wrapper = mount(SidebarTimeGroupedList, {
            props: { type: 'thread', query: '', activeIds: [] },
            global: { stubs: { SidebarUnifiedItem: true, UButton: true } },
        });
        await vi.waitFor(() => expect(wrapper!.findAllComponents(SidebarFamilyItem)).toHaveLength(3));
        expect(filter).toHaveBeenCalledWith(undefined);
    });

    it('highlights an active branch without replacing the paginated rows', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
        const id = crypto.randomUUID();
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const root = await createThreadInDb(db, { title: 'Original' });
        const branch = await createThreadInDb(db, { title: 'Branch', parent_thread_id: root.id });
        wrapper = mount(SidebarTimeGroupedList, {
            props: { type: 'thread', query: '', activeIds: [] },
            global: { stubs: { SidebarUnifiedItem: true, UButton: true } },
        });
        const family = () => wrapper!.getComponent(SidebarFamilyItem);
        await vi.waitFor(() => expect(family().props('active')).toBe(false));
        const item = family().props('item');
        await wrapper.setProps({ activeIds: [branch.id] });
        await vi.waitFor(() => expect(family().props('active')).toBe(true));
        expect(family().props('item')).toBe(item);
        await wrapper.setProps({ activeIds: [] });
        expect(family().props('active')).toBe(false);
    });

    it('pauses kept-alive activity reads and refreshes when shown again', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
        const id = `sidebar-paused-${crypto.randomUUID()}`; const db = setActiveWorkspaceDb(id); await db.open();
        workspaces.push({ id, name: db.name });
        const base = { status: 'ready', deleted: false, pinned: false, forked: false, created_at: 1, updated_at: 1, clock: 1 };
        await db.threads.put({ ...base, id: 'initial', title: 'Initial' });
        let reads = 0;
        const reading = (row: unknown) => { reads++; return row; };
        db.threads.hook('reading', reading);
        const visible = ref(true);
        wrapper = mount(defineComponent({ setup: () => () => h(KeepAlive, null, {
            default: () => visible.value ? h(SidebarTimeGroupedList, { type: 'thread', query: '', activeIds: [] }) : null,
        }) }), { global: { stubs: { SidebarUnifiedItem: true } } });
        try {
            await vi.waitFor(() => expect(wrapper!.findComponent({ name: 'SidebarUnifiedItem' }).exists()).toBe(true));
            visible.value = false; await nextTick();
            const before = reads;
            await db.threads.put({ ...base, id: 'new', title: 'Newest', updated_at: 5 });
            // Allow Dexie's observable mutation to settle while the view is hidden.
            await new Promise(resolve => setTimeout(resolve, 80));
            expect(reads).toBe(before);
            visible.value = true; await nextTick();
            await vi.waitFor(() => expect(wrapper!.findAllComponents({ name: 'SidebarUnifiedItem' }).some(row => row.props('item').id === 'new')).toBe(true));
        } finally { db.threads.hook('reading').unsubscribe(reading); }
    });

    it('loads six Home project rows while search can find projects outside those shortcuts', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const id = `sidebar-bound-${crypto.randomUUID()}`; const db = setActiveWorkspaceDb(id); await db.open();
        workspaces.push({ id, name: db.name });
        await db.projects.bulkPut(Array.from({ length: 100 }, (_, i) => ({ id: 'project-' + i, name: 'Workspace ' + i,
            data: [], clock: 1, deleted: false, created_at: 1, updated_at: i + 1 })));
        wrapper = shallowMount(SideBar, { global: { stubs: { SidebarSideNavContent: Content,
            SidebarSideNavContentCollapsed: true, SidebarSideMobileBottomNav: true, SidebarEntityModals: true, UModal: true } } });
        const view = wrapper.getComponent(Content);
        await vi.waitFor(() => expect(view.props('projects').length).toBeGreaterThan(0));
        expect(view.props('projects')).toHaveLength(6);
        view.vm.$emit('update:sidebar-query', 'Workspace 3');
        await vi.waitFor(() => expect(view.props('projects')).toHaveLength(100));
        view.vm.$emit('update:sidebar-query', '');
        await vi.waitFor(() => expect(view.props('projects')).toHaveLength(6));
    });

    it('searches linked titles beyond 500 hits without loading plugin collections on Home', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const id = `sidebar-members-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const base = { status: 'ready', deleted: false, pinned: false, forked: false, created_at: 1, updated_at: 1, clock: 1 };
        await db.threads.bulkPut(Array.from({ length: 550 }, (_, i) => ({
            ...base, id: 'chat-' + i, title: 'Wildflowers ' + i, updated_at: i + 1,
        })));
        await db.projects.put({ id: 'garden', name: 'Garden', data: [{ kind: 'chat', id: 'chat-0' }],
            clock: 1, deleted: false, created_at: 1, updated_at: 1 });
        const Home = defineComponent({ props: ['displayProjects', 'docs', 'items'], emits: ['update:sidebar-query'], template: '<div />' });
        const reads = vi.fn((row: unknown) => row);
        db.threads.hook('reading', reads);
        try {
            wrapper = shallowMount(SideBar, { global: { stubs: { SidebarSideNavContent: Home,
                SidebarSideNavContentCollapsed: true, SidebarSideMobileBottomNav: true, SidebarEntityModals: true, UModal: true } } });
            const view = wrapper.getComponent(Home);
            view.vm.$emit('update:sidebar-query', 'FLOWER');
            await vi.waitFor(() => expect(reads).toHaveBeenCalled());
            expect(view.props('displayProjects')[0].data).toEqual([{ kind: 'chat', id: 'chat-0' }]);
            expect(view.props('items')).toEqual([]);
            expect(view.props('docs')).toEqual([]);
            expect(reads.mock.calls.length).toBeLessThan(10);
            await db.threads.update('chat-0', { title: 'Cedar' });
            await vi.waitFor(() => expect(view.props('displayProjects')).toEqual([]));
            await db.threads.update('chat-0', { title: 'Sunflower' });
            await vi.waitFor(() => expect(view.props('displayProjects')).toHaveLength(1));
        } finally { db.threads.hook('reading').unsubscribe(reads); }
    });

    it.each([false, true])('recovers history without a false first-run state (persistent failure: %s)', async persistent => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
        const id = `sidebar-retry-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        await db.open();
        await createThreadInDb(db, { title: 'Existing chat' });
        const read = vi.spyOn(db.threads, 'count');
        const failure = new DOMException('Temporary read failure', persistent ? 'DatabaseClosedError' : 'AbortError');
        if (persistent) read.mockRejectedValue(failure);
        else read.mockRejectedValueOnce(failure);
        try {
            wrapper = mount(SidebarTimeGroupedList, { props: { type: 'thread', query: '', activeIds: [] },
                global: { stubs: {
                    SidebarUnifiedItem: { template: '<div data-history-row />' },
                    UButton: { template: '<button><slot /></button>' },
                } } });
            if (persistent) {
                await vi.waitFor(() => expect(wrapper!.text()).toContain('Try again'), { timeout: 4000 });
                expect(wrapper.text()).not.toContain('Nothing here yet');
                expect(read).toHaveBeenCalledTimes(4);
                read.mockRestore();
                await wrapper.get('button').trigger('click');
            }
            await vi.waitFor(() => expect(wrapper!.find('[data-history-row]').exists()).toBe(true));
            expect(wrapper.text()).not.toContain('Try again');
            await createThreadInDb(db, { title: 'Created after recovery' });
            await vi.waitFor(() => expect(wrapper!.findAll('[data-history-row]')).toHaveLength(2));
        } finally { read.mockRestore(); }
    });

    it('keeps mixed and chat history visible without a parent key cursor', async () => {
        const id = `sidebar-phone-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        await db.open();
        const base = { status: 'ready', deleted: false, pinned: false, forked: false, created_at: 1, updated_at: 1, clock: 1 };
        await db.threads.bulkPut(Array.from({ length: 6 }, (_, i) => ({ ...base, id: 'chat-' + i })));
        await db.posts.bulkPut(Array.from({ length: 6 }, (_, i) => ({ ...base, id: 'doc-' + i, title: 'Document ' + i, postType: 'doc', content: '{}' })));
        const cursor = vi.spyOn(IDBIndex.prototype, 'openKeyCursor').mockImplementation(() => { throw new Error('cursor unavailable'); });
        try {
            for (const type of ['thread', 'all', 'document'] as const) {
                const page = await readFamilyPage(db, { type, limit: 50, filter: {} });
                expect(page.items).toHaveLength(type === 'all' ? 12 : 6);
            }
            expect(cursor).not.toHaveBeenCalled();
            await db.threads.bulkPut(Array.from({ length: 55 }, (_, i) => ({ ...base, id: 'other-' + i })));
            const page = await readFamilyPage(db, { type: 'thread', limit: 50, filter: {} });
            expect(page.items).toHaveLength(50);
            expect(page.hasMore).toBe(true);
            expect(cursor).toHaveBeenCalled();
        } finally { cursor.mockRestore(); }
    });

    it('batches child checks and reads only matching recent document bodies across index pages', async () => {
        const id = `sidebar-index-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id); await db.open();
        workspaces.push({ id, name: db.name });
        const base = { deleted: false, created_at: 1, updated_at: 1, clock: 1 };
        await db.threads.bulkPut(Array.from({ length: 60 }, (_, i) => ({
            ...base, id: 'thread-' + i, title: 'Match', status: 'ready', pinned: false, forked: false,
        })));
        await db.posts.bulkPut(Array.from({ length: 130 }, (_, i) => ({
            ...base, id: 'doc-' + i, title: i < 98 ? 'Other' : 'Match',
            postType: 'doc', content: '{}', updated_at: i < 103 ? 10 : 2, created_at: i,
        })));
        const where = vi.spyOn(db.threads, 'where');
        const reads: string[] = [];
        const track = (row: { id: string }) => { reads.push(row.id); return row; };
        db.posts.hook('reading', track);
        try {
            const page = await readFamilyPage(db, { type: 'all', limit: 3, filter: { query: 'Match' } });
            expect(page.items.map(item => item.id)).toEqual(['doc-102', 'doc-101', 'doc-100']);
            expect(page.hasMore).toBe(true);
            expect(where.mock.calls.filter(([index]) => String(index) === 'parent_thread_id')).toHaveLength(1);
            expect(reads).toHaveLength(5);
        } finally {
            where.mockRestore();
            db.posts.hook('reading').unsubscribe(track);
        }
    });

    it('reads project activity without hydrating unrelated workspace chats and documents', async () => {
        const id = `sidebar-scoped-${crypto.randomUUID()}`; const db = setActiveWorkspaceDb(id); await db.open();
        workspaces.push({ id, name: db.name });
        const base = { status: 'ready', deleted: false, pinned: false, forked: false, created_at: 1, updated_at: 1, clock: 1 };
        await db.projects.put({ id: 'selected', name: 'Selected', data: [{ kind: 'doc', id: 'selected-doc' }],
            clock: 1, deleted: false, created_at: 1, updated_at: 1 });
        await db.threads.bulkPut([{ ...base, id: 'selected-chat', title: 'Selected', project_id: 'selected' },
            ...Array.from({ length: 500 }, (_, i) => ({ ...base, id: 'noise-chat-' + i, title: 'Other', updated_at: 10 }))]);
        await db.posts.bulkPut([{ id: 'selected-doc', title: 'Document', postType: 'doc', content: '{}', deleted: false,
            clock: 1, created_at: 1, updated_at: 1 },
            ...Array.from({ length: 500 }, (_, i) => ({ id: 'noise-doc-' + i, title: 'Other', postType: 'doc', content: '{}', deleted: false,
                clock: 1, created_at: 1, updated_at: 10 }))]);
        const reads: string[] = [];
        const reading = (row: { id: string }) => { reads.push(row.id); return row; };
        db.threads.hook('reading', reading); db.posts.hook('reading', reading);
        try {
            const page = await readFamilyPage(db, { type: 'all', limit: 50, filter: { projectId: 'selected' } });
            expect(page.items.map(row => row.id).sort()).toEqual(['selected-chat', 'selected-doc']);
            expect(reads.filter(id => id.startsWith('noise-'))).toEqual([]);
        } finally { db.threads.hook('reading').unsubscribe(reading); db.posts.hook('reading').unsubscribe(reading); }
    });

    it('expands damaged lineage without reading unrelated conversations', async () => {
        const id = `sidebar-damaged-family-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const base = { title: 'Match', status: 'ready', created_at: 1, updated_at: 1, clock: 1, forked: false, pinned: true, deleted: false };
        await db.threads.bulkPut([
            { ...base, id: 'bridge', parent_thread_id: 'missing-root', deleted: true },
            { ...base, id: 'legacy', parent_thread_id: 'bridge', root_thread_id: 'incorrect', updated_at: 3 },
            { ...base, id: 'indexed', parent_thread_id: 'bridge', root_thread_id: 'missing-root', updated_at: 2 },
            { ...base, id: 'compaction', title: 'No query hit', branch_mode: 'compacted', parent_thread_id: 'legacy' },
            { ...base, id: 'cycle-a', parent_thread_id: 'cycle-b' },
            { ...base, id: 'cycle-b', parent_thread_id: 'cycle-a' },
            { ...base, id: 'cycle-child', parent_thread_id: 'cycle-a', root_thread_id: 'missing-root' },
            ...Array.from({ length: 120 }, (_, index) => ({ ...base, id: `unrelated-${index}` })),
        ]);
        const unrelated: string[] = [];
        const track = (row: { id: string } | undefined) => {
            if (row?.id.startsWith('unrelated-')) unrelated.push(row.id);
            return row;
        };
        db.threads.hook('reading', track);
        try {
            const filter = { pinned: true, query: 'match' };
            const lookup = createFamilyFallback(db, filter);
            const first = await readFamilyMembers(db, 'missing-root', 1, filter, lookup);
            expect(first.members.map(row => row.id)).toEqual(['legacy']);
            expect(first.hasMore).toBe(true);
            const expanded = await readFamilyMembers(db, 'missing-root', 2, filter, lookup);
            expect(expanded.members.map(row => row.id)).toEqual(['legacy', 'indexed']);
            expect(expanded.hasMore).toBe(false);
            expect(await latestFamilyCompaction(db, 'missing-root', filter, lookup)).toBe('compaction');
            for (const rootId of ['cycle-a', 'cycle-child']) {
                const cycle = await readFamilyMembers(db, rootId, 5, {}, lookup);
                expect(cycle.members.map(row => row.id)).toEqual([rootId]);
            }
            expect(unrelated).toEqual([]);
            await db.threads.update('legacy', { created_at: undefined });
            const older = await readFamilyMembers(db, 'missing-root', 5, filter);
            expect(older.members.map(row => row.id)).toEqual(['indexed']);
            expect(await latestFamilyCompaction(db, 'missing-root', filter)).toBe('compaction');
        } finally { db.threads.hook('reading').unsubscribe(track); }
    });

    it('names the family after its original even when a compaction has newer activity', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const id = `sidebar-timeline-${crypto.randomUUID()}`; const db = setActiveWorkspaceDb(id); await db.open();
        workspaces.push({ id, name: db.name });
        const base = { status: 'ready', deleted: false, pinned: false, forked: false, created_at: 1, updated_at: 1, clock: 1 };
        await db.threads.bulkPut([
            { ...base, id: 'root', title: 'Launch' },
            { ...base, id: 'earlier', title: 'Launch — compacted', parent_thread_id: 'root', root_thread_id: 'root',
                branch_mode: 'compacted', created_at: 2, updated_at: 10 },
            { ...base, id: 'latest', title: 'Launch — compacted', parent_thread_id: 'earlier', root_thread_id: 'root',
                branch_mode: 'compacted', created_at: 3, updated_at: 3 },
        ]);
        const page = await readFamilyPage(db, { limit: 50, type: 'thread', filter: {} });
        expect(page.items[0]?.title).toBe('Launch');
        expect(page.items[0]?.id).toBe('earlier');
        vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
        wrapper = mount(SidebarTimeGroupedList, {
            props: { type: 'thread', query: '', activeIds: [] },
            global: { stubs: { SidebarUnifiedItem: true } },
        });
        await vi.waitFor(() => expect(wrapper!.findComponent({ name: 'SidebarUnifiedItem' }).exists()).toBe(true));
        const row = wrapper.getComponent({ name: 'SidebarUnifiedItem' });
        row.vm.$emit('rename', page.items[0]); row.vm.$emit('delete', page.items[0]);
        expect(wrapper.emitted('rename')?.[0]?.[0]).toMatchObject({ id: 'root', title: 'Launch' });
        expect(wrapper.emitted('delete')?.[0]?.[0]).toMatchObject({ id: 'root', title: 'Launch' });
    });

    it.each(['standalone', 'reference', 'compacted'] as const)('only shows a family dropdown for related chats (%s)', async (kind) => {
        const id = `sidebar-family-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id); await db.open();
        workspaces.push({ id, name: db.name });
        const base = { status: 'ready', deleted: false, pinned: false, forked: false, created_at: 1, updated_at: 1, clock: 1 };
        await db.threads.put({ ...base, id: 'original', title: 'Original' });
        if (kind !== 'standalone') await db.threads.put({ ...base, id: 'child', title: 'Child',
            parent_thread_id: 'original', root_thread_id: 'original', branch_mode: kind, forked: true });
        // Even when search hides the child, its original still has a family dropdown.
        const page = await readFamilyPage(db, { limit: 50, type: 'thread', filter: { query: 'Original' } });
        wrapper = shallowMount(SidebarFamilyItem, { props: { item: page.items[0]!, active: false, timeDisplay: '' } });
        expect(wrapper.find('[aria-label="Expand Original"]').exists()).toBe(kind !== 'standalone');
    });

    it.each(['explorer', 'list'] as const)('hides and restores unavailable project files in the %s without changing membership', async view => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const id = `sidebar-file-${crypto.randomUUID()}`;
        if (view === 'explorer') {
            session.payload = { appAccessAllowed: true, workspaceItemCapability: 'v1',
                session: { authenticated: true, user: { id: 'owner' }, workspace: { id }, role: 'owner' } };
        }
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const hash = `sha256:${'a'.repeat(64)}`;
        await db.file_meta.put({ hash, name: 'Saved project file', mime_type: 'text/plain', size_bytes: 5,
            kind: 'file', ref_count: 1, deleted: false, clock: 1, created_at: 1, updated_at: 1 });
        await db.posts.put({ id: 'project-file', postType: 'or3:file', title: 'Saved project file', content: 'saved',
            file_hashes: JSON.stringify([hash]), clock: 1, deleted: false, created_at: 1, updated_at: 1 });
        await db.projects.put({ id: 'file-project', name: 'Retained project', data: [{ kind: 'file', id: 'project-file' }],
            clock: 1, deleted: false, created_at: 1, updated_at: 1 });
        // Exercise Home's actual displayed-project -> child-query boundary.
        // Raw project membership deliberately survives unavailable metadata.
        const ProjectContent = defineComponent({
            inheritAttrs: false,
            props: ['displayProjects'],
            setup(props) {
                return () => h(SidebarProjectsSection, {
                    projects: props.displayProjects, hasMore: false, collapsed: false,
                    expandedProjects: ['file-project'], activeThreadIds: [], activeDocumentIds: [],
                });
            },
        });
        wrapper = mount(SideBar, { global: { stubs: {
            SidebarSideNavContent: ProjectContent, SidebarSideNavContentCollapsed: true,
            SidebarSideMobileBottomNav: true, SidebarEntityModals: true, UModal: true,
            SidebarProjectRoot: true,
            SidebarProjectChild: { props: ['child'], template: '<span data-shortcut>{{ child.name }}</span>' },
            AppModal: true, ExplorerMoveDialog: true,
            SidebarCreateProjectModal: true, SidebarAddToProjectModal: true,
        } } });
        const child = () => wrapper!.find(view === 'explorer' ? '[role=treeitem] .tree-label' : '[data-shortcut]');
        // The first mount loads the real tree and takes over a second on a busy runner.
        await vi.waitFor(() => expect(child().text()).toBe('Saved project file'), { timeout: 5000 });
        await db.projects.update('file-project', { data: [{ kind: 'file', id: 'project-file', name: 'Project alias' }] });
        const expectedName = view === 'explorer' ? 'Saved project file' : 'Project alias';
        await vi.waitFor(() => expect(child().text()).toBe(expectedName));
        await db.file_meta.update(hash, { deleted: true });
        await vi.waitFor(() => expect(child().exists()).toBe(false));
        expect((await db.projects.get('file-project'))?.data).toEqual([{ kind: 'file', id: 'project-file', name: 'Project alias' }]);
        await db.file_meta.update(hash, { deleted: false });
        await vi.waitFor(() => expect(child().text()).toBe(expectedName));
    });

    it.each([false, true])('moves a supported document to Files Trash (SSR: %s)', async ssr => {
        const ssrAuth = testRuntimeConfig.value.public.ssrAuthEnabled;
        testRuntimeConfig.value.public.ssrAuthEnabled = ssr;
        try {
            setHookEngine(createTypedHookEngine(createHookEngine()));
            vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
        const id = `sidebar-trash-${crypto.randomUUID()}`;
            const db = setActiveWorkspaceDb(id);
            workspaces.push({ id, name: db.name });
            session.payload = { appAccessAllowed: true, workspaceItemCapability: 'v1', session: { authenticated: true, user: { id: 'owner' }, workspace: { id }, role: 'owner' } };
            const document = await createDocumentInDb(db, { title: 'Recoverable sidebar document' });
            wrapper = shallowMount(SideBar, { global: { stubs: {
                SidebarSideNavContent: Content, SidebarSideNavContentCollapsed: true,
                SidebarSideMobileBottomNav: true, SidebarEntityModals: true, UModal: true,
            } } });
            const view = wrapper.getComponent(Content);
            view.vm.$emit('update:sidebar-query', 'Recoverable');
            await vi.waitFor(() => expect(view.props('docs')).toHaveLength(1));
            view.vm.$emit('delete-document', { id: document.id, title: document.title });
            await nextTick();
            wrapper.getComponent({ name: 'SidebarEntityModals' }).vm.$emit('confirmDelete');
            await vi.waitFor(async () => {
                const saved = await db.posts.get(document.id);
                expect(saved?.deleted).toBe(false);
                expect(JSON.parse(saved!.meta as string)['or3.workspace-item'].trashed_at).toBeTypeOf('number');
            });
            await vi.waitFor(() => expect(view.props('docs')).toHaveLength(0));
        } finally { testRuntimeConfig.value.public.ssrAuthEnabled = ssrAuth; }
    });

    it('asks again before moving a chat with branches to Trash', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const id = crypto.randomUUID();
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const chat = await createThreadInDb(db, { title: 'Original' });
        const child = await createThreadInDb(db, { title: 'Branch', parent_thread_id: chat.id });
        wrapper = mount(SideBar, { global: { components: { SidebarEntityModals }, stubs: {
            SidebarSideNavContent: Content, SidebarSideNavContentCollapsed: true,
            SidebarSideMobileBottomNav: true, SidebarRenameEntityModal: true,
            AppModal: { props: ['open'], template: '<section v-if="open"><slot /><slot name="footer" /></section>' },
            UButton: { template: '<button><slot /></button>' },
        } } });
        wrapper.getComponent(Content).vm.$emit('delete-thread', chat);
        await nextTick();
        const dialog = wrapper.get('section');
        expect(dialog.text()).toContain('“Original” and its messages will be permanently deleted');
        const confirm = dialog.findAll('button').find(button => button.text() === 'Delete')!;
        await confirm.trigger('click');
        await vi.waitFor(() => expect(dialog.text()).toContain('“Original” has branches'));
        expect((await db.threads.get(chat.id))?.deleted).toBe(false);
        await confirm.trigger('click');
        await vi.waitFor(async () => expect((await db.threads.get(chat.id))?.deleted).toBe(true));
        expect((await db.threads.get(child.id))?.parent_thread_id).toBe(chat.id);
    });

    it('moves the selected chat into the project and dismisses a pending move on workspace switch', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const id = crypto.randomUUID();
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        session.payload = {
            appAccessAllowed: true,
            session: { authenticated: true, user: { id: 'owner' }, workspace: { id }, role: 'owner' },
        };
        const chat = await createThreadInDb(db, { title: 'Design review' });
        await db.projects.put({ id: 'design', name: 'Design', data: [], clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const AddDialog = defineComponent({
            props: { open: Boolean },
            emits: ['submit', 'update:selectedProjectId'],
            template: '<div />',
        });
        wrapper = shallowMount(SideBar, { global: { stubs: {
            SidebarSideNavContent: Content, SidebarSideNavContentCollapsed: true,
            SidebarSideMobileBottomNav: true, SidebarEntityModals: true, SidebarAddToProjectModal: AddDialog,
        } } });
        const view = wrapper.getComponent(Content);
        view.vm.$emit('add-thread-to-project', chat);
        await vi.waitFor(() => expect(wrapper!.getComponent(AddDialog).props('open')).toBe(true));
        const dialog = wrapper.getComponent(AddDialog);
        dialog.vm.$emit('update:selectedProjectId', 'design');
        dialog.vm.$emit('submit');
        await vi.waitFor(async () => expect((await db.threads.get(chat.id))?.project_id).toBe('design'));
        await vi.waitFor(() => expect(dialog.props('open')).toBe(false));

        view.vm.$emit('add-thread-to-project', chat);
        await nextTick();
        expect(dialog.props('open')).toBe(true);
        const otherId = crypto.randomUUID();
        const other = setActiveWorkspaceDb(otherId);
        workspaces.push({ id: otherId, name: other.name });
        await vi.waitFor(() => expect(dialog.props('open')).toBe(false));
    });

    it('replaces lists and search results immediately when the active workspace switches', async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const idA = `sidebar-isolation-a-${crypto.randomUUID()}`;
        const idB = `sidebar-isolation-b-${crypto.randomUUID()}`;
        const dbA = setActiveWorkspaceDb(idA);
        await createDocumentInDb(dbA, { title: 'Workspace A private title' });
        const dbB = setActiveWorkspaceDb(idB);
        await createDocumentInDb(dbB, { title: 'Travel itinerary' });
        workspaces.push({ id: idA, name: dbA.name }, { id: idB, name: dbB.name });
        setActiveWorkspaceDb(idA);
        wrapper = shallowMount(SideBar, {
            global: { stubs: {
                SidebarSideNavContent: Content, SidebarSideNavContentCollapsed: true,
                SidebarSideMobileBottomNav: true, SidebarEntityModals: true, UModal: true,
            } },
        });
        const view = wrapper.getComponent(Content);
        view.vm.$emit('update:sidebar-query', 'private');
        await vi.waitFor(() => expect(view.props('docs').map((doc: { title: string }) => doc.title)).toEqual(['Workspace A private title']));
        await vi.waitFor(() => expect(view.props('displayDocuments').map((doc: { title: string }) => doc.title)).toEqual(['Workspace A private title']));
        setActiveWorkspaceDb(idB);
        await vi.waitFor(() => expect(view.props('docs').map((doc: { title: string }) => doc.title)).toEqual(['Travel itinerary']));
        await vi.waitFor(() => expect(view.props('displayDocuments')).toEqual([]));
        view.vm.$emit('update:sidebar-query', 'itinerary');
        await vi.waitFor(() => expect(view.props('displayDocuments').map((doc: { title: string }) => doc.title)).toEqual(['Travel itinerary']));
    });

    // A rename supplies no editor snapshot, so an edit that lands while the update
    // hooks run is rejected rather than overwritten.
    // Failure cases: the rename overwrites the newer edit; the user is given no
    // explanation and the typed title is lost; the rejection goes unhandled;
    // retrying against the current document does not succeed.
    it('keeps the rename open and explains it when the document changed meanwhile, then saves on retry', async () => {
        const toastAdd = vi.fn();
        const toastSpy = vi.spyOn(nuxtImports, 'useToast').mockReturnValue({ add: toastAdd } as never);
        try {
            const hooks = createTypedHookEngine(createHookEngine());
            setHookEngine(hooks);
            const id = `sidebar-rename-${crypto.randomUUID()}`;
            const db = setActiveWorkspaceDb(id);
            workspaces.push({ id, name: db.name });
            const document = await createDocumentInDb(db, { title: 'Original title' });
            wrapper = shallowMount(SideBar, { global: { stubs: {
                SidebarSideNavContent: Content, SidebarSideNavContentCollapsed: true,
                SidebarSideMobileBottomNav: true, SidebarEntityModals: Modals, UModal: true,
            } } });
            const view = wrapper.getComponent(Content);
            view.vm.$emit('update:sidebar-query', 'Original');
            await vi.waitFor(() => expect(view.props('docs')).toHaveLength(1));
            expect(wrapper.findComponent(Modals).exists()).toBe(false);
            view.vm.$emit('rename-document', { id: document.id, title: document.title, postType: 'doc' });
            await vi.waitFor(() => expect(wrapper?.findComponent(Modals).exists()).toBe(true));
            const modals = wrapper.getComponent(Modals);
            await vi.waitFor(() => expect(modals.props('showRenameModal')).toBe(true));
            modals.vm.$emit('update:renameTitle', 'Renamed in sidebar');

            // Hold the rename inside its update hooks while another writer edits the document.
            let resume!: () => void;
            let entered!: () => void;
            const reached = new Promise<void>((resolve) => { entered = resolve; });
            const gate = new Promise<void>((resolve) => { resume = resolve; });
            const barrier = async () => { entered(); await gate; };
            hooks.addAction('db.documents.update:action:before', barrier);
            modals.vm.$emit('saveRename');
            await reached;
            const newerContent = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Newer work' }] }] });
            await db.posts.update(document.id, { content: newerContent, clock: 99 });
            resume();

            await vi.waitFor(() => expect(toastAdd).toHaveBeenCalledWith(expect.objectContaining({ title: 'Document: rename not saved' })));
            expect(modals.props('showRenameModal')).toBe(true);
            expect(modals.props('renameTitle')).toBe('Renamed in sidebar');
            expect(await db.posts.get(document.id)).toMatchObject({ title: 'Original title', content: newerContent });

            // Retrying now renames the current document and keeps the newer edit.
            hooks.removeAction('db.documents.update:action:before', barrier);
            modals.vm.$emit('saveRename');
            await vi.waitFor(async () => expect((await db.posts.get(document.id))?.title).toBe('Renamed in sidebar'));
            expect((await db.posts.get(document.id))?.content).toBe(newerContent);
            await vi.waitFor(() => expect(modals.props('showRenameModal')).toBe(false));
        } finally {
            toastSpy.mockRestore();
        }
    });
});

it('defers hidden sidebar queries until the drawer opens during hydration', async () => {
    setHookEngine(createTypedHookEngine(createHookEngine()));
    const id = `sidebar-hidden-${crypto.randomUUID()}`;
    const db = setActiveWorkspaceDb(id);
    await db.open();
    workspaces.push({ id, name: db.name });
    await db.projects.put({ id: 'design', name: 'Design', data: [], clock: 1, created_at: 1, updated_at: 1, deleted: false });
    const visible = ref(false);
    const read = vi.fn(row => row);
    db.projects.hook('reading', read);
    try {
        wrapper = shallowMount(SideBar, { global: { provide: { 'or3:sidebar-visible': visible },
            stubs: { SidebarSideNavContent: Content, SidebarSideNavContentCollapsed: true,
                SidebarSideMobileBottomNav: true, SidebarEntityModals: true, UModal: true } } });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(read).not.toHaveBeenCalled();
        visible.value = true;
        await vi.waitFor(() => expect(read).toHaveBeenCalled(), { timeout: 500 });
    } finally {
        db.projects.hook('reading').unsubscribe(read);
    }
});
