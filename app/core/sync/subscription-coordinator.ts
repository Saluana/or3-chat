/**
 * One incoming gateway subscription per shared workspace database/account.
 * Dexie propagates committed changes to the other same-origin windows; outbox
 * managers remain independent so local edits never wait for ownership.
 */
interface SubscriptionLifecycle {
    nudge?(): void;
    start(): Promise<void>;
    stop(): Promise<void>;
}

const wakes = new WeakMap<SubscriptionLifecycle, () => void>();

export function nudgeSubscription(subscription: SubscriptionLifecycle) {
    const wake = wakes.get(subscription);
    if (wake) wake();
    else subscription.nudge?.();
}

export async function startCoordinatedSubscription(
    key: string,
    subscription: SubscriptionLifecycle,
    isCurrent: () => boolean = () => true
): Promise<() => Promise<void>> {
    // Web Locks are missing in older browsers and insecure contexts.
    const locks = navigator.locks as LockManager | undefined;
    if (!locks) {
        await subscription.start();
        return () => subscription.stop();
    }

    let active = true;
    let pageActive = true;
    let fallback = false;
    let firstAttempt = true;
    let ready!: () => void;
    const initialReady = new Promise<void>(resolve => { ready = resolve; });
    let releaseOwner: (() => void) | undefined;
    let pending: { abort: AbortController; done: Promise<void> } | undefined;
    // A workspace switch can cancel startup before the browser answers the lock request.
    const eligible = () => active && isCurrent() && pageActive &&
        document.visibilityState !== 'hidden' && navigator.onLine !== false;

    // Only the lock holder may read the gateway. Followers send no data.
    let channel: BroadcastChannel | undefined;
    try {
        channel = new BroadcastChannel('or3:sync-subscription:v1:' + key);
        channel.onmessage = event => {
            if (event.data === 'wake' && releaseOwner && eligible()) subscription.nudge?.();
        };
    } catch { /* Polling remains available in restricted contexts. */ }
    wakes.set(subscription, () => {
        if (!active) return;
        if (fallback || releaseOwner) subscription.nudge?.();
        else {
            try { channel?.postMessage('wake'); } catch { /* best effort */ }
        }
    });

    const removeListeners = () => {
        document.removeEventListener('visibilitychange', reconcile);
        window.removeEventListener('online', reconcile);
        window.removeEventListener('offline', reconcile);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
    };

    const acquire = () => {
        if (pending || fallback || !eligible()) return;
        const request = { abort: new AbortController(), done: Promise.resolve() };
        pending = request;
        let granted = false;
        let follow = false;
        const initial = firstAttempt;
        firstAttempt = false;
        // The first attempt distinguishes an owner (retain bootstrap-before-
        // outbox ordering) from a follower (never wait for another window).
        request.done = Promise.resolve().then(() => locks.request<void>(
            `or3:sync-subscription:v1:${key}`,
            initial ? { ifAvailable: true } : { signal: request.abort.signal },
            async lock => {
                if (!lock) { follow = true; ready(); return; }
                granted = true;
                if (!eligible()) { ready(); return; }
                let released = false;
                let stop: Promise<void> | undefined;
                let finish!: () => void;
                const releasedPromise = new Promise<void>(resolve => { finish = resolve; });
                const release = () => {
                    if (released) return;
                    released = true;
                    // Fence an in-flight bootstrap immediately, before yielding
                    // ownership. Keep the lock until its asynchronous work ends.
                    stop = subscription.stop().catch(error => {
                        console.error('[sync] Shared subscription cleanup failed:', error);
                    });
                    finish();
                };
                releaseOwner = release;
                try {
                    await subscription.start();
                    ready();
                    await releasedPromise;
                } finally {
                    ready();
                    release();
                    await stop;
                    if (releaseOwner === release) releaseOwner = undefined;
                }
            }
        )).catch(async error => {
            if (request.abort.signal.aborted) { ready(); return; }
            if (granted) {
                // SubscriptionManager owns connection retries; never spin a
                // second ownership/recovery loop after a lifecycle failure.
                console.error('[sync] Shared subscription failed:', error);
                ready();
                return;
            }
            // Restricted browser contexts can expose locks but refuse access.
            // Preserve the original per-window transport in that case.
            fallback = true;
            removeListeners();
            if (active && isCurrent()) {
                try { await subscription.start(); }
                catch (failure) { console.error('[sync] Subscription fallback failed:', failure); }
            }
            ready();
        }).finally(() => {
            if (pending === request) pending = undefined;
            if ((follow || request.abort.signal.aborted) && eligible()) acquire();
        });
    };

    function reconcile(): void {
        if (fallback) return;
        if (eligible()) acquire();
        else {
            pending?.abort.abort();
            releaseOwner?.();
        }
    }
    function onPageHide(): void { pageActive = false; reconcile(); }
    function onPageShow(): void { pageActive = true; reconcile(); }

    document.addEventListener('visibilitychange', reconcile);
    window.addEventListener('online', reconcile);
    window.addEventListener('offline', reconcile);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    acquire();
    if (!eligible()) ready();
    await initialReady;

    return async () => {
        active = false;
        wakes.delete(subscription);
        channel?.close();
        removeListeners();
        pending?.abort.abort();
        releaseOwner?.();
        await pending?.done;
        if (fallback) await subscription.stop();
    };
}
