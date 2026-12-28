import { expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import LinkedPasskeyUpgrade from '../link/LinkedPasskeyUpgrade.vue';
import LinkedSetup from '../link/LinkedSetup.vue';

const requestPasskey = vi.hoisted(() => vi.fn(async () => ({ ok: true, reason: '' })));
const setUp = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('~/composables/agents/linked/useLinkedDevice', () => ({
    useLinkedDevice: () => ({ hostName: 'Office Mac', setUp, requestPasskey, lock: { state: 'unlocked', method: 'pin' } }),
}));
vi.mock('~~/packages/agent-link/src/secure/passkey', () => ({ canUsePasskey: async () => true }));

it('names the linked computer and lets the person start over before confirming a PIN', async () => {
    vi.stubGlobal('PublicKeyCredential', class {});
    const page = mount(LinkedSetup, { global: { stubs: { UButton: { template: '<button><slot /></button>' } } } });
    vi.unstubAllGlobals();
    await flushPromises();
    expect(page.text()).toContain('Linked to Office Mac');
    await page.get('.linked-setup__other').trigger('click');
    const pin = () => page.get<HTMLInputElement>('input');
    await pin().setValue('493817');
    expect(page.get('.linked-setup__other').text()).toBe('Change PIN');
    await page.get('.linked-setup__other').trigger('click');
    await flushPromises();
    expect(pin().element.value).toBe('');
    expect(page.text()).toContain('Choose a 6-digit PIN');
    await pin().setValue('658241');
    await flushPromises();
    expect(setUp).not.toHaveBeenCalled();
    await pin().setValue('658241');
    expect(setUp).toHaveBeenCalledWith('658241', expect.any(Function));
    page.unmount();
});

it('requires the current PIN and host confirmation before the passkey tap', async () => {
    setUp.mockClear();
    requestPasskey.mockResolvedValueOnce({ ok: false, reason: 'not_confirmed' });
    const page = mount(LinkedPasskeyUpgrade, { global: { stubs: { UButton: { template: '<button><slot /></button>' } } } });
    await flushPromises();
    await page.get('button').trigger('click');
    await page.get('input').setValue('493817');
    await flushPromises();
    expect(requestPasskey).toHaveBeenCalledWith('493817');
    expect(page.get('[role=alert]').text()).toContain('Your PIN still works');
    expect(setUp).not.toHaveBeenCalled();
    await page.get('button').trigger('click');
    await page.get('input').setValue('493817');
    await flushPromises();
    expect(page.get('button').text()).toBe('Create passkey');
    expect(setUp).not.toHaveBeenCalled();
    await page.get('button').trigger('click');
    await flushPromises();
    expect(setUp).toHaveBeenCalledWith();
    expect(page.text()).toContain('Passkey saved');
    page.unmount();
});
