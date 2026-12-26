import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { computed, onScopeDispose, ref, watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { privateCacheEpoch, subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { useFetch, useToast } from '#imports';
import type {
    ManagedWebhook,
    ManagedWebhookTestResult,
    ManagedWorkspaceOption,
} from '~/components/dashboard/webhooks/types';
import { useApiError } from '~/composables/useApiError';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';

export interface ManagedWebhooksWorkspaceOptionsConfig {
    endpoint: '/api/admin/workspaces';
    query?: Record<string, string>;
}

export interface ManagedWebhooksBulkDisableConfig {
    endpoint: '/api/webhooks/disable-all';
    confirmMessage: string;
    successTitle: string;
    successDescription: (disabled: number) => string;
    failureDescription: string;
}

type WebhookEndpoint = '/api/webhooks' | '/api/admin/webhooks';

/** Admin and user routes are guarded by different mutation intent headers. */
export function webhookMutationHeaders(
    endpoint: WebhookEndpoint | ManagedWebhooksBulkDisableConfig['endpoint']
): Record<string, string> {
    const intent: Record<string, string> = endpoint === '/api/admin/webhooks'
        ? ADMIN_HEADERS
        : { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT };
    return { ...intent, 'Content-Type': 'application/json' };
}

export interface UseManagedWebhooksOptions {
    endpoint: WebhookEndpoint;
    loadErrorMessage: string;
    deleteErrorMessage: string;
    updateErrorMessage: string;
    testErrorMessage: string;
    workspaceOptions?: ManagedWebhooksWorkspaceOptionsConfig;
    bulkDisable?: ManagedWebhooksBulkDisableConfig;
}

export function useManagedWebhooks(options: UseManagedWebhooksOptions) {
    const toast = useToast();
    const { getMessage } = useApiError();

    const formOpen = ref(false);
    const logsOpen = ref(false);
    const editingWebhook = ref<ManagedWebhook | null>(null);
    const activeLogWebhook = ref<ManagedWebhook | null>(null);
    const bulkDisabling = ref(false);
    const testingId = ref<string | null>(null);
    const testResult = ref<ManagedWebhookTestResult | null>(null);

    const { data: session } = useSessionContext({ autoLoad: false });
    const changing = ref(false);
    const owner = computed(() => {
        const value = session.value?.session;
        return JSON.stringify([value?.user?.id, value?.workspace?.id, value?.role,
            value?.authorizationRevision, value?.authenticated, value?.deploymentAdmin, session.value?.appAccessAllowed]);
    });
    let revision = 0;
    const scopeRevision = ref(0);
    const resolved = ref(false);
    // Return both reactive requests immediately. Selector options can arrive later.
    const webhookRequest = useFetch<{ webhooks?: ManagedWebhook[] } | null>(options.endpoint, {
        credentials: 'include',
        default: () => ({ webhooks: [] }),
    });
    const workspaceRequest = options.workspaceOptions
        ? useFetch<{ items?: Array<{ id: string; name: string }> } | null>(
              options.workspaceOptions.endpoint,
              {
                  credentials: 'include',
                  server: false,
                  lazy: true,
                  query: options.workspaceOptions.query,
                  default: () => ({ items: [] }),
              }
          )
        : null;
    function invalidate() {
        scopeRevision.value = ++revision;
        resolved.value = false;
        webhookRequest.clear();
        workspaceRequest?.clear();
        editingWebhook.value = activeLogWebhook.value = null;
        formOpen.value = logsOpen.value = false;
        testResult.value = null;
        testingId.value = null;
        changing.value = bulkDisabling.value = false;
    }
    watch(webhookRequest.status, status => {
        if (status === 'success') resolved.value = true;
    }, { immediate: true, flush: 'sync' });
    function reload() {
        if (session.value?.appAccessAllowed || options.endpoint === '/api/admin/webhooks') {
            void webhookRequest.refresh();
            void workspaceRequest?.refresh();
        }
    }
    let epoch = privateCacheEpoch();
    const stop = subscribePrivateCacheReset(() => {
        invalidate();
        const cleared = epoch !== privateCacheEpoch();
        epoch = privateCacheEpoch();
        // A clear ends the app session's data. Admin requests are authorized by
        // the admin session, and startup clears caches when there is no app
        // session, so without a reload the admin list stays on its loading placeholders.
        if (!cleared || options.endpoint === '/api/admin/webhooks') reload();
    });
    onScopeDispose(() => { revision++; stop(); });
    watch(owner, () => { invalidate(); reload(); }, { flush: 'sync' });
    const { data, pending, error, refresh } = webhookRequest;
    const busy = computed(() => pending.value || changing.value || bulkDisabling.value || !!testingId.value);

    const webhooks = computed(() => data.value?.webhooks ?? []);
    const workspaceOptions = computed<ManagedWorkspaceOption[]>(() => {
        if (!workspaceRequest) {
            return [];
        }

        return (workspaceRequest.data.value?.items ?? []).map((workspace) => ({
            id: workspace.id,
            name: workspace.name,
        }));
    });
    const errorMessage = computed(() =>
        error.value ? getMessage(error.value, options.loadErrorMessage) : null
    );

    function openCreate() {
        editingWebhook.value = null;
        formOpen.value = true;
    }

    function openEdit(webhook: ManagedWebhook) {
        editingWebhook.value = webhook;
        formOpen.value = true;
    }

    function openLogs(webhook: ManagedWebhook) {
        activeLogWebhook.value = webhook;
        logsOpen.value = true;
    }

    async function handleSaved() {
        await refresh();
    }

    async function deleteWebhook(webhook: ManagedWebhook) {
        if (busy.value) return;
        if (!window.confirm(`Delete "${webhook.label || webhook.url}"?`)) {
            return;
        }

        changing.value = true;
        const request = revision;
        try {
            await $fetch<void, `${WebhookEndpoint}/${string}`>(`${options.endpoint}/${webhook.id}`, {
                method: 'DELETE',
                headers: webhookMutationHeaders(options.endpoint),
                credentials: 'include',
            });
            if (request !== revision) return;
            if (activeLogWebhook.value?.id === webhook.id) {
                logsOpen.value = false;
                activeLogWebhook.value = null;
            }
            await refresh();
        } catch (fetchError: unknown) {
            if (request !== revision) return;
            toast.add({
                title: 'Delete failed',
                description: getMessage(fetchError, options.deleteErrorMessage),
                color: 'error',
            });
        } finally {
            if (request === revision) changing.value = false;
        }
    }

    async function toggleWebhook(webhook: ManagedWebhook) {
        if (busy.value) return;
        changing.value = true;
        const request = revision;
        try {
            await $fetch<void, `${WebhookEndpoint}/${string}/toggle`>(`${options.endpoint}/${webhook.id}/toggle`, {
                method: 'POST',
                headers: webhookMutationHeaders(options.endpoint),
                credentials: 'include',
                // The list may be stale, so send the state the button named.
                body: { enabled: !webhook.enabled },
            });
            if (request !== revision) return;
            await refresh();
        } catch (fetchError: unknown) {
            if (request !== revision) return;
            toast.add({
                title: 'Update failed',
                description: getMessage(fetchError, options.updateErrorMessage),
                color: 'error',
            });
        } finally {
            if (request === revision) changing.value = false;
        }
    }

    async function disableAll() {
        if (busy.value || !options.bulkDisable) {
            return;
        }

        if (!window.confirm(options.bulkDisable.confirmMessage)) {
            return;
        }

        bulkDisabling.value = true;
        const request = revision;
        try {
            const result = await $fetch<{ disabled: number }, ManagedWebhooksBulkDisableConfig['endpoint']>(
                options.bulkDisable.endpoint,
                {
                    method: 'POST',
                    headers: webhookMutationHeaders(options.bulkDisable.endpoint),
                    credentials: 'include',
                }
            );
            if (request !== revision) return;
            testResult.value = null;
            await refresh();
            if (request !== revision) return;
            toast.add({
                title: options.bulkDisable.successTitle,
                description: options.bulkDisable.successDescription(result.disabled),
                color: 'success',
            });
        } catch (fetchError: unknown) {
            if (request !== revision) return;
            toast.add({
                title: 'Bulk disable failed',
                description: getMessage(
                    fetchError,
                    options.bulkDisable.failureDescription
                ),
                color: 'error',
            });
        } finally {
            if (request === revision) bulkDisabling.value = false;
        }
    }

    async function sendTestPing(webhook: ManagedWebhook) {
        if (busy.value) return;
        testingId.value = webhook.id;
        testResult.value = null;

        const request = revision;
        try {
            const result = await $fetch<
                Omit<ManagedWebhookTestResult, 'webhookId'>,
                `${WebhookEndpoint}/${string}/test`
            >(`${options.endpoint}/${webhook.id}/test`, {
                method: 'POST',
                headers: webhookMutationHeaders(options.endpoint),
                credentials: 'include',
            });
            if (request !== revision) return;
            testResult.value = {
                webhookId: webhook.id,
                ...result,
            };
            await refresh();
        } catch (fetchError: unknown) {
            if (request !== revision) return;
            toast.add({
                title: 'Test ping failed',
                description: getMessage(fetchError, options.testErrorMessage),
                color: 'error',
            });
        } finally {
            if (request === revision) testingId.value = null;
        }
    }

    return {
        activeLogWebhook,
        bulkDisabling,
        busy,
        scopeRevision,
        initialLoading: computed(() => (pending.value || webhookRequest.status.value === 'idle') && !resolved.value),
        deleteWebhook,
        disableAll,
        editingWebhook,
        errorMessage,
        formOpen,
        handleSaved,
        logsOpen,
        openCreate,
        openEdit,
        openLogs,
        pending,
        refresh,
        sendTestPing,
        testResult,
        testingId,
        toggleWebhook,
        webhooks,
        workspaceOptions,
    };
}
