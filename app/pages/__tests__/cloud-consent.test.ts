import { computed, onMounted, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import Consent from '../agents/cloud/consent.vue';

vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data: ref(null) }) }));
vi.mock('~/composables/agents/cloud/useCloudAgents', () => ({ CLOUD_WRITE_HEADERS: {} }));
afterEach(() => vi.unstubAllGlobals());

it('keeps comparison numbers out of pairing requests and the lock still during submission', async () => {
    const post = vi.fn();
    vi.stubGlobal('$fetch', post);
    vi.stubGlobal('definePageMeta', () => {});
    vi.stubGlobal('useRoute', () => ({ query: { uid: 'test' } }));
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
