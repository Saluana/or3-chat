import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { ComboboxContent, ComboboxItem, ComboboxRoot } from 'reka-ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, effectScope, nextTick, onBeforeUnmount, ref, useId } from 'vue';
import { useApiError } from '~/composables/useApiError';
import { useManagedWebhooks } from '~/composables/webhooks/useManagedWebhooks';
import WebhookForm from '../WebhookForm.vue';
import WebhookTestPing from '../WebhookTestPing.vue';
import WebhooksList from '../WebhooksList.vue';
import type { ManagedWebhook } from '../types';

const toast = vi.hoisted(() => vi.fn());
vi.mock('#imports', async (importOriginal) => ({
    ...await importOriginal<object>(),
    useToast: () => ({ add: toast }),
    useFetch: () => ({
        data: ref(null), pending: ref(false), error: ref(null), status: ref('success'), refresh: vi.fn(), clear: vi.fn(),
    }),
}));
vi.mock('~/components/ui/AppModal.vue', () => ({
    default: { template: '<div><slot /><slot name="footer" /></div>' },
}));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { value: { appAccessAllowed: true, session: {} } } }),
}));

const Button = { template: '<button type="button"><slot /></button>' };
const Input = defineComponent({
    props: ['modelValue'], emits: ['update:modelValue'],
    template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
});
// Nuxt UI renders its menu with these primitives, passing each item's value through.
const SelectMenu = defineComponent({
    components: { ComboboxRoot, ComboboxContent, ComboboxItem },
    props: ['modelValue', 'items'], emits: ['update:modelValue'],
    template: `<ComboboxRoot open :model-value="modelValue" @update:model-value="$emit('update:modelValue', $event)">
        <ComboboxContent><ComboboxItem v-for="item in items" :key="item.value" :value="item.value">{{ item.label }}</ComboboxItem></ComboboxContent>
    </ComboboxRoot>`,
});

const webhook: ManagedWebhook = {
    id: 'wh-1', scope: 'user', user_id: 'user-1', workspace_id: 'ws-1', url: 'https://example.com/hook', label: 'Main',
    events: ['thread.created'], custom_hooks: [], enabled: true, health: 'failing', created_at: 1, updated_at: 1,
};
const fetchMock = vi.fn();
let wrapper: VueWrapper | undefined;

function mountForm(props: Record<string, unknown> = {}) {
    wrapper = mount(WebhookForm, {
        props: { open: true, ...props },
        attachTo: document.body,
        global: { stubs: { UButton: Button, UInput: Input, USelectMenu: SelectMenu, UCheckbox: true, UAlert: true } },
    });
    return wrapper;
}
const button = (label: string) => wrapper!.findAll('button').find(item => item.text() === label);

async function create() {
    fetchMock.mockResolvedValueOnce({ webhook, signing_secret: 'whs_once' });
    await wrapper!.get('input').setValue('https://example.com/hook');
    await button('Select All')!.trigger('click');
    await button('Create Webhook')!.trigger('click');
    await flushPromises();
}

beforeEach(() => {
    fetchMock.mockReset();
    toast.mockReset();
    for (const [name, value] of Object.entries({
        $fetch: fetchMock, nextTick, onBeforeUnmount, useId, useApiError, useToast: () => ({ add: toast }),
    })) vi.stubGlobal(name, value);
});

afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('webhook form', () => {
    it('lets an administrator choose a workspace', async () => {
        mountForm({ admin: true, workspaces: [{ id: 'ws-1', name: 'Team' }] });
        const options = wrapper!.findAll('[role="option"]');
        expect(options.map(option => option.text())).toEqual(['All workspaces', 'Team']);
        await create();
        expect(fetchMock.mock.calls[0]![1].body.workspace_id).toBeNull();
    });

    it('keeps the workspace of a webhook that is missing from the listed workspaces', async () => {
        mountForm({ admin: true, workspaces: [], webhook: { ...webhook, scope: 'admin', workspace_id: 'ws-101' } });
        expect(wrapper!.findAll('[role="option"]').map(option => option.text())).toContain('ws-101');
        fetchMock.mockResolvedValueOnce({ webhook });
        await button('Save Changes')!.trigger('click');
        expect(fetchMock.mock.calls[0]![1].body.workspace_id).toBe('ws-101');
    });

    it('shows a new signing secret without offering to create the webhook again', async () => {
        mountForm();
        await create();
        expect(wrapper!.text()).toContain('whs_once');
        expect(button('Create Webhook')).toBeUndefined();
        expect(button('Done')).toBeDefined();
        // The panel is above a long form, so focus brings it into view.
        expect(document.activeElement?.textContent).toContain('whs_once');
    });

    it('says when the signing secret could not be copied', async () => {
        vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
        mountForm();
        await create();
        await button('Copy')!.trigger('click');
        await flushPromises();
        expect(toast).toHaveBeenCalledWith(expect.objectContaining({ color: 'error' }));
    });
});

describe('webhook list', () => {
    it('describes delivery health in words', () => {
        wrapper = mount(WebhooksList, {
            props: { webhooks: [webhook], loading: false, errorMessage: null },
            global: { stubs: { UButton: Button, UBadge: true, UAlert: true } },
        });
        expect(wrapper.get('[role="img"]').attributes('aria-label')).toBe('Delivery health: failing');
    });

    it('dismisses a test result after ten seconds', async () => {
        vi.useFakeTimers();
        wrapper = mount(WebhookTestPing, {
            props: { result: { webhookId: 'wh-1', success: true, statusCode: 200, durationMs: 5, error: null } },
            global: { stubs: { UAlert: true } },
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(wrapper.emitted('dismiss')).toHaveLength(1);
    });

    it('asks for the state the button names, even when the list is stale', async () => {
        const scope = effectScope();
        const manager = scope.run(() => useManagedWebhooks({
            endpoint: '/api/webhooks', loadErrorMessage: '', deleteErrorMessage: '', updateErrorMessage: '', testErrorMessage: '',
        }))!;
        fetchMock.mockResolvedValueOnce({});
        await manager.toggleWebhook(webhook);
        scope.stop();
        expect(fetchMock).toHaveBeenCalledWith('/api/webhooks/wh-1/toggle', expect.objectContaining({ body: { enabled: false } }));
    });
});
