import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { BillingInterval, BillingStatus } from '../types';
import { $fetch } from 'ofetch';

// Bound the lifetime of a held billing result even if auth never commits.
const BILLING_RESULT_WAIT_MS = 10_000;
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
    let controller: AbortController | undefined;
    let reconciling = false;
    let identity = new AbortController();

    // applyWorkspaceHome may replace the payload during a vetoed check. Only
    // a committed validation replaces the nested session. Fence work spanning
    // a veto or error, even if the check finishes before billing responds.
    let checkingSession = session.data.value?.session;
    let failedChecks = 0;
    watch(session.pending, pending => {
        if (pending) checkingSession = session.data.value?.session;
        else if (session.error.value || session.data.value?.session === checkingSession) failedChecks++;
    }, { flush: 'sync' });

    // Leave the auth owner's request in charge and bound the time we wait.
    function waitForCommit(signal: AbortSignal) {
        if (signal.aborted) return false;
        return new Promise<boolean>(resolve => {
            const finish = () => {
                stop();
                clearTimeout(timer);
                signal.removeEventListener('abort', finish);
                resolve(!signal.aborted && !session.pending.value);
            };
            const stop = watch(session.pending, pending => { if (!pending) finish(); });
            const timer = setTimeout(finish, BILLING_RESULT_WAIT_MS);
            signal.addEventListener('abort', finish, { once: true });
        });
    }

    function resetBilling() {
        identity.abort();
        identity = new AbortController();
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
        const { signal } = controller;
        const failuresAtStart = failedChecks;
        reconciling = reconcile;
        try {
            const next = await $fetch<BillingStatus>(`/api/billing/${reconcile ? 'refresh' : 'status'}`, {
                method: reconcile ? 'POST' : 'GET',
                headers: { 'x-or3-account-id': owner, ...(reconcile ? { 'x-or3-cloud-intent': 'mutation' } : {}) },
                ...(reconcile ? { body: {} } : {}),
                signal, retry: 0,
            });
            if (request !== generation || userId.value !== owner) return;
            if (next.userId !== owner) return recoverAccount(statusError);
            const joining = session.pending.value;
            const confirmed = !joining || await waitForCommit(signal);
            if (request !== generation || userId.value !== owner) return;
            if (!confirmed || session.pending.value || failedChecks !== failuresAtStart) throw new Error('Session not confirmed');
            receivedStatus.value = next;
            error.value = '';
            const access = session.data.value?.cloudAccess;
            const expiresAt = next.accessExpiresAt ?? (next.state === 'active' ? next.paidUntil : next.trialEndsAt);
            if (!joining && (reconcile || access?.enabled !== next.allowed || access.expiresAt !== expiresAt)) {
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
        identity.abort();
        generation++;
        controller?.abort();
        if (timer) clearInterval(timer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus);
    });
    async function redirect(action: 'checkout' | 'portal', interval: BillingInterval = 'year') {
        if (busy.value || !userId.value) return;
        const owner = userId.value;
        const { signal } = identity;
        const failuresAtStart = failedChecks;
        busy.value = true;
        error.value = '';
        try {
            const result = await $fetch<{ url: string }>(`/api/billing/${action}`, {
                method: 'POST', headers: { 'x-or3-account-id': owner, 'x-or3-cloud-intent': 'mutation' },
                body: action === 'checkout' ? { interval, offerId: status.value?.offer?.id } : {}, retry: 0,
            });
            const confirmed = !session.pending.value || await waitForCommit(signal);
            if (owner !== userId.value || signal.aborted) return;
            if (!confirmed || session.pending.value || failedChecks !== failuresAtStart) throw new Error('Session not confirmed');
            const url = new URL(result.url);
            if (url.protocol !== 'https:' || !['checkout.stripe.com', 'billing.stripe.com'].includes(url.hostname)) throw new Error('Unexpected billing URL');
            window.location.assign(url.href);
        } catch (cause) {
            if (owner === userId.value && !signal.aborted) await handleFailure(cause, redirectError);
        } finally { if (owner === userId.value && !signal.aborted) busy.value = false; }
    }
    return { status, userId, error, busy, refresh, redirect };
}
