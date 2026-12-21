import { mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { toolCardStartedAt } from '~/composables/chat/tool-card-chat-bridge';
import MediaLoading from '../MediaLoading.vue';

afterEach(() => { vi.useRealTimers(); });

it('fits the saved pixels even for small or wide images and falls back to the requested shape', async () => {
    const card = mount(MediaLoading, { props: { kind: 'image', running: false, model: '',
        imageWidth: 240, ratio: 6 } });
    try {
        expect(card.attributes('style')).toContain('--ratio: 6');
        expect(card.attributes('style')).toContain('--image-width: 240px');
        await card.setProps({ imageWidth: undefined, ratio: 0.75 });
        expect(card.attributes('style')).toContain('--ratio: 0.75');
        expect(card.attributes('style')).not.toContain('--image-width');
    } finally { card.unmount(); }
});

it('shows the operation and additional seconds for an active video', async () => {
    const card = mount(MediaLoading, { props: { kind: 'video', ratio: 16 / 9, running: true, model: '',
        operation: 'Extending video', duration: 5 } });
    expect(card.text()).toContain('Extending video · 5s');
    await card.setProps({ operation: 'Adding a scene' });
    expect(card.text()).toContain('Adding a scene · 5s');
    card.unmount();
});

it.each(['image', 'video'] as const)('restores elapsed %s time from a late or reattached tool call', async kind => {
    vi.useFakeTimers();
    const start = Date.now();
    const startedAt = ref<number>();
    const render = () => mount(MediaLoading, {
        props: { kind, ratio: 1, running: true, model: 'fixture/model' },
        global: { provide: { [toolCardStartedAt]: startedAt } },
    });
    const first = render();
    expect(first.find('time').exists()).toBe(false);
    await first.setProps({ label: 'Studio' });
    expect(first.text()).toContain('fixture/model');
    await first.setProps({ model: '' });
    expect(first.text()).toContain('Studio');
    await vi.advanceTimersByTimeAsync(59000);
    startedAt.value = start;
    await nextTick();
    expect(first.get('time').text()).toBe('0:59');
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.get('time').text()).toBe('1:00');
    first.unmount();

    await vi.advanceTimersByTimeAsync(70000);
    const restored = render();
    expect(restored.get('time').text()).toBe('2:10');
    await restored.setProps({ saving: true });
    expect(restored.text()).toContain('Saving to Files');
    expect(restored.get('time').text()).toBe('2:10');
    await restored.setProps({ running: false, saving: false });
    expect(restored.find('time').exists()).toBe(false);
    expect(restored.text()).toContain('Loading preview');
    restored.unmount();
});
