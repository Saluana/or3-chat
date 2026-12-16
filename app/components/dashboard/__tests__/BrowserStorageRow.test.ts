import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import BrowserStorageRow from '../workspace/BrowserStorageRow.vue';

vi.mock('~/composables/useTypedThemeOverrides', () => ({ useButtonOverrides: () => ({}) }));
afterEach(() => { vi.unstubAllGlobals(); });

async function setup(storage?: Partial<StorageManager>) {
    vi.stubGlobal('navigator', { storage });
    const wrapper = mount(BrowserStorageRow, { global: { stubs: {
        DashboardListRow: { props: ['label', 'description'], template: '<div>{{ label }} {{ description }}<slot name="trailing" /></div>' },
        UButton: { template: '<button><slot /></button>' },
    } } });
    await flushPromises();
    return wrapper;
}

it('does not offer an unavailable permission or prompt a protected browser', async () => {
    expect((await setup()).find('section').exists()).toBe(false);
    const persist = vi.fn();
    const row = await setup({ persisted: async () => true, persist });
    expect(row.text()).toContain('granted');
    expect(row.find('button').exists()).toBe(false);
    expect(persist).not.toHaveBeenCalled();
});

it.each(['granted', 'declined', 'failed'])('requests only on click and reports a %s request', async result => {
    const persist = vi.fn(async () => {
        if (result === 'failed') throw new Error('unsupported mode');
        return result === 'granted';
    });
    const row = await setup({ persist, persisted: async () => false, estimate: async () => ({ usage: 2_000_000 }) });
    expect(row.text()).toContain('2 MB');
    expect(persist).not.toHaveBeenCalled();
    await row.get('button').trigger('click');
    await flushPromises();
    expect(persist).toHaveBeenCalledOnce();
    expect(row.text()).toContain(result === 'failed' ? 'couldn’t change' : result);
    expect(row.find('button').exists()).toBe(result !== 'granted');
});
