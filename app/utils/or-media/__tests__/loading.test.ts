import { mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { toolCardStartedAt } from '~/composables/chat/tool-card-chat-bridge';
import MediaLoading from '../MediaLoading.vue';

afterEach(() => { vi.useRealTimers(); });

it.each(['image', 'video'] as const)('restores elapsed %s time from a late or reattached tool call', async kind => {
    vi.useFakeTimers();
    const start = Date.now();
    const startedAt = ref<number>();
    const render = () => mount(MediaLoading, {
        props: { kind, running: true, model: 'fixture/model' },
        global: { provide: { [toolCardStartedAt]: startedAt } },
    });
    const first = render();
    expect(first.find('time').exists()).toBe(false);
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
    await restored.setProps({ running: false });
    expect(restored.find('time').exists()).toBe(false);
    expect(restored.text()).toContain('Loading preview');
    restored.unmount();
});
