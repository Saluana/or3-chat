import { WorkspacePluginCoordinator } from '../workspace-plugin-coordinator';
import type { PluginRuntimeManifestResponse } from '../runtime-manifest';
import { describe, expect, it, vi } from 'vitest';
import {
    PerPluginLifecycleMutex,
} from '../lifecycle-coordinator';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

describe('plugin lifecycle coordination', () => {
    it('serializes same-ID operations while unrelated IDs progress', async () => {
        const mutex = new PerPluginLifecycleMutex();
        const alphaGate = deferred<void>();
        const trace: string[] = [];
        const alphaFirst = mutex.runExclusive('alpha', async () => {
            trace.push('alpha-1:start');
            await alphaGate.promise;
            trace.push('alpha-1:end');
        });
        const alphaSecond = mutex.runExclusive('alpha', () => {
            trace.push('alpha-2');
        });
        const beta = mutex.runExclusive('beta', () => {
            trace.push('beta');
        });

        await beta;
        expect(trace).toEqual(['alpha-1:start', 'beta']);
        alphaGate.resolve();
        await Promise.all([alphaFirst, alphaSecond]);
        expect(trace).toEqual(['alpha-1:start', 'beta', 'alpha-1:end', 'alpha-2']);
    });

});

function snapshot(workspaceId: string): PluginRuntimeManifestResponse {
    return { workspaceId, revision: workspaceId, enabledPluginIds: [], installedPluginIds: [], runtime: {} };
}

// This owns cross-adapter sequencing, transport cancellation, and shared refresh
// behavior. Existing manager suites own descriptor diffing and runner isolation.
describe('workspace plugin coordination', () => {
    it('shares workspace and approval eligibility while preserving execution modes', async () => {
        const response = snapshot('one');
        const base = { version: '1.0.0', pluginApiVersion: '1', policyRevision: 'p', grantsRevision: 'g', resolvedDependencyKeys: [], descriptorKey: 'sha256-a' as const };
        for (const [id, workspaceId, loadAllowed] of [['good', 'one', true], ['wrong-workspace', 'two', true], ['denied', 'one', false]] as const) {
            response.enabledPluginIds.push(id);
            response.runtime[id] = { descriptorStatus: 'ready', loadAllowed, hasServerRoutes: false, lifecycleCoverage: 'legacy-global-possible',
                descriptor: { ...base, id, workspaceId, manifestVersion: 1, source: 'extension', trust: 'trusted-host', artifact: { kind: 'bundled-v1', hostBuildId: 'build', moduleKey: id, rebuildRequired: true } } };
        }
        let accepted: PluginRuntimeManifestResponse | undefined;
        const coordinator = new WorkspacePluginCoordinator({ fetchManifest: async () => response, onError: vi.fn() });
        coordinator.register({ name: 'bundled', stop: async () => {}, reconcile: async (value) => { accepted = value; } });
        await coordinator.refresh({ workspaceId: 'one', sessionKey: 'alice' });
        expect(accepted?.enabledPluginIds).toEqual(['good']);
    });

    it('coalesces a refresh burst into one fetch and delivers one snapshot to all adapters', async () => {
        const fetchManifest = vi.fn(async () => snapshot('one'));
        const coordinator = new WorkspacePluginCoordinator({ fetchManifest, onError: vi.fn() });
        const received: unknown[] = [];
        for (const name of ['bundled', 'trusted', 'portable']) {
            coordinator.register({ name, stop: async () => {}, reconcile: async (manifest) => { received.push(manifest); } });
        }
        await Promise.all(Array.from({ length: 12 }, () => coordinator.refresh({ workspaceId: 'one', sessionKey: 'alice' })));
        expect(fetchManifest).toHaveBeenCalledTimes(1);
        expect(received).toHaveLength(3);
        expect(received.every((value) => value === received[0])).toBe(true);
    });

    it('aborts old fetches and awaits every teardown before destination activation', async () => {
        const first = deferred<PluginRuntimeManifestResponse>();
        const fetched = deferred<void>();
        let stopped = deferred<void>();
        const trace: string[] = [];
        let oldSignal: AbortSignal | undefined;
        const coordinator = new WorkspacePluginCoordinator({
            fetchManifest: async (signal) => {
                if (!oldSignal) { oldSignal = signal; fetched.resolve(); return first.promise; }
                return snapshot('two');
            }, onError: vi.fn(),
        });
        coordinator.register({ name: 'trusted', stop: async () => { trace.push('stop'); await stopped.promise; }, reconcile: async (manifest) => { trace.push(`start:${manifest.workspaceId}`); } });
        // Initial cleanup must settle before the first request can start.
        stopped.resolve();
        const initial = coordinator.refresh({ workspaceId: 'one', sessionKey: 'alice' });
        await fetched.promise;
        stopped = deferred<void>();
        const next = coordinator.refresh({ workspaceId: 'two', sessionKey: 'alice' });
        expect(oldSignal?.aborted).toBe(true);
        first.resolve(snapshot('one'));
        await Promise.resolve();
        expect(trace).not.toContain('start:two');
        stopped.resolve();
        await Promise.all([initial, next]);
        expect(trace).toEqual(['stop', 'stop', 'start:two']);
    });

    it('fails closed on cleanup errors and retries teardown before activating', async () => {
        let fail = true;
        const reconcile = vi.fn();
        const onError = vi.fn();
        const coordinator = new WorkspacePluginCoordinator({ fetchManifest: async () => snapshot('one'), onError });
        const stop = vi.fn(async () => { if (fail) throw new Error('cleanup failed'); });
        coordinator.register({ name: 'portable', stop, reconcile });
        await coordinator.refresh({ workspaceId: 'one', sessionKey: 'alice' });
        expect(reconcile).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledTimes(1);
        fail = false;
        await coordinator.refresh({ workspaceId: 'one', sessionKey: 'alice' });
        expect(stop).toHaveBeenCalledTimes(2);
        expect(reconcile).toHaveBeenCalledTimes(1);
    });

    it('tears down on account changes within one workspace and on logout without fetching', async () => {
        const fetchManifest = vi.fn(async () => snapshot('one'));
        const stop = vi.fn(async () => {});
        const coordinator = new WorkspacePluginCoordinator({ fetchManifest, onError: vi.fn() });
        coordinator.register({ name: 'bundled', stop, reconcile: async () => {} });
        await coordinator.refresh({ workspaceId: 'one', sessionKey: 'alice' });
        await coordinator.refresh({ workspaceId: 'one', sessionKey: 'bob' });
        await coordinator.refresh({ workspaceId: null, sessionKey: null });
        expect(stop).toHaveBeenCalledTimes(3);
        expect(fetchManifest).toHaveBeenCalledTimes(2);
    });

    it('preserves the current workspace on transport or wrong-workspace responses', async () => {
        let fail = false;
        const stop = vi.fn(async () => {});
        const reconcile = vi.fn();
        const coordinator = new WorkspacePluginCoordinator({
            fetchManifest: async () => { if (fail) throw new Error('offline'); return snapshot('two'); }, onError: vi.fn(),
        });
        coordinator.register({ name: 'bundled', stop, reconcile });
        await coordinator.refresh({ workspaceId: 'one', sessionKey: 'alice' });
        fail = true;
        await coordinator.refresh({ workspaceId: 'one', sessionKey: 'alice' });
        expect(stop).toHaveBeenCalledTimes(1);
        expect(reconcile).not.toHaveBeenCalled();
    });

    it('withholds plugins whose plan ended when an online check fails, and checks again', async () => {
        vi.useFakeTimers();
        const response = snapshot('one');
        const base = { version: '1.0.0', pluginApiVersion: '1', policyRevision: 'p', grantsRevision: 'g', resolvedDependencyKeys: [], descriptorKey: 'sha256-a' as const };
        for (const [id, planEndsAt] of [['plan', Date.now() + 10_000], ['later', Date.now() + 86_400_000], ['free', undefined]] as const) {
            response.enabledPluginIds.push(id);
            response.runtime[id] = { descriptorStatus: 'ready', loadAllowed: true, hasServerRoutes: false, lifecycleCoverage: 'legacy-global-possible', planEndsAt,
                descriptor: { ...base, id, workspaceId: 'one', manifestVersion: 1, source: 'extension', trust: 'trusted-host', artifact: { kind: 'bundled-v1', hostBuildId: 'build', moduleKey: id, rebuildRequired: true } } };
        }
        let answer: () => Promise<unknown> = async () => response;
        const coordinator = new WorkspacePluginCoordinator({ fetchManifest: () => answer(), onError: vi.fn() });
        const running: string[][] = [];
        const paused: (string | undefined)[] = [];
        coordinator.register({ name: 'trusted', stop: async () => {}, reconcile: async (manifest) => { running.push(manifest.enabledPluginIds); } });
        coordinator.register({ name: 'portable', stop: async () => {}, reconcile: async () => { paused.push(undefined); },
            pause: async (manifest) => { paused.push(manifest.runtime.plan?.loadDeniedReason); } });
        const context = { workspaceId: 'one', sessionKey: 'alice' };
        try {
            await coordinator.refresh(context);
            // A failed check before the plan ends changes nothing.
            answer = async () => { throw new Error('unavailable'); };
            await coordinator.refresh(context);
            expect(running).toEqual([['plan', 'later', 'free']]);
            // It does not postpone the check at the end either.
            await vi.advanceTimersByTimeAsync(11_000);
            expect(running.at(-1)).toEqual(['later', 'free']);
            answer = async () => response;
            response.runtime.plan!.planEndsAt = Date.now() + 10_000;
            await coordinator.refresh(context);
            running.length = paused.length = 0;
            answer = async () => { throw new Error('unavailable'); };

            // Offline, an open plugin carries on past the end.
            vi.stubGlobal('navigator', { onLine: false });
            await vi.advanceTimersByTimeAsync(60_000);
            await coordinator.refresh(context);
            expect(running).toEqual([]);

            // Reconnecting to a site that never answers must not leave it running.
            vi.stubGlobal('navigator', { onLine: true });
            answer = () => new Promise(() => {});
            void coordinator.refresh(context);
            await vi.advanceTimersByTimeAsync(15_000);
            expect(running.at(-1)).toEqual(['later', 'free']);
            expect(paused).toEqual(['shop-unavailable']);

            // It asks again by itself, and a good answer restores everything.
            response.runtime.plan!.planEndsAt = Date.now() + 86_400_000;
            answer = async () => response;
            await vi.advanceTimersByTimeAsync(31_000);
            expect(running.at(-1)).toEqual(['plan', 'later', 'free']);
            expect(paused.at(-1)).toBeUndefined();
        } finally {
            await coordinator.dispose();
            vi.unstubAllGlobals();
            vi.useRealTimers();
        }
    });
});
