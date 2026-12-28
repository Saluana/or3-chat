import { afterEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import AgentMessageMedia from '../AgentMessageMedia.vue';

let reveal: () => void;
vi.mock('@vueuse/core', async importOriginal => ({
    ...await importOriginal<typeof import('@vueuse/core')>(),
    useIntersectionObserver: (_target: unknown, observe: (entries: { isIntersecting: boolean }[]) => void) => {
        reveal = () => observe([{ isIntersecting: true }]);
    },
}));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
enableAutoUnmount(afterEach);
afterEach(() => { vi.restoreAllMocks(); });

it('keeps the compact image frame while loading, retrying and displaying a preview', async () => {
    const file = { id: '1', mimeType: 'image/png', name: 'photo.png', sizeBytes: 25 };
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(new Blob());
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const wrapper = mount(AgentMessageMedia, {
        props: { threadId: 'chat', compact: true, file, load },
        global: { stubs: { UIcon: true } },
    });
    const frame = wrapper.get('.agent-preview-frame--compact').element;
    expect(load).not.toHaveBeenCalled();
    reveal();
    await flushPromises();
    await wrapper.get('[aria-label="Retry loading photo.png"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('.agent-preview-frame--compact').element).toBe(frame);
    expect(wrapper.get('img').attributes('src')).toBe('blob:preview');
    await wrapper.get('img').trigger('error');
    expect(wrapper.get('a').attributes('download')).toBe('photo.png');
    wrapper.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:preview');
});
