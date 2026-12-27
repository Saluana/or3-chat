import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import ConnectorKeyForm from '../ConnectorKeyForm.vue';

const signInConnector = vi.fn();
vi.mock('~/composables/connectors/useConnectors', () => ({
    useConnectors: () => ({ signInConnector, reconnect: async () => 'needs-key' }),
}));

it('restores sign-in and keyboard focus after an unsuccessful key attempt', async () => {
    const wrapper = mount(ConnectorKeyForm, {
        attachTo: document.body,
        props: { connector: { id: 'notes', name: 'Notes', revision: '1', status: 'disconnected',
            cloud: true, signIn: true, requiresKey: true, missingKey: true } },
        global: { stubs: {
            UButton: { props: ['label'], template: '<button>{{ label }}</button>' },
            UInput: { props: ['modelValue', 'size'], emits: ['update:modelValue'], template: `<input :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" />` },
        } },
    });
    try {
        const toggle = () => wrapper.get('button[type="button"]');
        await toggle().trigger('click');
        expect(document.activeElement).toBe(wrapper.get('input').element);
        await wrapper.get('input').setValue('test-only');
        await wrapper.trigger('submit');
        await flushPromises();
        expect(wrapper.find('[role="alert"]').exists()).toBe(true);
        expect(toggle().text()).toBe('Use sign-in instead');
        await toggle().trigger('click');
        expect(document.activeElement).toBe(wrapper.get('button[type="submit"]').element);
        expect(wrapper.find('[role="alert"]').exists()).toBe(false);
        await wrapper.trigger('submit');
        expect(signInConnector).toHaveBeenCalledWith('notes');
    } finally { wrapper.unmount(); }
});
