import { expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import ChatMessageImage from '../ChatMessageImage.vue';
import { clearPrivateCaches } from '~/utils/private-cache-reset';
import { knownAttachmentMeta } from '~/composables/chat/useMessageThumbnails';

const read = vi.hoisted(() => vi.fn());
vi.mock('~/db/files', () => ({ getFileMeta: read }));
vi.mock('#imports', () => ({ useIcon: () => ref('') }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ref({}) }));
vi.mock('~/pages/images/image-file-actions', () => ({ useImageFileActions: () => ({}) }));
vi.mock('~/pages/images/ImageViewer.vue', () => ({
    __esModule: true,
    default: { props: ['modelValue', 'meta'], template: '<div v-if="modelValue">{{ meta.name }}</div>' },
}));
vi.mock('~/utils/errors', () => ({ reportError: vi.fn() }));

it('reuses validated metadata and discards a stale viewer read on private cache reset', async () => {
    const wrapper = mount(ChatMessageImage, {
        attrs: { alt: 'file-hash:test' }, global: { stubs: { UButton: true } },
    });
    const preview = wrapper.get('[aria-label="Open image preview"]');
    const image = { hash: 'test', kind: 'image', name: 'First.png' };
    try {
        read.mockResolvedValueOnce(image);
        await preview.trigger('click');
        await flushPromises();
        expect(wrapper.text()).toContain('First.png');
        let finish!: (value: typeof image) => void;
        read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        await preview.trigger('click');
        clearPrivateCaches();
        finish(image);
        await flushPromises();
        expect(wrapper.text()).not.toContain('First.png');
        expect(knownAttachmentMeta('test')).toBeUndefined();
        read.mockResolvedValueOnce({ ...image, deleted: true });
        await preview.trigger('click');
        await flushPromises();
        expect(wrapper.text()).not.toContain('First.png');
        expect(knownAttachmentMeta('test')).toBeUndefined();
    } finally {
        wrapper.unmount();
    }
});
