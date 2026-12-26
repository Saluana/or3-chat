export type DeferredBootGroup = 'tools' | 'palette' | 'plugins' | 'activity' | 'sidebar-prefetch';

interface QueuedTask {
    group: DeferredBootGroup;
    run: () => Promise<(() => void) | void> | (() => void) | void;
    started: boolean;
    cancelled: boolean;
    cleanup?: () => void;
    promise?: Promise<void>;
}

const g = globalThis as typeof globalThis & {
    __or3DeferredBootTasks?: Set<QueuedTask>;
    __or3DeferredBootReleased?: boolean;
    __or3DeferredBootScheduled?: boolean;
    __or3DeferredBootDrainPromise?: Promise<void> | null;
};

const tasks: Set<QueuedTask> =
    g.__or3DeferredBootTasks ?? (g.__or3DeferredBootTasks = new Set<QueuedTask>());

function yieldToMain(): Promise<void> {
    return new Promise((resolve) => {
        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(() => resolve(), { timeout: 600 });
        } else {
            setTimeout(resolve, 16);
        }
    });
}

function executeTask(task: QueuedTask): Promise<void> {
    if (task.cancelled) return Promise.resolve();
    if (task.promise) return task.promise;
    task.started = true;
    task.promise = Promise.resolve()
        .then(() => task.run())
        .then((cleanup) => {
            if (typeof cleanup === 'function') {
                if (task.cancelled) {
                    cleanup();
                } else {
                    task.cleanup = cleanup;
                }
            }
        })
        .catch(() => {
            // Individual deferred features isolate their own failure handling.
        })
        .finally(() => tasks.delete(task));
    return task.promise;
}

async function drainIdleQueue(): Promise<void> {
    const order: DeferredBootGroup[] = ['plugins', 'tools', 'activity', 'palette', 'sidebar-prefetch'];
    for (const group of order) {
        for (const task of [...tasks]) {
            if (task.cancelled || task.started || task.group !== group) continue;
            await executeTask(task);
            await yieldToMain();
        }
    }
}

export function releaseDeferredBoot(): void {
    g.__or3DeferredBootReleased = true;
    if (tasks.size) scheduleIdleDrain();
}

function scheduleIdleDrain(): void {
    if (!g.__or3DeferredBootReleased) return;
    if (typeof window === 'undefined' || g.__or3DeferredBootScheduled) return;
    g.__or3DeferredBootScheduled = true;
    setTimeout(() => {
        const start = () => {
            g.__or3DeferredBootDrainPromise = drainIdleQueue().finally(() => {
                g.__or3DeferredBootDrainPromise = null;
                // Re-arm if new tasks were registered while draining.
                const hasPending = [...tasks].some((task) => !task.cancelled && !task.started);
                g.__or3DeferredBootScheduled = false;
                if (hasPending) scheduleIdleDrain();
            });
        };
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(start, { timeout: 2000 });
        } else {
            start();
        }
    }, 2200);
}

/**
 * Registers a non-render-critical client bootstrap task so it runs staggered in
 * idle time after initial paint/hydration, or immediately when its group is
 * requested on demand via `ensureDeferredBootGroup`.
 */
export function registerDeferredBootTask(
    group: DeferredBootGroup,
    run: () => Promise<(() => void) | void> | (() => void) | void
): () => void {
    const task: QueuedTask = { group, run, started: false, cancelled: false };
    tasks.add(task);
    scheduleIdleDrain();
    return () => {
        task.cancelled = true;
        tasks.delete(task);
        task.cleanup?.();
        task.cleanup = undefined;
    };
}

export function hasPendingDeferredBootGroup(group: DeferredBootGroup): boolean {
    for (const task of tasks) {
        if (!task.cancelled && task.group === group) return true;
    }
    return false;
}

/**
 * Immediately runs all registered tasks in `group` and waits for completion.
 * Safe to call repeatedly; already-completed tasks resolve immediately.
 */
export async function ensureDeferredBootGroup(group: DeferredBootGroup): Promise<void> {
    const matching = [...tasks].filter((task) => !task.cancelled && task.group === group);
    if (!matching.length) return;
    await Promise.all(matching.map((task) => executeTask(task)));
}
