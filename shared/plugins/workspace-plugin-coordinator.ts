import type { PluginRuntimeManifestResponse } from './runtime-manifest';
import type { PluginDescriptor } from './runtime-descriptor';
import { SerializedReconcileCoordinator } from './lifecycle-coordinator';

export interface WorkspacePluginContext {
    readonly workspaceId: string | null;
    readonly sessionKey: string | null;
    readonly offline?: boolean;
}

export interface WorkspacePluginAdapter {
    readonly name: string;
    stop(): Promise<void>;
    /** Enter a verified offline session for the same user and workspace. */
    disconnect?(): Promise<void>;
    reconcile(manifest: PluginRuntimeManifestResponse, isCurrent: () => boolean): Promise<void>;
    /**
     * Access could not be checked. The last accepted manifest arrives with ended plans denied,
     * so it may only take access away. Without this, the adapter reconciles it instead.
     */
    pause?(manifest: PluginRuntimeManifestResponse): Promise<void>;
}

/** How long a check may take once a plan has ended, and the wait before the next try. */
const ENDED_PLAN_CHECK_MS = 10_000;
const CHECK_RETRY_MS = 30_000;

/** The same manifest without the plugins whose plan has ended, or null when none has. */
function withoutEndedPlans(manifest: PluginRuntimeManifestResponse | null): PluginRuntimeManifestResponse | null {
    const ended = manifest?.enabledPluginIds.filter((id) => (manifest.runtime[id]?.planEndsAt ?? Infinity) <= Date.now()) ?? [];
    if (!manifest || !ended.length) return null;
    const runtime = { ...manifest.runtime };
    for (const id of ended) {
        const { hasServerRoutes, lifecycleCoverage } = runtime[id]!;
        runtime[id] = { hasServerRoutes, lifecycleCoverage, loadAllowed: false, loadDeniedReason: 'shop-unavailable',
            descriptorStatus: 'blocked', blockCode: 'package-policy-denied' };
    }
    return { ...manifest, enabledPluginIds: manifest.enabledPluginIds.filter((id) => !ended.includes(id)), runtime };
}

/** Offline, an open plugin carries on until the person reconnects. */
const isOnline = () => navigator.onLine !== false;

/** Common approval/workspace gate; adapters retain their execution-specific checks. */
export function eligibleWorkspacePluginDescriptors(
    manifest: PluginRuntimeManifestResponse,
    workspaceId: string
): readonly PluginDescriptor[] {
    if (manifest.workspaceId !== workspaceId) throw new Error('Runtime manifest workspace does not match the active session');
    const descriptors: PluginDescriptor[] = [];
    for (const id of new Set(manifest.enabledPluginIds)) {
        const entry = manifest.runtime[id];
        if (entry?.loadAllowed !== true || entry.descriptorStatus !== 'ready') continue;
        const descriptor = entry.descriptor as typeof entry.descriptor | undefined;
        if (!descriptor || descriptor.id !== id || descriptor.workspaceId !== workspaceId) continue;
        const artifact = descriptor.artifact as { kind?: unknown } | undefined;
        if (descriptor.manifestVersion === 1 && (descriptor.trust as unknown) === 'trusted-host' && artifact?.kind === 'bundled-v1') {
            descriptors.push(descriptor);
        } else if (descriptor.manifestVersion === 2 && (descriptor.source as unknown) === 'package' && artifact?.kind === 'package-v2') {
            const client = descriptor.artifact.client;
            if (!client || !descriptor.artifact.clientEntry || !Array.isArray(descriptor.effectiveGrants)) continue;
            if ((descriptor.trust === 'trusted-host' && client.isolation === 'host') ||
                (descriptor.trust === 'isolated-client' && (client.isolation === 'iframe' || client.isolation === 'worker'))) {
                descriptors.push(descriptor);
            }
        }
    }
    return descriptors;
}

function acceptManifest(input: unknown, workspaceId: string): PluginRuntimeManifestResponse {
    if (!input || typeof input !== 'object') throw new Error('Invalid runtime manifest');
    const manifest = input as PluginRuntimeManifestResponse;
    if (typeof manifest.revision !== 'string' || !manifest.revision ||
        !Array.isArray(manifest.enabledPluginIds) || manifest.enabledPluginIds.some((id) => typeof id !== 'string') ||
        !Array.isArray(manifest.installedPluginIds) || manifest.installedPluginIds.some((id) => typeof id !== 'string') ||
        !(manifest.runtime as unknown) || typeof manifest.runtime !== 'object' || Array.isArray(manifest.runtime)) {
        throw new Error('Invalid runtime manifest');
    }
    return { ...manifest, enabledPluginIds: eligibleWorkspacePluginDescriptors(manifest, workspaceId).map((descriptor) => descriptor.id) };
}

/** One owner for manifest requests and cross-adapter workspace/session transitions. */
export class WorkspacePluginCoordinator {
    readonly #adapters = new Set<WorkspacePluginAdapter>();
    readonly #queue: SerializedReconcileCoordinator<{ generation: number; context: WorkspacePluginContext; controller: AbortController }>;
    #generation = 0;
    #context: WorkspacePluginContext = { workspaceId: null, sessionKey: null };
    #controller = new AbortController();
    #cleanup: Promise<void> = Promise.resolve();
    #cleanupFailed = false;
    #disposed = false;
    #accepted: PluginRuntimeManifestResponse | null = null;
    #planTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly options: {
        fetchManifest(signal: AbortSignal): Promise<unknown>;
        onError(error: unknown): void;
    }) {
        this.#queue = new SerializedReconcileCoordinator(async ({ value }) => {
            // Let synchronous focus/admin/watch bursts collapse before fetching.
            await Promise.resolve();
            const current = () => !this.#disposed && value.generation === this.#generation && !value.controller.signal.aborted;
            if (!current()) return;
            try {
                await this.#cleanup;
                if (!current() || !value.context.workspaceId || value.context.offline) return;
                let manifest: PluginRuntimeManifestResponse | null = null;
                try {
                    const input = await this.#fetchManifest(value.controller.signal);
                    if (!current()) return;
                    manifest = this.#accepted = acceptManifest(input, value.context.workspaceId);
                } catch (error) {
                    if (!current()) return;
                    this.options.onError(error);
                }
                const checked = manifest !== null;
                this.#schedulePlanCheck(checked);
                if (!checked && isOnline()) manifest = withoutEndedPlans(this.#accepted);
                if (!manifest) return;
                const snapshot = manifest;
                const adapters = [...this.#adapters];
                const results = await Promise.allSettled(adapters.map(async adapter => {
                    const isCurrent = () => current() && this.#adapters.has(adapter);
                    if (!isCurrent()) return;
                    if (!checked && adapter.pause) await adapter.pause(snapshot);
                    else await adapter.reconcile(snapshot, isCurrent);
                }));
                results.forEach((result, index) => {
                    const adapter = adapters[index]!;
                    if (result.status === 'rejected' && current() && this.#adapters.has(adapter)) {
                        this.options.onError(new Error(`${adapter.name} reconciliation failed`, { cause: result.reason }));
                    }
                });
            } catch (error) {
                if (current()) this.options.onError(error);
            }
        });
    }

    /** A site that never answers must not keep a plugin open after its plan ended. */
    async #fetchManifest(signal: AbortSignal): Promise<unknown> {
        const request = this.options.fetchManifest(signal);
        if (!withoutEndedPlans(this.#accepted)) return request;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Plugin access check timed out')), ENDED_PLAN_CHECK_MS);
        });
        return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
    }

    /** Ask again when a plan that plugins depend on ends. The server decides; this only picks the moment. */
    #schedulePlanCheck(checked: boolean): void {
        clearTimeout(this.#planTimer);
        const ends = Object.values(this.#accepted?.runtime ?? {}).flatMap((entry) => entry.planEndsAt ?? []);
        // Reconnecting asks again by itself.
        if (!ends.length || (!checked && !isOnline())) return;
        const left = Math.min(...ends) - Date.now() + 500;
        const wait = checked ? Math.max(left, 5_000) : left > 0 ? left : CHECK_RETRY_MS;
        this.#planTimer = setTimeout(() => { void this.refresh(this.#context); }, Math.min(wait, 86_400_000));
    }

    register(adapter: WorkspacePluginAdapter): () => Promise<void> {
        this.#adapters.add(adapter);
        return async () => {
            this.#adapters.delete(adapter);
            await adapter.stop();
        };
    }

    refresh(context: WorkspacePluginContext): Promise<void> {
        if (this.#disposed) return Promise.resolve();
        const changed = context.workspaceId !== this.#context.workspaceId || context.sessionKey !== this.#context.sessionKey;
        const disconnecting = !changed && !this.#context.offline && context.offline === true && !this.#cleanupFailed;
        this.#context = { ...context };
        if (changed) {
            this.#accepted = null;
            clearTimeout(this.#planTimer);
        }
        ++this.#generation;
        this.#controller.abort('manifest-superseded');
        this.#controller = new AbortController();
        if (changed || disconnecting || this.#cleanupFailed) {
            this.#cleanupFailed = false;
            // Invoke immediately: runner stop() invalidates in-flight activation
            // before the serialized queue waits for that activation to settle.
            const cleanup = this.#stopAdapters(disconnecting).catch((error) => {
                if (this.#cleanup === cleanup) this.#cleanupFailed = true;
                throw error;
            });
            this.#cleanup = cleanup;
            void this.#cleanup.catch(() => {}); // The drain reports the failure.
        }
        return this.#queue.request({ generation: this.#generation, context: this.#context, controller: this.#controller });
    }

    async #stopAdapters(disconnecting = false): Promise<void> {
        const results = await Promise.allSettled(Array.from(this.#adapters, adapter =>
            disconnecting && adapter.disconnect ? adapter.disconnect() : adapter.stop()
        ));
        const failures = results.filter((result) => result.status === 'rejected');
        if (failures.length) throw new AggregateError(failures.map((result) => result.reason), 'Workspace plugin teardown failed');
    }

    async stop(): Promise<void> {
        await this.refresh({ workspaceId: null, sessionKey: null });
        await this.#cleanup;
    }

    async dispose(): Promise<void> {
        this.#disposed = true;
        clearTimeout(this.#planTimer);
        ++this.#generation;
        this.#controller.abort('coordinator-disposed');
        await this.#stopAdapters();
        this.#adapters.clear();
    }
}
