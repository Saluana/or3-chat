import { mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { useDocumentationContent } from '../useDocumentationContent';

vi.mock('#imports', () => ({
    useNuxtApp: () => ({ isHydrating: true, payload: { serverRendered: true } }),
    useAsyncData: () => ({ data: ref('# Read page'), error: ref(null), pending: ref(false) }),
}));

afterEach(() => vi.unstubAllGlobals());

it('warms a direct SSR visit once the first worker controls the page', () => {
    const worker = new EventTarget();
    const fetch = vi.fn().mockResolvedValue(new Response('page'));
    vi.stubGlobal('navigator', { serviceWorker: worker });
    vi.stubGlobal('fetch', fetch);
    const wrapper = mount(defineComponent({
        setup() {
            const path = ref('/documentation/cloud/storage-layer');
            const { displayContent } = useDocumentationContent(path, ref(undefined));
            return () => h('article', displayContent.value);
        },
    }));
    expect(wrapper.text()).toBe('# Read page');
    expect(fetch).not.toHaveBeenCalled();
    worker.dispatchEvent(new Event('controllerchange'));
    worker.dispatchEvent(new Event('controllerchange'));
    expect(fetch.mock.calls).toEqual([['/_documentation/cloud/storage-layer.md', { credentials: 'omit' }]]);
    wrapper.unmount();
});
