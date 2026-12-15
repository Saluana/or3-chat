import { mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import GeneratedHomeWidget from '../GeneratedHomeWidget.vue';
import { projectedSource } from '~/utils/chat/widget-authoring';
import { generatedBlock } from '~~/shared/workspace-chat-home/generated';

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

it('relays approved values into the ready frame and clears them on disconnect', async () => {
    const send = vi.fn();
    const port = { postMessage: send, close: vi.fn(), onmessage: (_e: { data: unknown }) => {} };
    vi.stubGlobal('MessageChannel', class { port1 = port; port2 = { close: vi.fn() }; });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const values = { ':price': [17], ':page': ['https://example.org/story'] };
    const fetch = vi.fn().mockResolvedValue({ rows: [], values });
    vi.stubGlobal('$fetch', fetch);
    const html = '<a data-href="page" data-bind="price"></a>';
    const design = { html, title: 'Quote', fields: [], source: { format: 'json' as const, url: 'https://example.org/prices' } };
    const block = generatedBlock.parse({ kind: 'generated', title: design.title, fields: [], source: projectedSource(design),
        assetId: crypto.randomUUID(), id: crypto.randomUUID() });
    const wrapper = mount(GeneratedHomeWidget, {
        props: { block, html, preview: true, previewWorkspaceId: 'ws' },
        global: { stubs: { UButton: { template: '<button><slot /></button>' }, UPopover: true } },
    });
    try {
        await vi.waitFor(() => expect(wrapper.get('iframe').attributes('src')).toBe('/or3/home-widget-frame'));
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
        expect(wrapper.get('a').attributes('href')).toBe('https://example.org/story');
        expect(wrapper.get('a').attributes('rel')).toBe('noopener noreferrer');
        const frame = wrapper.get('iframe').element;
        active.value = false;
        await nextTick();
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
