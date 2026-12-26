import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import Selector from '../DashboardThemeSelector.vue';
import { GENERATED_THEME_METADATA } from '~/theme/_shared/theme-manifest.generated';

const mode = ref('light');
const toast = vi.fn();
const plugin = {
    activeTheme: ref('blank'),
    availableThemes: ['blank', 'carbon', 'retro', 'material'].map(name => ({ name })),
    loadTheme: vi.fn(), prewarmTheme: vi.fn(), setActiveTheme: vi.fn(),
};
vi.mock('#imports', () => ({
    useNuxtApp: () => ({ $theme: plugin }),
    useRuntimeConfig: () => ({ public: { branding: { disabledThemes: ['material'] } } }),
    useToast: () => ({ add: toast }),
}));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ref({}) }));
vi.mock('~/core/theme/useUserThemeOverrides', () => ({ useUserThemeOverrides: () => ({ activeMode: mode }) }));

function render(attachTo?: HTMLElement) {
    vi.useFakeTimers();
    return mount(Selector, { attachTo, global: { stubs: { UButton: { template: '<button><slot /></button>' } } } });
}
afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    mode.value = 'light';
});

it('renders generated swatches without module loads and warms enabled options on intent', async () => {
    const wrapper = render();
    expect(plugin.loadTheme).not.toHaveBeenCalled();
    expect(plugin.prewarmTheme).not.toHaveBeenCalled();
    expect(wrapper.find('#dashboard-theme-btn-material').exists()).toBe(false);
    const card = wrapper.get('#dashboard-theme-btn-retro');
    const swatches = GENERATED_THEME_METADATA.find(t => t.name === 'retro')!.swatches!;
    for (const scheme of ['light', 'dark'] as const) {
        mode.value = scheme;
        await wrapper.vm.$nextTick();
        const sample = document.createElement('span');
        sample.style.background = swatches[scheme].surface!;
        expect((card.get('.theme-swatch').element as HTMLElement).style.background).toBe(sample.style.background);
        expect(card.findAll('.theme-swatch-dot')).toHaveLength(3);
    }
    for (const event of ['pointerenter', 'focus', 'touchstart']) {
        await card.trigger(event);
        expect(plugin.prewarmTheme).toHaveBeenCalledWith('retro');
        plugin.prewarmTheme.mockClear();
    }
    wrapper.unmount();
});

it('keeps the latest pending indicator through supersession and reports a failure', async () => {
    const wrapper = render();
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    plugin.setActiveTheme.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const a = wrapper.get('#dashboard-theme-btn-retro');
    const b = wrapper.get('#dashboard-theme-btn-carbon');
    await a.trigger('click');
    await vi.advanceTimersByTimeAsync(99);
    expect(a.attributes('aria-busy')).toBeUndefined();
    await b.trigger('click');
    await vi.advanceTimersByTimeAsync(101);
    first.resolve({ ok: false, status: 'superseded' });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.attributes('aria-busy')).toBeUndefined();
    expect(b.attributes('aria-busy')).toBe('true');
    expect(toast).not.toHaveBeenCalled();
    second.resolve({ ok: false, status: 'failed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(b.attributes('aria-busy')).toBeUndefined();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ color: 'error', description: expect.stringContaining('kept') }));
    wrapper.unmount();
});

it('limits idle warming to visible inactive cards and cancels on unmount', async () => {
    const callbacks: Array<() => void> = [];
    const idle = vi.fn((callback: () => void) => {
        callbacks.push(callback);
        return callbacks.length;
    });
    const cancel = vi.fn();
    vi.stubGlobal('requestIdleCallback', idle);
    vi.stubGlobal('cancelIdleCallback', cancel);
    const wrapper = render(document.body);
    try {
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100));
        callbacks[0]!();
        callbacks[1]!();
        expect(plugin.prewarmTheme).toHaveBeenCalledExactlyOnceWith('carbon');
        wrapper.unmount();
        expect(cancel).toHaveBeenCalledWith(3);
    } finally {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

it('skips idle prewarming on data saver', () => {
    const idle = vi.fn();
    vi.stubGlobal('requestIdleCallback', idle);
    const original = Object.getOwnPropertyDescriptor(navigator, 'connection');
    Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } });
    try {
        const wrapper = render();
        expect(idle).not.toHaveBeenCalled();
        wrapper.unmount();
    } finally {
        if (original) Object.defineProperty(navigator, 'connection', original);
        else Reflect.deleteProperty(navigator, 'connection');
        vi.unstubAllGlobals();
    }
});
