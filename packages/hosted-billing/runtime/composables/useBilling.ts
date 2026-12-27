import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { BillingInterval, BillingStatus } from '../types';
import { $fetch } from 'ofetch';

const statusError = 'Could not check your subscription. Please try again.';
const redirectError = 'Could not open billing. Please try again or contact support.';

export function useBilling() {
    const session = useSessionContext();
    const userId = computed(() => session.data.value?.session?.user?.id);
    const receivedStatus = ref<BillingStatus | null>(null);
    const now = ref(Date.now());
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const armDeadline = () => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        now.value = Date.now();
        const value = receivedStatus.value;
        const deadline = value?.accessExpiresAt ?? (value?.state === 'active' ? value.paidUntil : value?.trialEndsAt ?? 0);
        if (value?.allowed && deadline > now.value) deadlineTimer = setTimeout(armDeadline, Math.min(deadline - now.value + 1, 2_147_483_647));
    };
    watch(receivedStatus, armDeadline);
    const status = computed<BillingStatus | null>(() => {
        const value = receivedStatus.value;
        if (!value?.allowed) return value;
        const deadline = value.accessExpiresAt ?? (value.state === 'active' ? value.paidUntil : value.trialEndsAt);
        return deadline <= now.value ? { ...value, allowed: false,
            state: value.paidUntil ? 'payment_required' : 'expired', storageLimitBytes: 0 } : value;
    });
    const error = ref('');
    const busy = ref(false);
    let generation = 0;
    let identityGeneration = 0;
    let controller: AbortController | undefined;
    let reconciling = false;

    function resetBilling() {
        identityGeneration++;
        generation++;
        controller?.abort();
        reconciling = false;
        receivedStatus.value = null;
        error.value = '';
        busy.value = false;
    }

    async function recoverAccount(message: string) {
        // A mismatch also invalidates any earlier redirect or status still in flight.
        resetBilling();
        error.value = message;
        // Join an ongoing identity check and never replay a billing action.
        await session.refresh({ dedupe: 'defer' }).catch(() => undefined);
    }

    async function handleFailure(cause: unknown, message: string) {
        if ((cause as { statusCode?: number } | null)?.statusCode === 401) {
            await recoverAccount(message);
        } else error.value = message;
    }

    async function refresh(reconcile = false) {
        const owner = userId.value;
        if (typeof window === 'undefined' || !owner) return;
        // Mount, focus and interval reads must not cancel a Checkout return or
        // an explicit refresh that is checking the current Stripe state.
        if (!reconcile && reconciling) return;
        const request = ++generation;
        controller?.abort();
        controller = new AbortController();
        reconciling = reconcile;
        try {
            const next = await $fetch<BillingStatus>(`/api/billing/${reconcile ? 'refresh' : 'status'}`, {
                method: reconcile ? 'POST' : 'GET',
                headers: { 'x-or3-account-id': owner, ...(reconcile ? { 'x-or3-cloud-intent': 'mutation' } : {}) },
                ...(reconcile ? { body: {} } : {}),
                signal: controller.signal, retry: 0,
            });
            if (request !== generation || userId.value !== owner) return;
            if (next.userId !== owner) return recoverAccount(statusError);
            receivedStatus.value = next;
            error.value = '';
            const access = session.data.value?.cloudAccess;
            const expiresAt = next.accessExpiresAt ?? (next.state === 'active' ? next.paidUntil : next.trialEndsAt);
            if (reconcile || access?.enabled !== next.allowed || access.expiresAt !== expiresAt) {
                await session.refresh().catch(() => {
                    if (request === generation && userId.value === owner) error.value = statusError;
                });
            }
        } catch (cause) {
            if (request === generation && userId.value === owner) await handleFailure(cause, statusError);
        } finally { if (request === generation) reconciling = false; }
    }
    watch(userId, () => {
        resetBilling();
        void refresh();
    });
    let timer: ReturnType<typeof setInterval> | undefined;
    const onFocus = () => { void refresh(); };
    onMounted(() => {
        void refresh();
        timer = setInterval(() => { if (!document.hidden && !busy.value) void refresh(); }, 60_000);
        window.addEventListener('focus', onFocus);
    });
    onScopeDispose(() => {
        identityGeneration++;
        generation++;
        controller?.abort();
        if (timer) clearInterval(timer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus);
    });
    async function redirect(action: 'checkout' | 'portal', interval: BillingInterval = 'year') {
        if (busy.value || !userId.value) return;
        const owner = userId.value;
        const identity = identityGeneration;
        busy.value = true;
        error.value = '';
        try {
            const result = await $fetch<{ url: string }>(`/api/billing/${action}`, {
                method: 'POST', headers: { 'x-or3-account-id': owner, 'x-or3-cloud-intent': 'mutation' },
                body: action === 'checkout' ? { interval, offerId: status.value?.offer?.id } : {}, retry: 0,
            });
            if (owner !== userId.value || identity !== identityGeneration) return;
            const url = new URL(result.url);
            if (url.protocol !== 'https:' || !['checkout.stripe.com', 'billing.stripe.com'].includes(url.hostname)) throw new Error('Unexpected billing URL');
            window.location.assign(url.href);
        } catch (cause) {
            if (owner === userId.value && identity === identityGeneration) await handleFailure(cause, redirectError);
        } finally { if (owner === userId.value && identity === identityGeneration) busy.value = false; }
    }
    return { status, userId, error, busy, refresh, redirect };
}
