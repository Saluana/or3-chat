import { flushPromises, mount, shallowMount } from '@vue/test-utils';
import { computed, nextTick, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import ThemePage from '../../ThemePage.vue';
import BackgroundLayersSection from '../BackgroundLayersSection.vue';
import TypographySection from '../TypographySection.vue';
import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import { createOrRefFile } from '~/db/files';
import { getBackgroundImageMeta } from '~/core/theme/background-image-library';

const icons = ref('first');
vi.mock('#imports', async importOriginal => ({
    ...await importOriginal<object>(),
    useToast: () => ({ add: vi.fn() }),
    useIcon: (token: string) => computed(() => icons.value + token),
}));
vi.mock('~/db/files', () => ({ createOrRefFile: vi.fn(), getFileBlob: vi.fn() }));
vi.mock('~/core/theme/background-image-library', async importOriginal => ({
    ...await importOriginal<object>(), getBackgroundImageMeta: vi.fn(),
}));

const theme = useUserThemeOverrides();
const icon = { props: ['name'], template: '<i :data-icon="name" />' };
const editor = { name: 'LayerEditor', props: ['previewStyle'], template: '<div />' };
function backgrounds() {
    vi.stubGlobal('useIcon', (token: string) => computed(() => icons.value + token));
    return shallowMount(BackgroundLayersSection, {
        global: { stubs: { UIcon: icon, DashboardBackgroundLayerEditor: editor } },
    });
}

afterEach(() => {
    theme.resetAll();
    theme.switchMode('light');
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

it('updates navigation and layer icons without remounting', async () => {
    const page = shallowMount(ThemePage, {
        global: { stubs: {
            UIcon: icon, DashboardThemeSelector: true, DashboardThemeModeToggle: true,
            DashboardThemeSavedThemes: true, DashboardThemeColorPaletteSection: true,
            DashboardThemeTypographySection: true, DashboardThemeShapeSection: true,
            DashboardThemeAppearanceSection: true, DashboardThemeBackgroundLayersSection: true,
            DashboardThemeAccessibilitySection: true, DashboardThemeResetSection: true,
        } },
    });
    const layers = backgrounds();
    expect(page.findAll('[data-icon^="first"]')).toHaveLength(6);
    icons.value = 'second';
    await nextTick();
    expect(page.findAll('[data-icon^="second"]')).toHaveLength(6);
    expect(layers.findAll('[data-icon="secondui.chevron.right"]')).toHaveLength(3);
    layers.unmount();
    page.unmount();
});

it('drops a workspace-stale upload before creating a file and rejects a replaced selection', async () => {
    const wrapper = backgrounds();
    const layer = wrapper.getComponent(editor);
    const read = Promise.withResolvers<ArrayBuffer>();
    const file = { slice: () => ({ arrayBuffer: () => read.promise }), size: 12, type: 'image/png' };
    layer.vm.$emit('upload', file);
    theme.setWorkspacePalette('new-workspace');
    read.resolve(Uint8Array.of(137, 80, 78, 71, 0, 0, 0, 0, 0, 0, 0, 0).buffer);
    await flushPromises();
    expect(createOrRefFile).not.toHaveBeenCalled();
    theme.setWorkspacePalette(undefined);
    const meta = Promise.withResolvers<NonNullable<Awaited<ReturnType<typeof getBackgroundImageMeta>>>>();
    vi.mocked(getBackgroundImageMeta).mockReturnValueOnce(meta.promise);
    wrapper.getComponent({ name: 'ThemeImagePicker' }).vm.$emit('select', 'old');
    layer.vm.$emit('remove');
    meta.resolve({ hash: 'old' } as Awaited<typeof meta.promise>);
    await flushPromises();
    expect(theme.light.value.backgrounds?.content?.base?.url).toBeNull();
    wrapper.unmount();
});

it('guards the file write and discards completion after a mode change', async () => {
    const wrapper = backgrounds();
    const upload = Promise.withResolvers<Awaited<ReturnType<typeof createOrRefFile>>>();
    vi.mocked(createOrRefFile).mockReturnValueOnce(upload.promise);
    const header = Uint8Array.of(137, 80, 78, 71, 0, 0, 0, 0, 0, 0, 0, 0);
    wrapper.getComponent(editor).vm.$emit('upload', {
        slice: () => ({ arrayBuffer: async () => header.buffer }), size: 12, type: 'image/png',
    });
    await flushPromises();
    const guard = vi.mocked(createOrRefFile).mock.calls[0]![2]!;
    expect(guard.assertCurrent).not.toThrow();
    theme.switchMode('dark');
    expect(guard.assertCurrent).toThrow();
    upload.resolve({ hash: 'late' } as Awaited<typeof upload.promise>);
    await flushPromises();
    expect(theme.dark.value.backgrounds?.content).toBeUndefined();
    expect(theme.light.value.backgrounds?.content).toBeUndefined();
    wrapper.unmount();
});

it('previews a single image at its rendered pixel size and restores theme inheritance', async () => {
    theme.set({ backgrounds: { enabled: true, content: {
        base: { url: '/custom.png', fit: false, repeat: 'no-repeat', sizePx: 80 },
    } } });
    const wrapper = backgrounds();
    const layer = wrapper.getComponent(editor);
    expect(layer.props('previewStyle')).toMatchObject({ backgroundSize: '80px', backgroundRepeat: 'no-repeat' });
    layer.vm.$emit('apply-preset');
    expect(theme.light.value.backgrounds?.content?.base).toBeUndefined();
    wrapper.unmount();
});

it('resets the font-size slider when switching to a mode with no override', async () => {
    theme.set({ typography: { baseFontPx: 22 } });
    const wrapper = mount(TypographySection);
    const slider = wrapper.get<HTMLInputElement>('input[type=range]');
    expect(slider.element.value).toBe('22');
    theme.switchMode('dark');
    await nextTick();
    expect(slider.element.value).toBe('16');
    wrapper.unmount();
});
