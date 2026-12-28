import { flushPromises, mount } from '@vue/test-utils';
import { computed, createSSRApp, h, nextTick, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { expect, it, vi } from 'vitest';
import { provideToolCardFrameBudget, useToolCardFrameBudget } from '~/composables/chat/tool-card-frame-budget';
import type { WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';
import WorkspaceChatHome from '../WorkspaceChatHome.vue';
import GeneratedHomeWidget from '../GeneratedHomeWidget.vue';
import { updateMemory } from '../widget-memory';
import { widgetRendererDocument } from '~~/shared/workspace-chat-home/frame';
import { initialWidgetHeight } from '../widget-layout';

const blocks = Array.from({ length: 9 }, (_, index) => ({
    kind: 'generated' as const, title: 'Tile ' + index, id: crypto.randomUUID(), assetId: crypto.randomUUID(), fields: [],
}));
const layout: WorkspaceHomeLayout = { version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks }] }] };
const active = ref(true);
const visible = ref(false);
const session = ref({
    session: { role: 'owner', workspace: { id: 'ws' }, user: { id: 'alice' } },
    workspaceHome: {
        layout, revision: 1, designScope: { userId: 'alice', workspaceId: 'ws', revision: 1 },
        designs: Object.fromEntries(blocks.map(block => [block.assetId, '<button data-check="done">Task</button>'])),
    },
});
const theme = ref('light');
const shownBefore = ref<unknown>(null);
const singleAvailable = ref(true);
const showList = ref(false);
vi.mock('#imports', () => ({ useNuxtApp: () => ({ $theme: { current: theme } }), useCookie: () => shownBefore }));
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data: session }) }));
vi.mock('~/composables/core/useCachedViewActivity', () => ({ useCachedViewActivity: () => active }));
vi.mock('~/composables/plugins/useChatHomeWidgets', () => ({
    useChatHomeWidgets: () => computed(() => [
        { pluginId: 'example.clock', id: 'clock', component: () => h('span', 'Clock running') },
        ...showList.value ? [{
            pluginId: 'or3-agents', id: 'agents', available: singleAvailable.value,
            component: (props: { preview: boolean; editing?: boolean }) =>
                h('span', props.preview ? 'Sample' : props.editing ? 'Names only' : 'Messages'),
        }] : [],
        {
            pluginId: 'or3-agents', id: 'single-agent', available: singleAvailable.value,
            component: (props: { preview: boolean; editing?: boolean }) =>
                h('span', props.preview ? 'Sample' : props.editing ? 'Picker' : 'Chat'),
        },
    ]),
    useChatHomeWidgetSourcesReady: () => ref(true),
    chatHomeWidgetSettings: () => ({}),
}));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => ref('') }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ref({}) }));
vi.mock('../../ChatEmptyStateMedia.vue', () => ({ default: { template: '<div />' } }));
vi.mock('../../ChatEmptyStateColorMedia.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@vueuse/core', async original => ({
    ...await original<typeof import('@vueuse/core')>(), useElementVisibility: () => visible,
}));

function stubPorts() {
    const ports: { postMessage: ReturnType<typeof vi.fn>; onmessage(event: { data: unknown }): void }[] = [];
    vi.stubGlobal('MessageChannel', class {
        port1 = { postMessage: vi.fn(), close: vi.fn(), onmessage: (_event: { data: unknown }) => {} };
        port2 = { close: vi.fn() };
        constructor() { ports.push(this.port1); }
    });
    return ports;
}

const createHome = () => mount({
    components: { WorkspaceChatHome },
    setup() { provideToolCardFrameBudget(); return { layout, width: ref(780) }; },
    template: '<WorkspaceChatHome :layout="layout" :canvas-width="width"/>',
}, { global: { stubs: { UButton: true, UPopover: true, UIcon: true, NuxtErrorBoundary: true } } });

it('starts nine sandboxed display frames when the widget chunk resolves and connects on load without opening IndexedDB', async () => {
    const original = session.value.workspaceHome;
    const html = '<p data-date></p><span data-field="title"></span>';
    session.value.workspaceHome = { ...original, designs: Object.fromEntries(blocks.map(block => [block.assetId, html])) };
    const open = vi.spyOn(indexedDB, 'open');
    const transactions = vi.spyOn(IDBDatabase.prototype, 'transaction');
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    const ports = stubPorts();
    const navigate = vi.spyOn(HTMLIFrameElement.prototype, 'srcdoc', 'set')
        .mockImplementation(function (this: HTMLIFrameElement, value) {
            if (!this.parentElement && this.getAttribute('sandbox') === 'allow-scripts'
                && this.getAttribute('referrerpolicy') === 'no-referrer') this.setAttribute('srcdoc', value);
        });
    const wrapper = createHome();
    await flushPromises();
    const roots = observe.mock.calls.flatMap(([target], index) =>
        target === document.documentElement ? [observe.mock.contexts[index]] : []);
    try {
        const frames = wrapper.findAll('iframe');
        expect(frames).toHaveLength(9);
        expect(navigate).toHaveBeenCalledTimes(9);
        expect(roots).toHaveLength(1);
        for (const [index, frame] of frames.entries()) {
            const port = ports[index]!;
            expect(frame.element.srcdoc).toBe(widgetRendererDocument());
            expect(port.postMessage).not.toHaveBeenCalled();
            frame.element.dispatchEvent(new Event('load'));
            expect(port.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html, state: {} }));
            expect(frame.element.style.visibility).toBe('hidden');
            port.onmessage({ data: { keys: [], height: 112 } });
        }
        await nextTick();
        expect(wrapper.findAll('[data-widget-ready="true"]')).toHaveLength(9);
        expect(open).not.toHaveBeenCalled();
        expect(transactions).not.toHaveBeenCalled();
        expect(disconnect.mock.contexts).not.toContain(roots[0]);
    } finally {
        wrapper.unmount();
        session.value.workspaceHome = original;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
    expect(disconnect.mock.contexts.filter(observer => observer === roots[0])).toHaveLength(1);
});

it.each(['alice', ''])('hydrates the existing shell without warnings for session "%s"', async userId => {
    const original = session.value.workspaceHome;
    session.value.workspaceHome = { ...original, designs: { [blocks[0]!.assetId]: '<p>Welcome</p>' } };
    session.value.session.user.id = userId;
    const ports = stubPorts();
    const warnings = vi.spyOn(console, 'warn');
    const errors = vi.spyOn(console, 'error');
    const create = () => createSSRApp({
        setup() {
            provideToolCardFrameBudget();
            return () => h(GeneratedHomeWidget, { block: blocks[0]!, inGrid: true });
        },
    }).component('UButton', { template: '<button />' }).component('UPopover', { template: '<div />' });
    const host = document.createElement('div');
    const client = create();
    try {
        host.innerHTML = await renderToString(create());
        const initial = host.querySelector('iframe');
        expect(!!initial).toBe(!!userId);
        expect(host.querySelector('[srcdoc]')).toBeNull();
        expect(ports).toHaveLength(0);
        client.mount(host);
        expect(host.querySelector('iframe')).toBe(initial);
        expect(ports).toHaveLength(userId ? 1 : 0);
        if (initial) expect(initial.srcdoc).toBe(widgetRendererDocument());
        await nextTick();
        expect(warnings).not.toHaveBeenCalled();
        expect(errors).not.toHaveBeenCalled();
    } finally {
        client.unmount();
        session.value.workspaceHome = original;
        session.value.session.user.id = 'alice';
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

it('sends display tiles immediately while batching just the two control tiles in a mixed grid', async () => {
    const original = session.value.workspaceHome;
    const markup = ['<button data-check="task">Done</button>', '<button data-timer="timer" data-minutes="n">Start</button>'];
    session.value.workspaceHome = {
        ...original, designs: Object.fromEntries(blocks.map((block, i) => [block.assetId, markup[i] ?? '<p>Display</p>'])),
    };
    const reads = vi.spyOn(IDBObjectStore.prototype, 'get');
    const ports = stubPorts();
    const wrapper = createHome();
    await flushPromises();
    try {
        for (const frame of wrapper.findAll('iframe')) frame.element.dispatchEvent(new Event('load'));
        expect(ports.map(port => port.postMessage.mock.calls.length)).toEqual([0, 0, 1, 1, 1, 1, 1, 1, 1]);
        await vi.waitFor(() => expect(ports.every(port => port.postMessage.mock.calls.length === 1)).toBe(true));
        expect(reads.mock.calls).toEqual(blocks.slice(0, 2).map(block => [JSON.stringify(['alice', 'ws', block.id])]));
        expect(new Set(reads.mock.contexts.map(store => (store as IDBObjectStore).transaction)).size).toBe(1);
    } finally {
        wrapper.unmount();
        session.value.workspaceHome = original;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

it('reserves the phone widget slot during a peek without mounting the plugin', async () => {
    const mixed: WorkspaceHomeLayout = { version: 1, rows: [
        { id: 'r', columns: 1, cells: [{ id: 'c', span: 1, blocks: [
            { id: 'clock', kind: 'widget', pluginId: 'example.clock', widgetId: 'clock' },
            { id: 'my-chat', kind: 'action', actionId: 'start-chat', label: 'My shortcut' },
        ] }] },
    ] };
    const wrapper = mount(WorkspaceChatHome, {
        props: { layout: mixed, phone: true, owner: true, canvasWidth: 390 },
        global: { stubs: {
            UButton: { template: '<button><slot /></button>' }, UIcon: true,
            NuxtErrorBoundary: { template: '<slot />' },
        } },
    });
    try {
        const shortcut = wrapper.get('[data-block="my-chat"]').element;
        const slot = wrapper.get('[data-block="clock"]').element;
        expect(slot.textContent).toContain('Clock running');
        active.value = false;
        await nextTick();
        expect(wrapper.get('[data-block="clock"]').element).toBe(slot);
        expect(wrapper.get('.workspace-chat-home-widget').text()).toBe('');
        expect(wrapper.get('[data-block="my-chat"]').text()).toContain('My shortcut');
        active.value = true;
        await nextTick();
        expect(slot.textContent).toContain('Clock running');
        expect(wrapper.get('[data-block="my-chat"]').element).toBe(shortcut);
        expect(wrapper.get('[data-block="clock"]').element).toBe(slot);
    } finally {
        wrapper.unmount();
        active.value = true;
    }
});

it('waits for an active pane and keeps previews lazy until visible', async () => {
    active.value = false;
    const ports = stubPorts();
    const live = mount(GeneratedHomeWidget, { props: { block: blocks[0]!, html: '<p>Home</p>' } });
    const preview = mount(GeneratedHomeWidget, { props: { block: blocks[1]!, html: '<p>Draft</p>', preview: true } });
    try {
        expect(ports).toHaveLength(0);
        active.value = true;
        await nextTick();
        expect(live.find('iframe').exists()).toBe(true);
        expect(preview.find('iframe').exists()).toBe(false);
        visible.value = true;
        await nextTick();
        expect(preview.find('iframe').exists()).toBe(true);
        expect(ports).toHaveLength(2);
    } finally {
        live.unmount();
        preview.unmount();
        active.value = true;
        visible.value = false;
        vi.unstubAllGlobals();
    }
});

it('releases a preloaded Home frame for a visible card and reconnects when the slot returns', async () => {
    const ports = stubPorts();
    let budget!: NonNullable<ReturnType<typeof useToolCardFrameBudget>>;
    const other = Symbol();
    const wrapper = mount({
        setup() {
            provideToolCardFrameBudget();
            return () => h({
                setup() {
                    budget = useToolCardFrameBudget()!;
                    for (let i = 0; i < 11; i++) budget.acquire(Symbol(), vi.fn(), true, vi.fn());
                    return () => h(GeneratedHomeWidget, { block: blocks[0]!, html: '<p>Warm</p>' });
                },
            });
        },
    });
    try {
        const first = wrapper.get('iframe').element;
        expect(budget.acquire(other, vi.fn(), true, vi.fn())).toBe(true);
        await nextTick();
        expect(wrapper.find('iframe').exists()).toBe(false);
        first.dispatchEvent(new Event('load'));
        expect(ports[0]!.postMessage).not.toHaveBeenCalled();
        budget.release(other);
        await Promise.resolve();
        await nextTick();
        expect(wrapper.get('iframe').element).not.toBe(first);
        expect(ports).toHaveLength(2);
    } finally {
        wrapper.unmount();
        vi.unstubAllGlobals();
    }
});

it('waits for fetched HTML before reading only real controls and discards a superseded design', async () => {
    const block = { ...blocks[0]!, id: crypto.randomUUID(), assetId: crypto.randomUUID() };
    const key = JSON.stringify(['alice', 'ws', block.id]);
    await updateMemory(key, { key: 'focus', value: 1234 });
    const reads = vi.spyOn(IDBObjectStore.prototype, 'get');
    const design = Promise.withResolvers<string>();
    const stale = Promise.withResolvers<string>();
    vi.stubGlobal('$fetch', vi.fn().mockReturnValueOnce(design.promise).mockReturnValueOnce(stale.promise));
    const ports = stubPorts();
    const wrapper = mount(GeneratedHomeWidget, { props: { block } });
    try {
        await wrapper.get('iframe').trigger('load');
        expect(reads).not.toHaveBeenCalled();
        const html = '<BUTTON title="x > y" DATA-TIMER="focus" data-minutes="length">Start</BUTTON>';
        design.resolve(html);
        await vi.waitFor(() => expect(ports[0]!.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ html, state: { focus: 1234 } })));
        expect(reads.mock.calls).toEqual([[key]]);
        await wrapper.setProps({ block: { ...block, assetId: crypto.randomUUID() } });
        await wrapper.get('iframe').trigger('load');
        await wrapper.setProps({ html: '<p>New design</p>' });
        await wrapper.get('iframe').trigger('load');
        stale.resolve(html);
        await vi.waitFor(() => expect(ports[2]!.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ html: '<p>New design</p>', state: {} })));
        expect(ports[1]!.postMessage).not.toHaveBeenCalled();
        expect(reads.mock.calls).toEqual([[key]]);
    } finally {
        wrapper.unmount();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

it('reserves the same height while waiting for the session and the first frame measurement', async () => {
    session.value.session.user.id = '';
    stubPorts();
    const wrapper = mount(GeneratedHomeWidget, { props: { block: blocks[0]!, inGrid: true } });
    try {
        expect(wrapper.find('iframe').exists()).toBe(false);
        expect(wrapper.get('[aria-busy="true"] > div').attributes('style')).toContain(initialWidgetHeight + 'px');
        expect(wrapper.get('[data-widget-loading]').attributes('style')).toContain('min-height: 0');
        session.value.session.user.id = 'alice';
        await nextTick();
        expect(wrapper.get('iframe').element.style.height).toBe(initialWidgetHeight + 'px');
        expect(wrapper.find('[data-widget-loading]').exists()).toBe(true);
    } finally {
        wrapper.unmount();
        session.value.session.user.id = 'alice';
        vi.unstubAllGlobals();
    }
});

it('shows nine skeletons at mount and renders and reflows all nine without network navigation', async () => {
    const key = JSON.stringify(['alice', 'ws', blocks[0]!.id]);
    await updateMemory(key, { key: 'done', value: true });
    // Dexie binds db.transaction when it opens. Inspect the actual transaction
    // behind every get, including when a previous test already opened the DB.
    const reads = vi.spyOn(IDBObjectStore.prototype, 'get');
    const navigate = vi.spyOn(HTMLIFrameElement.prototype, 'srcdoc', 'set');
    const network = vi.spyOn(HTMLIFrameElement.prototype, 'src', 'set');
    const widths = vi.spyOn(HTMLIFrameElement.prototype, 'clientWidth', 'get').mockReturnValue(320);
    // The test wrapper is detached. jsdom does not resolve its CSS cascade.
    const compute = globalThis.getComputedStyle;
    const styles = vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(element =>
        element instanceof HTMLIFrameElement ? element.style : compute(element));
    const colorReads = () => styles.mock.calls.filter(([element]) => element instanceof HTMLIFrameElement);
    const ports = stubPorts();
    const resizes = new Map<Element, (width: number) => void>();
    vi.stubGlobal('ResizeObserver', class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
            resizes.set(target, width => this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this));
        }
        unobserve(target: Element) { resizes.delete(target); }
        disconnect() {}
    });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('$fetch', vi.fn());
    let wrapper = createHome();
    await flushPromises();
    try {
        expect(wrapper.findAll('[data-widget-loading="true"]')).toHaveLength(9);
        expect(wrapper.get<HTMLElement>('[data-kind="generated"]').element.style.gridRow).toBe('1 / span 3');
        expect(widths).toHaveBeenCalledTimes(9);
        expect(navigate).toHaveBeenCalledTimes(9);
        expect(navigate.mock.invocationCallOrder.at(-1)).toBeLessThan(widths.mock.invocationCallOrder[0]!);
        expect(colorReads()).toHaveLength(1);
        expect(network).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect($fetch).not.toHaveBeenCalled();
        const frames = wrapper.findAll('iframe');
        for (const { element } of frames) {
            expect(element.getAttribute('sandbox')).toBe('allow-scripts');
            expect(element.getAttribute('referrerpolicy')).toBe('no-referrer');
            expect(element.getAttribute('src')).toBeNull();
            expect(element.srcdoc).toBe(widgetRendererDocument());
            expect(element.style.height).toBe(initialWidgetHeight + 'px');
        }
        await Promise.all(frames.map(frame => frame.trigger('load')));
        await vi.waitFor(() => expect(ports.filter(port => port.postMessage.mock.calls.length)).toHaveLength(9));
        expect(reads.mock.calls).toEqual(blocks.map(block => [JSON.stringify(['alice', 'ws', block.id])]));
        expect(new Set(reads.mock.contexts.map(store => (store as IDBObjectStore).transaction)).size).toBe(1);
        expect(ports[0]!.postMessage).toHaveBeenCalledWith(expect.objectContaining({ state: { done: true }, values: {}, fields: [], width: 320 }));
        expect(widths).toHaveBeenCalledTimes(9);
        expect(colorReads()).toHaveLength(1);
        for (const port of ports) port.onmessage({ data: { keys: ['done'], height: 174 } });
        await nextTick();
        expect(wrapper.find('[data-widget-loading]').exists()).toBe(false);
        expect(wrapper.findAll('[data-widget-ready="true"]')).toHaveLength(9);
        const resize = resizes.get(frames[1]!.element)!;
        resize(247.25);
        resize(0);
        resize(247);
        expect(ports[1]!.postMessage).toHaveBeenLastCalledWith({ width: 247 });
        expect(ports[1]!.postMessage).toHaveBeenCalledTimes(2);
        expect(widths).toHaveBeenCalledTimes(9);
        frames[0]!.element.style.colorScheme = 'dark';
        frames[0]!.element.style.setProperty('--md-primary', 'red');
        theme.value = 'dark';
        await nextTick();
        expect(colorReads()).toHaveLength(3);
        expect(ports[0]!.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ primary: 'red', scheme: 'dark' }));
        expect(ports[1]!.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ primary: '' }));
        document.documentElement.classList.add('test-theme');
        await new Promise(requestAnimationFrame);
        expect(colorReads()).toHaveLength(3);
        document.documentElement.style.setProperty('--md-primary', 'blue');
        await Promise.resolve();
        await new Promise(requestAnimationFrame);
        expect(colorReads()).toHaveLength(5);
        (wrapper.vm as unknown as { width: number }).width = 400;
        active.value = false;
        await nextTick();
        active.value = true;
        await nextTick();
        await frames[0]!.trigger('load');
        expect(navigate).toHaveBeenCalledTimes(9);
        expect(wrapper.get('iframe').element).toBe(frames[0]!.element);
        wrapper.unmount();
        wrapper = createHome();
        await flushPromises();
        expect(wrapper.get('iframe').element.style.height).toBe('174px');
        widths.mockReturnValue(480);
        wrapper.unmount();
        wrapper = createHome();
        await flushPromises();
        expect(wrapper.get('iframe').element.style.height).toBe(initialWidgetHeight + 'px');
    } finally {
        wrapper.unmount();
        document.documentElement.classList.remove('test-theme');
        document.documentElement.style.removeProperty('--md-primary');
        theme.value = 'light';
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

it('keeps a place for agents only where they were shown last time', () => {
    const agents = { kind: 'widget' as const, id: 'agents', pluginId: 'or3-agents', widgetId: 'agents' };
    const withAgents: WorkspaceHomeLayout = { version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: [agents] }] }] };
    const places = (before: unknown) => {
        shownBefore.value = before;
        const wrapper = mount(WorkspaceChatHome, { props: { layout: withAgents }, global: { stubs: { UIcon: true, WidgetSkeleton: { template: '<i data-skeleton />' } } } });
        const found = wrapper.findAll('[data-skeleton]').length;
        wrapper.unmount();
        return found;
    };
    expect([places(null), places(1)]).toEqual([0, 1]);
});

it('shows personal identities only on an active owner edit canvas and only allows Single agent controls', async () => {
    showList.value = true;
    const layout: WorkspaceHomeLayout = { version: 1, rows: [{ id: 'row', columns: 1, cells: [
        { id: 'cell', span: 1, blocks: [
            { id: 'one', kind: 'widget', pluginId: 'or3-agents', widgetId: 'single-agent' },
            { id: 'two', kind: 'widget', pluginId: 'example.clock', widgetId: 'clock' },
            { id: 'list', kind: 'widget', pluginId: 'or3-agents', widgetId: 'agents' },
        ] },
    ] }] };
    const wrapper = mount(WorkspaceChatHome, {
        props: { layout, owner: true, editing: true },
        global: { stubs: { UIcon: true, NuxtErrorBoundary: { template: '<slot />' } } },
    });
    try {
        const tile = () => wrapper.get('[data-block="one"]');
        const list = () => wrapper.get('[data-block="list"]');
        expect(list().get('[inert]').text()).toBe('Names only');
        expect(list().find('.with-control').exists()).toBe(false);
        expect(tile().get('.with-control').text()).toBe('Picker');
        expect(tile().find('[inert]').exists()).toBe(false);
        expect(tile().find('.tile-hit').exists()).toBe(true);
        expect(wrapper.get('[data-block="two"] [inert]').text()).toBe('Clock running');
        await wrapper.setProps({ owner: false });
        expect(tile().get('[inert]').text()).toBe('Sample');
        expect(list().get('[inert]').text()).toBe('Sample');
        await wrapper.setProps({ owner: true, preview: true });
        expect(tile().get('[inert]').text()).toBe('Sample');
        expect(list().get('[inert]').text()).toBe('Sample');
        singleAvailable.value = false;
        await wrapper.setProps({ preview: false });
        expect(tile().get('[inert]').text()).toBe('Sample');
        expect(list().get('[inert]').text()).toBe('Sample');
        singleAvailable.value = true;
        await wrapper.setProps({ editing: false });
        expect(tile().text()).toBe('Chat');
        expect(list().text()).toBe('Messages');
        expect(tile().find('.with-control').exists()).toBe(false);
    } finally {
        showList.value = false;
        singleAvailable.value = true;
        wrapper.unmount();
    }
});
