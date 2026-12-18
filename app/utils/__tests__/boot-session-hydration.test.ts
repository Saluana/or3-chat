import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Hook = () => void;

// The shared setup's useState is stateless; hydration state must persist here.
const states = vi.hoisted(() => new Map<string, unknown>());
vi.mock('nuxt/app', async () => {
    const { ref } = await import('vue');
    return {
        useState: (key: string, init?: () => unknown) => {
            if (!states.has(key)) states.set(key, ref(init?.()));
            return states.get(key);
        },
    };
});

function createApp(overrides: Record<string, unknown> = {}) {
    const hooks: Hook[] = [];
    return {
        app: {
            isHydrating: true,
            payload: { serverRendered: true },
            hooks: { hookOnce: (_name: string, callback: Hook) => { hooks.push(callback); } },
            runWithContext: <T>(callback: () => T) => callback(),
            ...overrides,
        },
        resolveSuspense: () => { for (const hook of hooks.splice(0)) hook(); },
    };
}

async function load() {
    const imports = await import('nuxt/app');
    const boot = await import('~/utils/boot-session');
    return { useState: imports.useState, ...boot };
}

describe('SSR session reuse during hydration', () => {
    beforeEach(() => {
        vi.resetModules();
        states.clear();
        vi.stubGlobal('requestIdleCallback', (callback: () => void) => setTimeout(callback, 0));
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('reuses only a validated server render of this navigation', async () => {
        const { useState, isHydratingSsrSession, useSsrSessionValidatedMarker } = await load();
        const { app } = createApp();
        expect(isHydratingSsrSession(app)).toBe(false);
        useSsrSessionValidatedMarker().value = true;
        expect(isHydratingSsrSession(app)).toBe(true);
        // Offline shell, prerendered output, client navigation and late hydration refetch.
        expect(isHydratingSsrSession({ ...app, payload: { serverRendered: false } })).toBe(false);
        expect(isHydratingSsrSession({ ...app, payload: { serverRendered: true, prerenderedAt: 1 } })).toBe(false);
        expect(isHydratingSsrSession({ ...app, isHydrating: false })).toBe(false);
        vi.spyOn(performance, 'now').mockReturnValue(120_000);
        expect(isHydratingSsrSession(app)).toBe(false);
        expect((useState('auth-session-ssr-validated') as { value: unknown }).value).toBe(true);
    });

    it('treats a hydrated signed-out render as a deferrable boot, decided once per app', async () => {
        const { useState, isSignedOutSsrBoot, useSsrSessionValidatedMarker } = await load();
        useSsrSessionValidatedMarker().value = true;
        const session = useState('auth-session', () => null) as { value: unknown };
        session.value = { session: null, appAccessAllowed: false };
        const signedOut = createApp().app;
        expect(isSignedOutSsrBoot(signedOut)).toBe(true);
        // A later sign-in does not change what earlier plugins already decided.
        session.value = { session: { authenticated: true }, appAccessAllowed: true };
        expect(isSignedOutSsrBoot(signedOut)).toBe(true);
        expect(isSignedOutSsrBoot(createApp().app)).toBe(false);
        session.value = { session: { authenticated: false }, appAccessAllowed: false };
        expect(isSignedOutSsrBoot(createApp({ payload: { serverRendered: false } }).app)).toBe(false);
        expect(isSignedOutSsrBoot(createApp().app)).toBe(true);
    });

    it('runs deferred work after hydration and settles every registered task', async () => {
        const { deferBootTask, settleDeferredBootTasks } = await load();
        const { app, resolveSuspense } = createApp();
        const order: string[] = [];
        let release!: () => void;
        const slow = new Promise<void>((resolve) => { release = resolve; });
        void deferBootTask(app, 'slow', async () => { order.push('slow:start'); await slow; order.push('slow:end'); });
        void deferBootTask(app, 'broken', () => { throw new Error('boom'); });
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let settled = false;
        const all = settleDeferredBootTasks(app).then(() => { settled = true; });
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(order).toEqual([]);
        resolveSuspense();
        await vi.waitFor(() => expect(order).toEqual(['slow:start']));
        expect(settled).toBe(false);
        release();
        await all;
        expect(order).toEqual(['slow:start', 'slow:end']);
        expect(error).toHaveBeenCalledWith('[boot] broken failed', expect.any(Error));
    });

    it('holds session-only work on a signed-out render until a session is restored', async () => {
        const { useState, deferSessionBootTask, settleDeferredBootTasks, startSessionBootTasks, useSsrSessionValidatedMarker } = await load();
        useSsrSessionValidatedMarker().value = true;
        (useState('auth-session', () => null) as { value: unknown }).value = { session: null, appAccessAllowed: false };
        const { app, resolveSuspense } = createApp();
        const order: string[] = [];
        void deferSessionBootTask(app, 'workspace', () => { order.push('workspace'); });
        void deferSessionBootTask(app, 'sync', async () => { order.push('sync'); });
        resolveSuspense();
        await new Promise(resolve => setTimeout(resolve, 5));
        // Neither the first paint nor idle time downloads workspace services.
        expect(order).toEqual([]);
        // A restored session starts them in order and waits for them to settle.
        await settleDeferredBootTasks(app);
        expect(order).toEqual(['workspace', 'sync']);
        // Work registered afterwards starts at once; starting again is a no-op.
        const late = deferSessionBootTask(app, 'late', () => { order.push('late'); });
        startSessionBootTasks(app);
        await late;
        expect(order).toEqual(['workspace', 'sync', 'late']);
    });

    it('runs session-only work like other deferred work on a signed-in render', async () => {
        const { deferSessionBootTask, useSsrSessionValidatedMarker } = await load();
        useSsrSessionValidatedMarker().value = true;
        const { app, resolveSuspense } = createApp();
        const task = vi.fn();
        const settled = deferSessionBootTask(app, 'sync', task);
        resolveSuspense();
        await settled;
        expect(task).toHaveBeenCalledOnce();
    });

    it('does not wait on untracked work when settling', async () => {
        const { deferBootTask, settleDeferredBootTasks } = await load();
        const { app, resolveSuspense } = createApp();
        void deferBootTask(app, 'check', () => new Promise(() => undefined), { tracked: false });
        resolveSuspense();
        await settleDeferredBootTasks(app);
    });

    it('starts a signed-in page\'s background services right after its first paint', async () => {
        const idle = vi.fn((callback: () => void, _options?: { timeout: number }) => setTimeout(callback, 0));
        vi.stubGlobal('requestIdleCallback', idle);
        const { deferPostPaintBootTask, useSsrSessionValidatedMarker, SOON_BOOT_TASK_TIMEOUT_MS } = await load();
        const task = vi.fn();
        // Client navigation, the offline shell and unvalidated renders keep their order.
        expect(deferPostPaintBootTask(createApp().app, 'sync', task)).toBeNull();
        useSsrSessionValidatedMarker().value = true;
        expect(deferPostPaintBootTask(createApp({ isHydrating: false }).app, 'sync', task)).toBeNull();
        const { app, resolveSuspense } = createApp();
        const settled = deferPostPaintBootTask(app, 'sync', task);
        expect(settled).toBeInstanceOf(Promise);
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(task).not.toHaveBeenCalled();
        resolveSuspense();
        await settled;
        expect(task).toHaveBeenCalledOnce();
        expect(idle).toHaveBeenCalledWith(expect.any(Function), { timeout: SOON_BOOT_TASK_TIMEOUT_MS });
        expect(SOON_BOOT_TASK_TIMEOUT_MS).toBeLessThan(1_000);
    });

    it('spaces a client check from the server answer', async () => {
        vi.useFakeTimers();
        const { waitForSsrSessionAge } = await load();
        vi.spyOn(performance, 'now').mockReturnValue(150);
        vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ responseStart: 100 }] as never);
        let done = false;
        const wait = waitForSsrSessionAge(400).then(() => { done = true; });
        await vi.advanceTimersByTimeAsync(349);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await wait;
        expect(done).toBe(true);
    });
});
