import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { EMPTY_USER_OVERRIDES } from '~/core/theme/user-overrides-types';
import { appearanceFingerprint, presetFingerprint, type SavedTheme } from '~/core/theme/saved-themes';
import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import SavedThemes from '../SavedThemes.vue';

const activation = vi.fn().mockResolvedValue({ ok: false, status: 'failed', activeTheme: 'retro' });
const presets = Array.from({ length: 5 }, (_, index) => ({
    name: 'Preset ' + index, baseTheme: 'retro', id: String(index), revision: 1, version: 1,
    light: { ...EMPTY_USER_OVERRIDES, typography: { baseFontPx: 18 + index } },
    dark: EMPTY_USER_OVERRIDES,
} as SavedTheme));

vi.mock('#imports', async importOriginal => ({
    ...await importOriginal<object>(),
    useNuxtApp: () => ({ $theme: {
        activeTheme: ref('retro'), availableThemes: [{ name: 'retro' }],
        loadTheme: async () => null, setActiveTheme: activation,
    } }),
    useRuntimeConfig: () => ({ public: {} }),
}));
vi.mock('dexie', async importOriginal => ({
    ...await importOriginal<object>(),
    liveQuery: () => ({
        subscribe: ({ next }: { next: (items: SavedTheme[]) => void }) => {
            next(presets);
            return { unsubscribe: vi.fn() };
        },
    }),
}));
vi.mock('~/core/theme/saved-themes', async importOriginal => {
    const actual = await importOriginal<typeof import('~/core/theme/saved-themes')>();
    return { ...actual, appearanceFingerprint: vi.fn(actual.appearanceFingerprint) };
});

it('normalizes once per live edit and refuses failed switches even when the base name matches', async () => {
    vi.stubGlobal('useIcon', (token: string) => ref(token));
    const theme = useUserThemeOverrides();
    const wrapper = mount(SavedThemes, {
        global: { stubs: {
            UButton: { template: '<button><slot /></button>' }, UIcon: true, UDropdownMenu: true,
            UFormField: true, UInput: true,
        } },
    });
    try {
        await flushPromises();
        expect(appearanceFingerprint).toHaveBeenCalledTimes(1);
        theme.set({ typography: { baseFontPx: 16 } });
        await flushPromises();
        expect(appearanceFingerprint).toHaveBeenCalledTimes(2);
        await wrapper.get('[aria-label="Apply Preset 1"]').trigger('click');
        await flushPromises();
        expect(activation).toHaveBeenCalledOnce();
        expect(wrapper.get('[role="alert"]').text()).toContain('Could not apply');
        expect(theme.light.value.typography?.baseFontPx).toBe(16);
    } finally {
        wrapper.unmount();
        theme.resetAll();
        vi.unstubAllGlobals();
    }
});

it('caches normalized preset snapshots by identity', () => {
    const read = vi.fn(() => presets[0]!.light);
    const preset = { ...presets[0]!, get light() { return read(); } };
    const first = presetFingerprint(preset);
    expect(first).toBeDefined();
    expect(presetFingerprint(preset)).toBe(first);
    expect(read).toHaveBeenCalledOnce();
    expect(presetFingerprint(presets[1]!)).not.toBe(first);
});
