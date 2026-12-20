import { mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import GeneratedHomeWidget from '../GeneratedHomeWidget.vue';
import { projectedSource } from '~/utils/chat/widget-authoring';
import { generatedBlock } from '~~/shared/workspace-chat-home/generated';
import { widgetRendererDocument } from '~~/shared/workspace-chat-home/frame';

vi.mock('#imports', () => ({ useNuxtApp: () => ({ $theme: { current: ref('light') } }) }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({
        data: ref({ session: { role: 'owner', workspace: { id: 'ws' }, user: { id: 'user' } } }),
    }),
}));
const active = ref(true);
vi.mock('~/composables/core/useCachedViewActivity', () => ({ useCachedViewActivity: () => active }));
vi.mock('@vueuse/core', async original => ({
    ...await original<typeof import('@vueuse/core')>(), useElementVisibility: () => ref(true),
}));

it.each([true, false])('confirms approved links and clears them on disconnect (mobile=%s)', async mobile => {
    vi.stubGlobal('matchMedia', () => ({ matches: mobile, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const send = vi.fn();
    const port = { postMessage: send, close: vi.fn(), onmessage: (_e: { data: unknown }) => {} };
    vi.stubGlobal('MessageChannel', class { port1 = port; port2 = { close: vi.fn() }; });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const values = { ':price': [17], ':page': ['https://example.org/story', 'https://example.org/other'] };
    const fetch = vi.fn().mockResolvedValue({ rows: [], values });
    vi.stubGlobal('$fetch', fetch);
    const html = '<a data-href="page" data-bind="price"></a>';
    const design = { html, title: 'Quote', fields: [], source: { format: 'json' as const, url: 'https://example.org/prices' } };
    const block = generatedBlock.parse({ kind: 'generated', title: design.title, fields: [], source: projectedSource(design),
        assetId: crypto.randomUUID(), id: crypto.randomUUID() });
    const wrapper = mount(GeneratedHomeWidget, {
        props: { block, html, preview: true, previewWorkspaceId: 'ws' },
        global: { stubs: {
            UButton: { props: ['to'], template: '<a v-if="to" :href="to"><slot /></a><button v-else><slot /></button>' },
            UPopover: true, UIcon: true,
            UModal: { template: '<section data-modal><slot name="content" /></section>' },
            USlideover: { template: '<section data-sheet><slot name="content" /></section>' },
        } },
    });
    try {
        const sandbox = wrapper.get('iframe').element;
        await vi.waitFor(() => expect(sandbox.srcdoc).toBe(widgetRendererDocument()));
        expect(sandbox.getAttribute('src')).toBeNull();
        expect(sandbox.getAttribute('sandbox')).toBe('allow-scripts');
        expect(sandbox.getAttribute('referrerpolicy')).toBe('no-referrer');
        expect(sandbox.srcdoc).toContain('<head><meta http-equiv="Content-Security-Policy"');
        expect(sandbox.srcdoc).not.toContain(html);
        await wrapper.get('iframe').trigger('load');
        await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ html })));
        port.onmessage({ data: { keys: [] } });
        port.onmessage({ data: { height: 42 } });
        await vi.waitFor(() => expect(wrapper.text()).toContain('Allow once'));
        expect(fetch).not.toHaveBeenCalled();
        await wrapper.get('button').trigger('click');
        await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ values }));
        expect(fetch).toHaveBeenCalledWith('/api/workspaces/home-source', expect.objectContaining({
            body: expect.objectContaining({ source: { ...design.source, bindings: [{ path: 'page', link: true }, { path: 'price' }] } }),
        }));
        port.onmessage({ data: { link: 'https://other.example.org/' } });
        await nextTick();
        expect(wrapper.find('a').exists()).toBe(false);
        port.onmessage({ data: { link: 'https://example.org/story' } });
        await nextTick();
        const surface = wrapper.get(mobile ? '[data-sheet]' : '[data-modal]');
        expect(surface.text()).toContain('Open external link?');
        expect(surface.text()).toContain('example.org');
        port.onmessage({ data: { link: 'https://example.org/other' } });
        await nextTick();
        expect(wrapper.get('a').attributes('target')).toBe('_blank');
        expect(wrapper.get('a').attributes('href')).toBe('https://example.org/story');
        expect(wrapper.get('a').attributes('rel')).toBe('noopener noreferrer');
        const frame = wrapper.get('iframe').element;
        active.value = false;
        await nextTick();
        expect(wrapper.find('a').exists()).toBe(false);
        active.value = true;
        await nextTick();
        expect(wrapper.get('iframe').element).toBe(frame);
        expect(frame.style.height).toBe('42px');
        expect(port.close).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(1);
        // A markup-only replacement keeps the approved source subscription.
        const replacement = '<article>' + html + '</article>';
        await wrapper.setProps({ html: replacement, block: { ...block, assetId: crypto.randomUUID() } });
        send.mockClear();
        await wrapper.get('iframe').trigger('load');
        await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ html: replacement })));
        port.onmessage({ data: { keys: [] } });
        // Replay cached values before the first height report.
        await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ state: {}, values }));
        port.onmessage({ data: { height: 42 } });
        expect(fetch).toHaveBeenCalledTimes(1);
        send.mockClear();
        await wrapper.get('button').trigger('click');
        await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ values: {} }));
    } finally {
        wrapper.unmount();
        vi.unstubAllGlobals();
    }
});

it('connects even when srcdoc finishes loading synchronously and sends only cloned field data', async () => {
    const send = vi.fn();
    vi.stubGlobal('MessageChannel', class {
        port1 = { postMessage: send, close: vi.fn() };
        port2 = { close: vi.fn() };
    });
    const setDocument = vi.spyOn(HTMLIFrameElement.prototype, 'srcdoc', 'set')
        .mockImplementation(function (this: HTMLIFrameElement, value) {
            this.setAttribute('srcdoc', value);
            this.dispatchEvent(new Event('load'));
        });
    const block = generatedBlock.parse({
        kind: 'generated', title: 'Title', assetId: crypto.randomUUID(), id: crypto.randomUUID(),
        fields: [{ key: 'label', label: 'Label', type: 'text', value: 'Private text' }],
    });
    const html = '<span data-field="label"></span>';
    const wrapper = mount(GeneratedHomeWidget, { props: { block, html, preview: true } });
    try {
        expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html, fields: block.fields }));
        expect(send.mock.calls[0]![0].fields).not.toBe(block.fields);
        expect(setDocument).toHaveBeenCalledExactlyOnceWith(widgetRendererDocument());
        expect(wrapper.get('iframe').element.srcdoc).not.toContain('Private text');
    } finally {
        wrapper.unmount();
        setDocument.mockRestore();
        vi.unstubAllGlobals();
    }
});

it('syncs saved controls and resets across open Home frames, with a single grid scroll area', async () => {
    const { updateMemory } = await import('../widget-memory');
    const ports: { postMessage: ReturnType<typeof vi.fn>; onmessage: (event: { data: unknown }) => void }[] = [];
    vi.stubGlobal('MessageChannel', class {
        port1 = { postMessage: vi.fn(), close: vi.fn(), onmessage: (_e: { data: unknown }) => {} };
        port2 = { close: vi.fn() };
        constructor() { ports.push(this.port1); }
    });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const block = generatedBlock.parse({ kind: 'generated', title: 'Checklist', fields: [],
        assetId: crypto.randomUUID(), id: crypto.randomUUID() });
    const html = '<button data-check="task">Task</button>';
    const frames = [true, true, false].map(inGrid => mount(GeneratedHomeWidget, {
        props: { block, html, inGrid, preview: !inGrid, previewWorkspaceId: 'ws' },
        global: { stubs: { UButton: { template: '<button><slot/></button>' }, UPopover: true } },
    }));
    try {
        for (const wrapper of frames) await wrapper.get('iframe').trigger('load');
        await vi.waitFor(() => expect(ports).toHaveLength(3));
        for (const port of ports) {
            port.onmessage({ data: { keys: ['task'] } });
            port.onmessage({ data: { height: 720 } });
        }
        await vi.waitFor(() => expect(ports[1]!.postMessage).toHaveBeenCalledWith({ state: {} }));
        expect(frames[0]!.get('iframe').element.style.height).toBe('720px');
        expect(frames[2]!.get('iframe').element.style.height).toBe('480px');
        await frames[2]!.get('button').trigger('click');
        expect(frames[2]!.get('iframe').element.style.height).toBe('720px');
        ports[0]!.onmessage({ data: { key: 'task', value: true } });
        await vi.waitFor(() => expect(ports[1]!.postMessage).toHaveBeenCalledWith({ state: { task: true } }));
        expect(ports[2]!.postMessage).not.toHaveBeenCalledWith({ state: { task: true } });
        await updateMemory(JSON.stringify(['user', 'ws', block.id]), null);
        await vi.waitFor(() => expect(ports[1]!.postMessage).toHaveBeenLastCalledWith({ state: {} }));
    } finally {
        frames.forEach(frame => frame.unmount());
        vi.unstubAllGlobals();
    }
});
