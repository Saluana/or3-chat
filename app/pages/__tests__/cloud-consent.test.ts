import { computed, onMounted, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import Consent from '../agents/cloud/consent.vue';

vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data: ref({ session: { user: { id: 'user' }, workspace: { id: 'workspace' } } }) }) }));
vi.mock('~/composables/agents/cloud/useCloudAgents', () => ({ CLOUD_WRITE_HEADERS: {} }));
afterEach(() => vi.unstubAllGlobals());

async function openConsent(query: Record<string, string>) {
    const post = vi.fn();
    vi.stubGlobal('$fetch', post);
    vi.stubGlobal('definePageMeta', () => {});
    vi.stubGlobal('useRoute', () => ({ query }));
    vi.stubGlobal('useIcon', (name: string) => name);
    vi.stubGlobal('ref', ref);
    vi.stubGlobal('computed', computed);
    vi.stubGlobal('onMounted', onMounted);
    const wrapper = mount(Consent, { global: { stubs: {
        UIcon: true,
        UButton: { template: '<button><slot /></button>' },
        UInput: { props: ['modelValue'], template: `<input :value="modelValue" @input="$emit('update:modelValue', $event.target.value)">` },
    } } });
    await flushPromises();
    return { wrapper, post };
}

it('asks for Grok Bot consent in the current workspace without an invitation code', async () => {
    const { wrapper, post } = await openConsent({ uid: 'test', provider: 'grok' });
    expect(wrapper.get('h1').text()).toBe('Connect Grok Bot to OR3?');
    expect(wrapper.text()).toContain('Every Bot on your Grok account');
    expect(wrapper.text()).not.toContain('Code from OR3');
    expect(post).not.toHaveBeenCalled();
    post.mockReturnValueOnce(new Promise(() => {}));
    await wrapper.get('form').trigger('submit');
    expect(post).toHaveBeenCalledWith('/api/agents/cloud/consent', expect.objectContaining({
        method: 'POST',
        body: { uid: 'test', provider: 'grok', name: 'Grok Bot', owner: 'user', workspace: 'workspace' },
    }));
    wrapper.unmount();
});

it('keeps comparison numbers out of pairing requests and the lock still during submission', async () => {
    const { wrapper, post } = await openConsent({ uid: 'test' });
    const field = wrapper.get('input');
    for (const digits of ['012 345', '012345']) {
        await field.setValue(digits);
        await wrapper.get('form').trigger('submit');
        expect(wrapper.get('[role="alert"]').text()).toContain('comparison only');
    }
    expect(post).not.toHaveBeenCalled();
    const pending = Promise.withResolvers<{ challenge: string; name: string; redirect: string }>();
    post.mockReturnValueOnce(pending.promise);
    await field.setValue('abcd-2345');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    await wrapper.get('form').trigger('submit');
    expect(post).toHaveBeenCalledOnce();
    expect(wrapper.get('form').attributes('aria-busy')).toBe('true');
    expect(wrapper.find('.animate-spin').exists()).toBe(false);
    pending.resolve({ challenge: '012345', name: 'Test', redirect: '/done' });
    await flushPromises();
    expect(wrapper.text()).toContain('012 345');
    wrapper.unmount();
});
