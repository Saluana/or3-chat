import type { Ref } from 'vue';
import { useState } from 'nuxt/app';
import type { SessionPayload } from '~/composables/auth/useSessionContext';

/** One budget for the boot response, provider recovery and session fetches. */
export const SESSION_CHECK_TIMEOUT_MS = 10_000;

/** Longest a boot response is reused; after that the first check refetches. */
const BOOT_SESSION_MAX_AGE_MS = 10_000;

type BootRateLimit = { rateLimited: true; retryAfter: string | null };

type BootSession = {
    at: number;
    response: Promise<SessionPayload | BootRateLimit | null>;
    controller?: AbortController;
};

/**
 * Start the session check while app scripts download. The head request owns a
 * deadline even if application initialization never reaches takeBootSession().
 */
export const BOOT_SESSION_SCRIPT =
    `(()=>{const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),${SESSION_CHECK_TIMEOUT_MS});window.__or3BootSession={at:Date.now(),controller,response:fetch('/api/auth/session',{cache:'no-store',credentials:'same-origin',headers:{accept:'application/json'},signal:controller.signal}).then(r=>r.ok?r.json():r.status===429?{rateLimited:true,retryAfter:r.headers.get('retry-after')}:null).catch(()=>null).finally(()=>clearTimeout(timer))}})()`;

function claimBootSession(): BootSession | null {
    const browser = (globalThis as { window?: { __or3BootSession?: BootSession } }).window;
    if (!browser) return null;
    const boot = browser.__or3BootSession;
    if (!boot) return null;
    delete browser.__or3BootSession;
    return boot;
}

/** An explicit identity check or offline transition supersedes even an unclaimed head request. */
export function discardBootSession(): void {
    claimBootSession()?.controller?.abort();
}

/**
 * Take a boot response once. Expired or failed responses leave the normal check
 * to the app; cancellation also stops the underlying head request when supported.
 */
export async function takeBootSession(signal?: AbortSignal): Promise<SessionPayload | null> {
    const boot = claimBootSession();
    if (!boot) return null;
    const remainingMs = BOOT_SESSION_MAX_AGE_MS - Math.max(0, Date.now() - boot.at);
    if (remainingMs <= 0) {
        boot.controller?.abort();
        return null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const boundary = new Promise<null>((resolve, reject) => {
        timer = setTimeout(() => {
            boot.controller?.abort();
            resolve(null);
        }, remainingMs);
        onAbort = () => {
            boot.controller?.abort(signal?.reason);
            reject(signal?.reason ?? new DOMException('Session check cancelled', 'AbortError'));
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
        const result = await Promise.race([boot.response, boundary]);
        if (result && 'rateLimited' in result) {
            const headers = new Headers();
            if (result.retryAfter) headers.set('retry-after', result.retryAfter);
            throw Object.assign(new Error('Too many session requests'), {
                statusCode: 429,
                response: { headers },
            });
        }
        return result;
    } finally {
        clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
}

/** Server-rendered marker: this document embeds a session payload checked for this request. */
const SSR_SESSION_VALIDATED_KEY = 'auth-session-ssr-validated';

/**
 * Hydration may only reuse the server's session check shortly after the
 * navigation started. Measured from the document's own timeline, so client
 * and server clock skew never matters.
 */
const SSR_SESSION_BOOT_WINDOW_MS = 60_000;

type BootNuxtApp = {
    isHydrating?: boolean;
    payload?: { serverRendered?: boolean; prerenderedAt?: number };
    hooks?: { hookOnce?: (name: 'app:suspense:resolve', callback: () => void) => unknown };
    runWithContext?: <T>(callback: () => T) => T;
};

/**
 * Server only: set the returned marker once the rendered payload holds a
 * successful session check. Resolve it while the Nuxt context is active.
 */
export function useSsrSessionValidatedMarker(): Ref<boolean> {
    return useState<boolean>(SSR_SESSION_VALIDATED_KEY, () => false);
}

/**
 * True while the client hydrates a document whose server render checked the
 * session for this navigation. The offline shell, prerendered pages, client
 * navigation and late hydration all fall back to a client check.
 */
export function isHydratingSsrSession(app: object | null | undefined): boolean {
    const nuxtApp = app as BootNuxtApp | null | undefined;
    if (import.meta.server || !nuxtApp?.isHydrating) return false;
    const payload = nuxtApp.payload;
    if (!payload?.serverRendered || payload.prerenderedAt) return false;
    try {
        if (useState<boolean>(SSR_SESSION_VALIDATED_KEY, () => false).value !== true) return false;
    } catch {
        return false;
    }
    const elapsed = typeof performance === 'undefined' ? 0 : performance.now();
    return elapsed < SSR_SESSION_BOOT_WINDOW_MS;
}

const signedOutBoots = new WeakMap<object, boolean>();

/**
 * True for the first hydration of a server-rendered page that the server found
 * signed out (the lock page, or guest access). Nothing workspace-scoped can be
 * used until a sign-in, which reloads the app, so workspace boot work may wait
 * until the page is interactive. Decided once per app so every plugin agrees.
 */
export function isSignedOutSsrBoot(nuxtApp: object | null | undefined): boolean {
    if (!nuxtApp || import.meta.server) return false;
    let signedOut = signedOutBoots.get(nuxtApp);
    if (signedOut === undefined) {
        let payload: SessionPayload | null = null;
        try {
            payload = useState<SessionPayload | null>('auth-session', () => null).value;
        } catch {
            payload = null;
        }
        signedOut = Boolean(payload && payload.session?.authenticated !== true && isHydratingSsrSession(nuxtApp));
        signedOutBoots.set(nuxtApp, signedOut);
    }
    return signedOut;
}

const deferredBootTasks = new WeakMap<object, Promise<void>[]>();

/**
 * Bound for background services of a signed-in page (sync, storage transfers,
 * logout cleanup): they start right after the first paint, never starved.
 */
export const SOON_BOOT_TASK_TIMEOUT_MS = 250;

/** Bound for work a signed-out page never needs before someone signs in. */
const IDLE_BOOT_TASK_TIMEOUT_MS = 1_000;

export type DeferBootTaskOptions = {
    /** Longest the browser may postpone the task once the page has rendered. */
    timeoutMs?: number;
    /**
     * False when settleDeferredBootTasks() must not wait for this task, such as
     * the background session check that itself settles the deferred work.
     */
    tracked?: boolean;
};

/**
 * Run non-critical boot work once the hydrated page has rendered and the
 * browser is idle (bounded, so a busy page cannot starve it). The task keeps
 * the Nuxt context. Failures are reported and never reach the caller.
 */
export function deferBootTask(
    app: object,
    label: string,
    task: () => unknown,
    { timeoutMs = IDLE_BOOT_TASK_TIMEOUT_MS, tracked = true }: DeferBootTaskOptions = {},
): Promise<void> {
    const nuxtApp = app as BootNuxtApp;
    const { settled, run } = trackBootTask(nuxtApp, label, task, tracked);
    const schedule = () => {
        // Idle callbacks follow the next frame, so the hydrated page paints
        // first. The timeout still runs the task in a busy or hidden tab.
        const idle = (globalThis as { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => unknown })
            .requestIdleCallback;
        if (idle) idle(run, { timeout: timeoutMs });
        else setTimeout(run, 1);
    };
    if (nuxtApp.isHydrating && nuxtApp.hooks?.hookOnce) nuxtApp.hooks.hookOnce('app:suspense:resolve', schedule);
    else schedule();
    return settled;
}

/**
 * Defer a background service until just after the first paint of a page
 * hydrating a server-validated session. Any other boot keeps the caller's
 * own startup order.
 */
export function deferPostPaintBootTask(app: object, label: string, task: () => unknown): Promise<void> | null {
    if (!isHydratingSsrSession(app)) return null;
    return deferBootTask(app, label, task, { timeoutMs: SOON_BOOT_TASK_TIMEOUT_MS });
}

function trackBootTask(nuxtApp: BootNuxtApp, label: string, task: () => unknown, tracked = true) {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    if (tracked) {
        const tasks = deferredBootTasks.get(nuxtApp) ?? [];
        tasks.push(settled);
        deferredBootTasks.set(nuxtApp, tasks);
    }
    const run = () => {
        void Promise.resolve()
            .then(() => (nuxtApp.runWithContext ? nuxtApp.runWithContext(task) : task()))
            .catch((error: unknown) => console.error(`[boot] ${label} failed`, error))
            .finally(settle);
    };
    return { settled, run };
}

type SessionBootQueue = { started: boolean; pending: Array<() => void> };
const sessionBootQueues = new WeakMap<object, SessionBootQueue>();

function sessionBootQueue(nuxtApp: object): SessionBootQueue {
    let queue = sessionBootQueues.get(nuxtApp);
    if (!queue) sessionBootQueues.set(nuxtApp, queue = { started: false, pending: [] });
    return queue;
}

/**
 * Workspace services (sync, storage transfers, plugin runtimes, activity
 * restore) that a signed-out visitor never uses. On a signed-out server render
 * they wait, downloading nothing, until startSessionBootTasks() or
 * settleDeferredBootTasks() reports a restored session; signing in otherwise
 * reloads the app. Any other boot runs the task like deferBootTask().
 */
export function deferSessionBootTask(
    app: object,
    label: string,
    task: () => unknown,
    options?: DeferBootTaskOptions,
): Promise<void> {
    if (!isSignedOutSsrBoot(app)) return deferBootTask(app, label, task, options);
    const nuxtApp = app as BootNuxtApp;
    const { settled, run } = trackBootTask(nuxtApp, label, task);
    const queue = sessionBootQueue(nuxtApp);
    if (queue.started) run();
    else queue.pending.push(run);
    return settled;
}

/**
 * Start the session-only boot work of a signed-out render, in registration
 * order, once a session or offline workspace makes it necessary. Idempotent.
 */
export function startSessionBootTasks(nuxtApp: object): void {
    const queue = sessionBootQueue(nuxtApp);
    queue.started = true;
    for (const run of queue.pending.splice(0)) run();
}

/**
 * Resolves once every deferred boot task registered so far has finished.
 * Session-only work held back by a signed-out render starts first: callers
 * settle before they commit an authenticated session.
 */
export async function settleDeferredBootTasks(nuxtApp: object): Promise<void> {
    startSessionBootTasks(nuxtApp);
    let settled = 0;
    // Tasks may register further work while running; wait for the whole set.
    for (;;) {
        const tasks = deferredBootTasks.get(nuxtApp) ?? [];
        if (settled === tasks.length) return;
        settled = tasks.length;
        await Promise.all(tasks);
    }
}

/**
 * Wait until `confirmMs` has passed since the server answered this document.
 * The server's signed-out check then counts as the first of two spaced checks.
 */
export async function waitForSsrSessionAge(confirmMs: number): Promise<void> {
    if (typeof performance === 'undefined') return;
    const navigation = performance.getEntriesByType('navigation')[0] as { responseStart?: number } | undefined;
    const answeredAt = navigation?.responseStart || 0;
    const remaining = answeredAt + confirmMs - performance.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
}
