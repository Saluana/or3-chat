import { $fetch } from 'ofetch';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import type { ProConnection, ProFailure, ProRole } from '~~/shared/pro/connection';
import { ADMIN_HEADERS } from './useAdminExtensions';
import { useConfirmDialog } from './useConfirmDialog';

function message(code: ProFailure['code'] | undefined) {
    switch (code) {
        case 'pro-link-changed':
            return 'The connection changed. Refresh status before continuing.';
        case 'pro-rate-limited':
            return 'Too many attempts. Wait a few minutes before trying again.';
        case 'pro-invalid-input':
            return 'Check the label and environment, then try again.';
        case 'pro-storage':
            return 'Check that the server can write to its persistent admin directory, then refresh status.';
        case 'pro-invalid-response':
            return 'Marketplace returned unexpected details. Refresh status and check the registry address.';
        case 'pro-unconfigured':
            return 'Check the registry address and encryption key on the server, then refresh status.';
        case 'pro-pairing-unavailable':
            return 'This code is unavailable. Start a new connection.';
        default:
            return 'Could not verify the connection. Refresh status to resume safely.';
    }
}

// Component-local only. Pairing data must never enter Nuxt payloads or persisted state.
export function useProConnection() {
    const connection = shallowRef<ProConnection>();
    const view = computed(() =>
        connection.value?.state === 'unconfigured' ? undefined : connection.value
    );
    const error = ref('');
    const busy = ref(false);
    const label = ref('');
    const role = ref<ProRole>('production');
    const { confirm } = useConfirmDialog();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const isDisposed = () => disposed;

    async function request(
        action: '' | 'connect' | 'poll' | 'disconnect',
        body?: Record<string, unknown>
    ) {
        if (busy.value || disposed) return;
        clearTimeout(timer);
        busy.value = true;
        error.value = '';
        try {
            const path = '/api/admin/pro' + (action ? '/' + action : '');
            const data = await $fetch<ProConnection>(path, {
                method: action ? 'POST' : 'GET',
                headers: ADMIN_HEADERS,
                cache: 'no-store',
                redirect: 'error',
                timeout: 35_000,
                retry: 0,
                ...(action ? { body: { revision: view.value?.revision, ...body } } : {}),
            });
            if (isDisposed()) return;
            if (!connection.value && data.state !== 'unconfigured' && data.link) {
                role.value = data.link.role;
                label.value = data.link.label;
            }
            connection.value = data;
            const pairing = view.value?.pairing;
            if (pairing) {
                label.value = pairing.label;
                role.value = pairing.role;
                const delay = Math.min(pairing.retryAfterMs, Date.parse(pairing.expiresAt) - Date.now());
                timer = setTimeout(() => void request('poll'), Math.max(1000, delay));
            }
        } catch (cause) {
            if (isDisposed()) return;
            const response = cause as { status?: number; data?: { error?: ProFailure } };
            if (response.status === 404) {
                connection.value = { state: 'unconfigured' };
            } else if (response.status === 401 || response.status === 403) {
                connection.value = undefined;
                error.value = 'Sign in again as the site owner, then refresh status.';
            } else {
                error.value = message(response.data?.error?.code);
            }
        } finally {
            busy.value = false;
        }
    }

    async function connect() {
        const current = view.value;
        if (!current || busy.value || !label.value.trim()) return;
        const replace = !!current.link || current.state === 'unreadable';
        if (
            replace &&
            !(await confirm({
                title: 'Replace this server connection?',
                message:
                    'Confirm the existing site and environment in Marketplace. When pairing succeeds, this server will stop using its previous connection. Purchases and installed tools stay in place.',
                confirmText: 'Start replacement',
                danger: true,
            }))
        )
            return;
        if (current === view.value)
            await request('connect', { role: role.value, label: label.value.trim(), replace });
    }
    async function disconnect() {
        const current = view.value;
        if (
            !current ||
            busy.value ||
            !(await confirm({
                title: 'Disconnect this server?',
                message:
                    'This stops new Pro requests and asks Marketplace to revoke access. Your site keeps its purchases, installed tools and data. You can reconnect later.',
                confirmText: 'Disconnect',
                danger: true,
            }))
        )
            return;
        if (current === view.value) await request('disconnect');
    }
    const refresh = () => request('');
    onMounted(refresh);
    onBeforeUnmount(() => {
        disposed = true;
        clearTimeout(timer);
        connection.value = undefined;
    });
    return {
        connection,
        view,
        error,
        busy,
        label,
        role,
        refresh,
        connect,
        disconnect,
        acknowledge: () => request('disconnect', { acknowledgeRevocation: true }),
        cancel: () => request('disconnect', { cancelPairing: true }),
    };
}
