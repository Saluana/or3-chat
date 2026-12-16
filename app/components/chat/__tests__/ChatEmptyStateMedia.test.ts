import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import ChatEmptyStateMedia from '../ChatEmptyStateMedia.vue';

vi.mock('~/core/theme/backgrounds', () => ({ createThemeBackgroundTokenResolver: () => vi.fn() }));

describe('installed artwork', () => {
    it.each([
        ['/bird-on-cloud.webp', 'bird-on-cloud-480.webp'],
        ['/bird-on-cloud-dark.webp', 'bird-on-cloud-dark-480.webp'],
        ['/blank-chat-background.webp', 'blank-chat-background-768.webp'],
        ['/blank-chat-bg-dark.webp', 'blank-chat-bg-dark-768.webp'],
    ])('retries the installed copy once after a failed responsive source for %s', async (src, fallback) => {
        const background = src.startsWith('/blank') ? {} : undefined;
        const wrapper = mount(ChatEmptyStateMedia, { props: { src, background } });
        expect(wrapper.get('img').attributes('srcset')).toBeTruthy();
        await wrapper.get('img').trigger('error');
        expect(wrapper.get('img').attributes('src')).toBe('/chat-artwork/' + fallback);
        expect(wrapper.get('img').attributes('srcset')).toBeUndefined();
        if (background) expect(wrapper.attributes('style')).toContain(fallback);
        await wrapper.get('img').trigger('error');
        expect(wrapper.find('img').exists()).toBe(false);
        wrapper.unmount();
    });
});
