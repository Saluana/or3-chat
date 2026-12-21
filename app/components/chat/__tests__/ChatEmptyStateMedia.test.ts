import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import ChatEmptyStateMedia from '../ChatEmptyStateMedia.vue';

vi.mock('~/core/theme/backgrounds', () => ({ createThemeBackgroundTokenResolver: () => vi.fn() }));

describe('installed artwork', () => {
    it.each(['bird-on-cloud', 'bird-on-cloud-dark'])('offers responsive AVIF and WebP for %s', (name) => {
        const src = `/${name}.webp`;
        const base = `/chat-artwork/${name}`;
        const wrapper = mount(ChatEmptyStateMedia, {
            props: { src, width: 1536, height: 1024 },
            attrs: { class: 'chat-empty-hero' },
        });
        const image = wrapper.get('picture > img.chat-empty-hero');
        const source = wrapper.get('picture > source[type="image/avif"]');
        expect(source.attributes('srcset')).toBe(`${base}-480.avif 480w, ${base}-720.avif 720w, ${base}-960.avif 960w, ${base}-1280.avif 1280w`);
        expect(source.attributes('sizes')).toBe(image.attributes('sizes'));
        expect(image.attributes('src')).toBe(src);
        expect(image.attributes('srcset')).toBe(`${base}-480.webp 480w, ${base}-960.webp 960w, ${src} 1536w`);
        wrapper.unmount();
    });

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
        expect(wrapper.find('source').exists()).toBe(false);
        if (background) expect(wrapper.attributes('style')).toContain(fallback);
        await wrapper.get('img').trigger('error');
        expect(wrapper.find('img').exists()).toBe(false);
        wrapper.unmount();
    });
});
