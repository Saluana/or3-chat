import { mount, flushPromises } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import PairPage from '../agents/pair.vue';

const fixture = vi.hoisted(() => ({
    saved: vi.fn(), enable: vi.fn(), open: vi.fn(),
    relayOff: { value: false },
}));
vi.mock('~/composables/agents/linkedTransport', () => ({
    useLinkedConnection: () => ({ saved: fixture.saved }),
}));
vi.mock('~/composables/agents/openAgentLink', () => ({ openAgentLink: fixture.open }));
vi.mock('~/composables/agents/useAgentAccess', () => ({
    refreshAgentPolicy: async () => {},
    useAgentAccess: () => ({
        instanceEnabled: { value: true }, instanceOff: { value: false }, noRelay: fixture.relayOff,
        setUserEnabled: fixture.enable,
    }),
}));

beforeEach(() => {
    fixture.relayOff.value = false;
    fixture.saved.mockReset().mockResolvedValue(undefined);
    fixture.open.mockReset();
    vi.stubGlobal('definePageMeta', vi.fn());
    vi.stubGlobal('useRouter', () => ({}));
    vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
    vi.stubGlobal('useIcon', (name: string) => name);
});
afterEach(() => vi.unstubAllGlobals());

async function visit() {
    const wrapper = mount(PairPage, { global: { stubs: {
        UIcon: true, UButton: { template: '<button><slot /></button>' },
    } } });
    await flushPromises();
    return wrapper;
}

it('waits for explicit consent after a scan and allows only one press', async () => {
    const page = await visit();
    expect(page.text()).toContain('Compare the six digits');
    expect(fixture.open).not.toHaveBeenCalled();
    await page.get('[data-link]').trigger('click');
    expect(fixture.open).toHaveBeenCalledWith(expect.anything(), fixture.enable);
    expect(page.find('[data-link]').exists()).toBe(false);
    page.unmount();
});

it('keeps an existing link intact', async () => {
    fixture.saved.mockResolvedValue({ hostName: 'Office Mac' });
    const page = await visit();
    expect(page.text()).toContain('Already linked to Office Mac');
    expect(page.find('[data-link]').exists()).toBe(false);
    expect(fixture.open).not.toHaveBeenCalled();
    page.unmount();
});

it('does not offer linking when this site has no relay', async () => {
    fixture.relayOff.value = true;
    const page = await visit();
    expect(page.text()).toContain('unavailable');
    expect(page.find('[data-link]').exists()).toBe(false);
    expect(fixture.saved).not.toHaveBeenCalled();
    page.unmount();
});
