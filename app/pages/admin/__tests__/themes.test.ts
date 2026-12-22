import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import Themes from '../themes.vue';

const activeTheme = ref('blank');
const setActiveTheme = vi.fn(async (name: string) => {
    activeTheme.value = name;
    return { ok: true, status: 'applied' };
});
const add = vi.fn();
const confirm = vi.fn(async () => true);
const request = vi.fn();
vi.mock('#imports', () => ({
    useNuxtApp: () => ({
        $theme: {
            activeTheme,
            setActiveTheme,
            availableThemes: [{ name: 'blank' }, { name: 'carbon' }],
        },
    }),
}));
vi.mock('~/composables/admin/useAdminExtensions', () => ({ ADMIN_HEADERS: {} }));
vi.mock('~/composables/admin/useAdminData', () => ({
    useAdminSystemStatus: () => ({ data: ref() }),
}));
vi.mock('~/composables/admin/useExtensionManagement', () => ({
    useExtensionManagement: () => ({ fileInput: ref() }),
}));
vi.mock('~/composables/admin/useServerRestart', () => ({
    useServerRestart: () => ({ restartRequired: ref(false), progress: ref('') }),
}));
vi.mock('~/composables/admin/useConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm }) }));
enableAutoUnmount(afterEach);
beforeEach(() => {
    vi.clearAllMocks();
    activeTheme.value = 'blank';
    for (const [name, value] of Object.entries({
        computed,
        ref,
        onBeforeUnmount,
        onMounted,
        definePageMeta: vi.fn(),
        useRuntimeConfig: () => ({ public: {} }),
        useToast: () => ({ add }),
        $fetch: request,
        useFetch: () => ({
            data: ref({
                role: 'owner',
                defaultTheme: ' BLANK ',
                disabledThemes: '',
                themes: ['blank', 'carbon', 'new'].map((id) => ({ id, name: id })),
            }),
            status: ref('success'),
            error: ref(null),
            refresh: vi.fn(),
        }),
    }))
        vi.stubGlobal(name, value);
});
afterEach(() => vi.unstubAllGlobals());

function render() {
    const wrapper = mount(Themes, {
        global: {
            stubs: {
                UButton: { template: '<button><slot /></button>' },
                UBadge: { template: '<span><slot /></span>' },
                UAlert: true,
                UIcon: true,
                AdminUrlImportModal: true,
            },
        },
    });
    const click = async (text: string) => {
        await wrapper
            .findAll('button')
            .find((button) => button.text() === text)!
            .trigger('click');
        await flushPromises();
    };
    return { wrapper, click };
}

it('previews transiently and offers explicit revert and apply', async () => {
    const { wrapper, click } = render();
    await wrapper.get('article[aria-label="carbon"] button').trigger('click');
    await flushPromises();
    expect(setActiveTheme).toHaveBeenCalledWith('carbon', undefined, false);
    expect(wrapper.text()).toContain('Apply as my theme');
    await click('Revert preview');
    expect(setActiveTheme).toHaveBeenLastCalledWith('blank', undefined, false);
    await wrapper.get('article[aria-label="carbon"] button').trigger('click');
    await flushPromises();
    await click('Apply as my theme');
    expect(setActiveTheme).toHaveBeenLastCalledWith('carbon', undefined, true);
    expect(wrapper.text()).not.toContain('Revert preview');
});

it('reverts an unapplied preview on exit', async () => {
    const { wrapper } = render();
    await wrapper.get('article[aria-label="carbon"] button').trigger('click');
    await flushPromises();
    wrapper.unmount();
    expect(setActiveTheme).toHaveBeenLastCalledWith('blank', undefined, false);
});

it('reports a failed switch without showing a preview', async () => {
    setActiveTheme.mockResolvedValueOnce({ ok: false, status: 'failed' });
    const { wrapper } = render();
    await wrapper.get('article[aria-label="carbon"] button').trigger('click');
    await flushPromises();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Error', color: 'error' }));
    expect(wrapper.text()).not.toContain('Revert preview');
});

it('blocks unbuilt previews and guards the default even when invoked directly', async () => {
    const { wrapper } = render();
    const card = wrapper.get('article[aria-label="new"]');
    expect(card.text()).toContain('Rebuild required');
    expect(card.get('button').attributes('disabled')).toBeDefined();
    const page = wrapper.vm as unknown as {
        activateTheme(id: string): Promise<void>;
        uninstallTheme(id: string): Promise<void>;
    };
    await page.activateTheme('new');
    await page.uninstallTheme('blank');
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ color: 'error' }));
    expect(confirm).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(setActiveTheme).not.toHaveBeenCalled();
});

it('switches an active theme only after successful removal', async () => {
    activeTheme.value = 'carbon';
    request.mockRejectedValueOnce(new Error('Denied'));
    const { wrapper } = render();
    const uninstall = wrapper.get('[aria-label="Uninstall carbon"]');
    await uninstall.trigger('click');
    await flushPromises();
    expect(setActiveTheme).not.toHaveBeenCalled();
    await uninstall.trigger('click');
    await flushPromises();
    expect(setActiveTheme).toHaveBeenCalledWith('blank', undefined, true);
});
