import { computed, ref } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DesktopSignIn from '../desktop/sign-in.vue';

vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { value: { session: { user: { email: 'reader@example.com' } } } } }),
}));

const grant = vi.fn();
const challenge = 'a'.repeat(43);
const state = 'b'.repeat(43);
const open = () => mount(DesktopSignIn, {
    global: { stubs: { UIcon: true, UButton: { template: '<button><slot /></button>' } } },
});

enableAutoUnmount(afterEach);
beforeEach(() => {
    grant.mockReset().mockResolvedValue({ code: 'example' });
    Object.entries({
        computed, ref, definePageMeta: () => {}, useIcon: (name: string) => name,
        useRoute: () => ({ query: { challenge, state } }),
        useRuntimeConfig: () => ({ public: { branding: {}, ssrAuthEnabled: true } }),
        location: { href: '' }, $fetch: grant,
    }).forEach(([name, value]) => vi.stubGlobal(name, value));
});
afterEach(() => { vi.unstubAllGlobals(); });

it('asks first and leaves confirmation of sign-in to the Mac app', async () => {
    const page = open();
    expect(page.get('[data-account]').text()).toContain('reader@example.com');
    expect(grant).not.toHaveBeenCalled();
    await page.get('button').trigger('click');
    await flushPromises();
    expect(grant).toHaveBeenCalledOnce();
    expect(window.location.href).toBe('or3-mac://signed-in?code=example&state=' + state);
    expect(page.get('[role=status]').text()).toContain('start sign-in again from the Mac app');
    expect(page.find('button').exists()).toBe(false);
});

it('lets the person retry when OR3 could not start the handoff', async () => {
    grant.mockRejectedValueOnce({ statusCode: 503 });
    const page = open();
    await page.get('button').trigger('click');
    await flushPromises();
    expect(page.get('button').text()).toBe('Try again');
    expect(window.location.href).toBe('');
    await page.get('button').trigger('click');
    await flushPromises();
    expect(page.get('[role=status]').text()).toContain('Open OR3 to finish signing in.');
});
