import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { ComboboxContent, ComboboxItem, ComboboxRoot } from 'reka-ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, effectScope, nextTick, onBeforeUnmount, ref, useId } from 'vue';
import { useApiError } from '~/composables/useApiError';
import { useManagedWebhooks } from '~/composables/webhooks/useManagedWebhooks';
import { clearPrivateCaches } from '~/utils/private-cache-reset';
import { requireAdminMutation } from '~~/server/admin/guard';
import { requireSameOriginMutation } from '~~/server/utils/security/mutation-guard';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import type { H3Event } from 'h3';
import WebhookForm from '../WebhookForm.vue';
import WebhookTestPing from '../WebhookTestPing.vue';
import WebhooksList from '../WebhooksList.vue';
import type { ManagedWebhook } from '../types';

const toast = vi.hoisted(() => vi.fn());
const requests = vi.hoisted(() => [] as { url: string; refresh: () => void; clear: () => void }[]);
vi.mock('#imports', async (importOriginal) => ({
    ...await importOriginal<object>(),
    useToast: () => ({ add: toast }),
    useRuntimeConfig: () => ({ security: { proxy: {} } }),
    useFetch: (url: string) => {
        const request = { url, refresh: vi.fn(), clear: vi.fn() };
        requests.push(request);
        return { data: ref(null), pending: ref(false), error: ref(null), status: ref('success'), ...request };
    },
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

describe('webhook mutation intent', () => {
    // Runs the server guard against exactly the headers the client sends.
    const clientEvent = (method: string, headers: Record<string, string>) => ({
        method,
        node: { req: { headers: {
            host: 'or3.test', origin: 'http://or3.test',
            ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])),
        } } },
    }) as unknown as H3Event;
    const userGuard = (event: H3Event) => requireSameOriginMutation(event, {
        intentHeader: 'x-or3-cloud-intent', intentValue: CLOUD_MUTATION_INTENT, requireJson: true,
    });

    async function sendEveryMutation(admin: boolean) {
        vi.stubGlobal('confirm', () => true);
        const endpoint = admin ? '/api/admin/webhooks' as const : '/api/webhooks' as const;
        const record = { ...webhook, scope: admin ? 'admin' as const : 'user' as const };
        for (const props of [{ admin }, { admin, webhook: record }]) {
            mountForm(props);
            if (props.webhook) {
                fetchMock.mockResolvedValueOnce({ webhook: record });
                await button('Save Changes')!.trigger('click');
                await flushPromises();
            } else {
                await create();
            }
            wrapper!.unmount();
            wrapper = undefined;
        }
        const scope = effectScope();
        const manager = scope.run(() => useManagedWebhooks({
            endpoint, loadErrorMessage: '', deleteErrorMessage: '', updateErrorMessage: '', testErrorMessage: '',
            bulkDisable: admin ? undefined : {
                endpoint: '/api/webhooks/disable-all', confirmMessage: '', successTitle: '',
                successDescription: () => '', failureDescription: '',
            },
        }))!;
        fetchMock.mockResolvedValue({ disabled: 1 });
        await manager.toggleWebhook(record);
        await manager.sendTestPing(record);
        await manager.deleteWebhook(record);
        await manager.disableAll();
        scope.stop();
        return fetchMock.mock.calls.map(([url, options]) => ({
            request: `${options.method} ${url}`,
            method: options.method as string,
            headers: options.headers as Record<string, string>,
        }));
    }

    it('passes the admin guard on every admin mutation', async () => {
        const sent = await sendEveryMutation(true);
        expect(sent.map(call => call.request)).toEqual([
            'POST /api/admin/webhooks',
            'PATCH /api/admin/webhooks/wh-1',
            'POST /api/admin/webhooks/wh-1/toggle',
            'POST /api/admin/webhooks/wh-1/test',
            'DELETE /api/admin/webhooks/wh-1',
        ]);
        for (const { method, headers } of sent) {
            expect(headers).toEqual({ 'x-or3-admin-intent': 'admin', 'Content-Type': 'application/json' });
            expect(() => requireAdminMutation(clientEvent(method, headers))).not.toThrow();
        }
    });

    it('keeps the cloud intent on every user mutation', async () => {
        const sent = await sendEveryMutation(false);
        expect(sent.map(call => call.request)).toEqual([
            'POST /api/webhooks',
            'PATCH /api/webhooks/wh-1',
            'POST /api/webhooks/wh-1/toggle',
            'POST /api/webhooks/wh-1/test',
            'DELETE /api/webhooks/wh-1',
            'POST /api/webhooks/disable-all',
        ]);
        for (const { method, headers } of sent) {
            expect(headers).toEqual({ 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT, 'Content-Type': 'application/json' });
            expect(() => userGuard(clientEvent(method, headers))).not.toThrow();
        }
    });
});

describe('webhook private cache clear', () => {
    // Startup clears private caches after hydration when there is no app session,
    // which is the normal state of the admin panel.
    it.each([
        { endpoint: '/api/admin/webhooks' as const, reloads: 1 },
        { endpoint: '/api/webhooks' as const, reloads: 0 },
    ])('clears $endpoint and reloads it $reloads times', ({ endpoint, reloads }) => {
        requests.length = 0;
        const scope = effectScope();
        scope.run(() => useManagedWebhooks({
            endpoint, loadErrorMessage: '', deleteErrorMessage: '', updateErrorMessage: '', testErrorMessage: '',
            workspaceOptions: endpoint === '/api/admin/webhooks' ? { endpoint: '/api/admin/workspaces' } : undefined,
        }));
        clearPrivateCaches();
        scope.stop();
        expect(requests.length).toBeGreaterThan(0);
        for (const request of requests) {
            expect(request.clear).toHaveBeenCalledTimes(1);
            expect(request.refresh).toHaveBeenCalledTimes(reloads);
        }
    });
});
