import { PORTABLE_FILE_GRANTS } from './portable-files';
import { parsePortableKeypad, parsePortablePane } from './ui';
import { parsePortableCaptureQuery } from './portable-media';
import { notifyPluginListener, readonlySet } from './context-utils';
import { PORTABLE_CONCURRENCY } from './portable';
import { getStoreMethodGrant } from './portable-store-grants';
import type {
    PluginJsonValue,
    PluginSettingsClient,
    PluginStorageMutationOptions,
    PluginStorageClient,
} from './clients';
import type {
    Or3PluginDefinition,
    PluginContext,
    PluginContribution,
    PluginContributions,
    PluginFeatureNegotiation,
    PluginHooks,
    PluginLogger,
    PluginRegistrationHandle,
} from './contracts';
import {
    createUnsupportedPluginClients,
    type PluginActivitySource,
    type PluginCommandDefinition,
    type PluginCommandHandler,
    type PluginCommandInvocation,
    type PluginEventMap,
    type PluginEventName,
    type PluginFileRef,
    type PluginFileRead,
    type PluginHostClients,
    type PluginProgressHandle,
    type PluginPaneRef,
    type PluginUiSurface,
    type PluginChatHomeWidgetDefinition,
    type PluginSecretRef,
    type PluginSecretState,
    type PluginChatRef,
    type PluginChatMessage,
} from './capabilities';
import { createHostPluginContext, trustedContributionGrant, approvedActionHooks, approvedFilterHooks, type HostPluginScope } from './host';

function isScopeAborted(scope: HostPluginScope): boolean {
    return scope.signal.aborted;
}
import type { PluginError, PluginErrorCode, PluginResult } from './results';
import { pluginError, pluginOk } from './results';
import type { PluginGrant } from './manifest';
import type { PortableClient, PortableHostResult } from './portable';
import type { PortableUiView } from './ui';
import {
    validatePluginPaneDefinition,
    validatePluginPaneOpenInput,
} from './pane-schema';
import {
    validatePluginSecretKey,
    validatePluginSecretValue,
} from './secret-schema';
import { validatePluginChatMessage } from './chat-schema';
import { validatePluginFileRef } from './file-schema';
import { validTrustedChatHomeWidget } from './chat-home-widget-manifest';

// The standalone package cannot depend on server modules. trusted-grants.test.ts
// compares both sets to the complete qualified host registry on every run.
const commonGrants = [
    'tools.register.client', 'ui.dashboard.register', 'ui.command-palette.register',
    'settings.read', 'settings.write', 'storage.read', 'storage.write',
    'ai.images.generate', 'network.http', 'documents.read', 'documents.write', 'ui.pane.register',
];
export const portableGrants: ReadonlySet<string> = readonlySet<string>([
    ...commonGrants, ...Object.values(PORTABLE_FILE_GRANTS),
    'media.microphone.record', 'media.captures.metadata.read', 'media.captures.play',
    'recordings.metadata.read',
]);
export const trustedGrants: ReadonlySet<string> = readonlySet<string>([
    ...commonGrants,
    'ui.sidebar.register',
    'ui.toast',
    'ui.workspace-profile.register',
    'ai.provider',
    'ai.models',
    'tools.use',
    'jobs.background',
    'hooks.emit',
    'chat.read',
    'chat.message.write',
    'workspace.connections.read',
    'workspace.connections.manage',
    'panes.open',
    'workspace.read',
    'hooks.register',
    'commands.register',
    'activity.register',
    'chat.tool.card',
    'chat.message.renderer',
    'chat.editor.extension',
    'tools.model.register',
    'network.stream',
    'secrets.read',
    'secrets.write',
    'secrets.use',
    'files.pick',
    'files.read',
    'files.write',
    'files.catalog.read',
    'files.catalog.write',
    'files.actions.register',
    'posts.read',
    'posts.write',
]);

export type PluginTestCapability = 'settings' | 'storage' | 'workspace';

export interface PluginTestFile extends PluginFileRef {
    readonly data: Uint8Array;
}

export interface PluginTestHostOptions {
    /** Explicitly exercise synthetic adapters outside the qualified production profile. */
    readonly simulateUnqualified?: boolean;
    /** Optional owner for the initial fixture state; otherwise first install owns it. */
    readonly pluginId?: string;
    readonly approvedGrants?: readonly PluginGrant[];
    readonly supportedFeatures?: readonly string[];
    readonly workspaceId?: string;
    readonly initialSettings?: Readonly<Record<string, PluginJsonValue>>;
    readonly settingsDefaults?: Readonly<Record<string, PluginJsonValue>>;
    readonly initialStorage?: Readonly<Record<string, PluginJsonValue>>;
    readonly initialSecrets?: Readonly<Record<string, string>>;
    readonly initialFiles?: readonly PluginTestFile[];
    readonly confirmResult?: boolean;
}

export interface PluginTestHostSnapshot {
    readonly active: boolean;
    readonly workspaceId: string;
    readonly generation: number;
    readonly contributionCount: number;
    readonly hookCount: number;
    readonly cleanupCount: number;
    readonly palettePostSources: readonly PluginContribution[];
    readonly paletteCommands: readonly PluginContribution[];
    readonly panes: readonly PluginPaneRef[];
    readonly commands: readonly string[];
    readonly uiRegistrations: readonly Readonly<{
        readonly surface: PluginUiSurface;
        readonly id: string;
    }>[];
    readonly activitySources: readonly Readonly<{
        readonly id: string;
        readonly label: string;
    }>[];
}

export type PluginTestActivationResult = PluginResult<{
    readonly context: PluginContext;
    readonly generation: number;
}>;

function invalidStoreKey(key: string, kind: 'Storage' | 'Setting'): PluginResult<never> | null {
    return !key || key.length > 200 || key.includes('\u0000')
        ? pluginError('invalid-input', `${kind} keys must be 1–200 characters without NUL`)
        : null;
}

/**
 * Storage cursors use the same UTF-16 code-unit ordering as the host's
 * namespaced KV adapter. Keep the comparison explicit so filtering and
 * sorting cannot silently drift between the harness and portable host.
 */
function comparePluginStorageKeys(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Deep-clone a JSON value at the validation boundary. Stored state must never
 * alias caller-owned objects (or vice versa): without this, a mutation after
 * write/read changes host state with no revision increment, quota check,
 * grant check, or change event.
 */
function cloneTestValue<T>(value: T): T {
    return typeof structuredClone === 'function'
        ? structuredClone(value)
        : (JSON.parse(JSON.stringify(value)) as T);
}

function isUint8Chunk(value: unknown): value is Uint8Array {
    if (value instanceof Uint8Array) return true;
    return Boolean(
        value &&
            typeof value === 'object' &&
            ArrayBuffer.isView(value) &&
            value.constructor.name === 'Uint8Array'
    );
}

const logger: PluginLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
};

type WorkspaceFixture = Pick<PluginTestHostOptions,
    'initialSettings' | 'settingsDefaults' | 'initialStorage' | 'initialSecrets' | 'initialFiles'>;
type TestSecret = { value: string; revision: number; persistence: 'memory' | 'session' | 'persistent' };

function cloneEntries(entries: Readonly<Record<string, PluginJsonValue>> = {}) {
    return new Map(Object.entries(entries).map(([key, value]) => [key, cloneTestValue(value)]));
}

function createWorkspaceState(fixture: WorkspaceFixture) {
    const secrets = new Map<string, TestSecret>();
    for (const [key, value] of Object.entries(fixture.initialSecrets ?? {})) {
        secrets.set(key, { value, revision: 1, persistence: 'session' });
    }
    const files = new Map<string, PluginTestFile>();
    for (const file of fixture.initialFiles ?? []) {
        files.set(file.id, Object.freeze({ ...file, data: new Uint8Array(file.data) }));
    }
    const settings = cloneEntries(fixture.initialSettings);
    return {
        secrets, files, settings,
        defaults: cloneEntries(fixture.settingsDefaults),
        revisions: new Map([...settings.keys()].map((key) => [key, 1])),
        storage: {
            values: new Map<string, PluginJsonValue>(),
            revisions: new Map<string, number>(),
            updatedAt: new Map<string, number>(),
        },
    };
}

export class PluginTestHost {
    readonly #workspaces = new Map<string, ReturnType<typeof createWorkspaceState>>();
    readonly #panes = new Map<string, PluginPaneRef & {
        data: PluginJsonValue;
        focused: boolean;
        ownerPluginId: string;
        ownerGeneration: number;
    }>();
    readonly #uiDefinitions = new Map<string, {
        readonly surface: PluginUiSurface;
        readonly id: string;
        readonly definition: PluginJsonValue;
    }>();
    readonly #commands = new Map<
        string,
        { definition: PluginCommandDefinition; handler: PluginCommandHandler; scope: HostPluginScope }
    >();
    readonly #chats = new Map<string, {
        pluginId: string;
        workspaceId: string;
        title?: string;
        messages: Map<string, PluginChatMessage>;
    }>();
    readonly #chatRequestIds = new Map<string, string>();
    readonly #eventListeners = new Map<PluginEventName, Set<(payload: never) => void | Promise<void>>>();
    readonly #workspaceListeners = new Set<
        (change: PluginEventMap['workspace.changed']) => void | Promise<void>
    >();
    readonly #activitySources = new Map<
        string,
        { readonly pluginId: string; readonly source: PluginActivitySource }
    >();
    readonly #supportedFeatures: Set<string>;
    readonly #failures = new Map<PluginTestCapability, PluginError>();
    readonly #initialWorkspaceId: string;
    readonly #fixture: WorkspaceFixture;
    #initialStateOwner?: string;
    #approvedGrants: Set<PluginGrant>;
    #workspaceId: string;
    #cleanupSink?: Array<() => void | Promise<void>>;
    #nextPaneId = 0;
    #nextChatId = 0;
    #nextMessageId = 0;
    #confirmResult: boolean;
    #activeContext?: PluginContext;
    #workspaceSwitchTail: Promise<void> = Promise.resolve();
    #generation = 0;
    #activeGeneration?: number;
    #controller?: AbortController;
    #cleanups: Array<() => void | Promise<void>> = [];
    #contributionCount = 0;
    #hookCount = 0;
    #palettePostSources: PluginContribution[] = [];
    #paletteCommands: PluginContribution[] = [];
    #commandHandlers = new Map<
        string,
        { handler: () => Promise<unknown> | unknown; generation: number | undefined }
    >();
    #activeDefinition?: Or3PluginDefinition;

    /** Recommended ergonomic dispatch facade for plugin package tests. */
    readonly commands = Object.freeze({
        run: (commandId: string, data?: PluginJsonValue) => this.#runCommand(commandId, data),
    });
    readonly ui = Object.freeze({
        panes: () => Object.freeze([...this.#panes.values()].map(({ id, app, instanceKey }) => ({ id, app, instanceKey }))),
        registrations: () => Object.freeze(
            [...this.#uiDefinitions.values()].map(({ surface, id }) => ({ surface, id }))
        ),
    });
    readonly activity = Object.freeze({
        sources: () => Object.freeze(
            [...this.#activitySources.values()]
                .map(({ source }) => ({ id: source.id, label: source.label }))
                .sort((left, right) => left.id.localeCompare(right.id))
        ),
    });
    readonly storage = Object.freeze({
        get: <T extends PluginJsonValue = PluginJsonValue>(key: string) =>
            this.#activeContext?.storage.get<T>(key) ?? Promise.resolve(pluginError('host-unavailable', 'No plugin is installed')),
        set: (key: string, value: PluginJsonValue) =>
            this.#activeContext?.storage.set(key, value) ?? Promise.resolve(pluginError('host-unavailable', 'No plugin is installed')),
    });

    readonly #simulate: boolean;

    constructor(options: PluginTestHostOptions = {}) {
        this.#simulate = options.simulateUnqualified === true;
        this.#approvedGrants = new Set(options.approvedGrants ?? []);
        this.#supportedFeatures = new Set(options.supportedFeatures ?? []);
        this.#workspaceId = options.workspaceId ?? 'local';
        this.#initialWorkspaceId = this.#workspaceId;
        this.#initialStateOwner = options.pluginId;
        const { initialSettings, settingsDefaults, initialStorage, initialSecrets, initialFiles } = options;
        this.#fixture = { initialSettings, settingsDefaults, initialStorage, initialSecrets, initialFiles };
        this.#confirmResult = options.confirmResult ?? true;
    }

    setApprovedGrants(grants: readonly PluginGrant[]): void {
        this.#approvedGrants = new Set(grants);
    }

    failNext(
        capability: PluginTestCapability,
        code: PluginErrorCode = 'host-unavailable',
        message = `Injected ${capability} failure`
    ): void {
        const result = pluginError(code, message);
        if (!result.ok) this.#failures.set(capability, result.error);
    }

    snapshot(): PluginTestHostSnapshot {
        return Object.freeze({
            active: this.#activeGeneration !== undefined,
            workspaceId: this.#workspaceId,
            generation: this.#generation,
            contributionCount: this.#contributionCount,
            hookCount: this.#hookCount,
            cleanupCount: this.#cleanups.length,
            palettePostSources: Object.freeze([...this.#palettePostSources]),
            paletteCommands: Object.freeze([...this.#paletteCommands]),
            panes: this.ui.panes(),
            commands: Object.freeze([...this.#commands.keys()]),
            uiRegistrations: this.ui.registrations(),
            activitySources: this.activity.sources(),
        });
    }

    /**
     * Simulate host-mediated execution of an isolated palette command.
     * Handlers are never serialized; only command ids cross the boundary.
     */
    async executePaletteCommand(commandId: string): Promise<unknown> {
        const handler = this.#commandHandlers.get(commandId);
        if (!handler) {
            throw new Error(`No mediated handler for command "${commandId}"`);
        }
        return handler.handler();
    }

    registerMediatedPaletteCommandHandler(
        commandId: string,
        handler: () => Promise<unknown> | unknown
    ): void {
        this.#commandHandlers.set(commandId, { handler, generation: this.#activeGeneration });
    }

    async switchWorkspace(id: string): Promise<PluginResult<{ readonly id: string }>> {
        const operation = this.#workspaceSwitchTail.then(
            () => this.#switchWorkspace(id),
            () => this.#switchWorkspace(id)
        );
        this.#workspaceSwitchTail = operation.then(
            () => undefined,
            () => undefined
        );
        return operation;
    }

    async #switchWorkspace(id: string): Promise<PluginResult<{ readonly id: string }>> {
        if (!id || id.length > 200) return pluginError('invalid-input', 'Workspace id is invalid');
        if (id === this.#workspaceId) return pluginOk({ id });
        const previousId = this.#workspaceId;
        const definition = this.#activeDefinition;
        const previousListeners = [...this.#workspaceListeners];
        let deactivationFailure: unknown;
        try {
            await this.deactivate();
        } catch (error) {
            deactivationFailure = error;
        }
        if (deactivationFailure) {
            this.#workspaceId = previousId;
            // deactivate() has cleared the old activation even if cleanup threw.
            // Restore a running definition, not just its metadata.
            const restored = definition ? await this.activate(definition) : undefined;
            const active = restored?.ok === true;
            return pluginError(
                'internal',
                `Workspace switch cleanup failed; ${active ? 'previous plugin restored' : 'no plugin is active'}`,
                { details: {
                    rollback: active ? 'restored' : 'failed',
                    active,
                    cleanupError: deactivationFailure instanceof Error
                        ? deactivationFailure.message : String(deactivationFailure),
                    ...(restored && !restored.ok ? { restoreError: restored.error.message } : {}),
                } }
            );
        }
        this.#workspaceId = id;
        if (!definition) return pluginOk({ id });
        const reactivated = await this.activate(definition);
        if (!reactivated.ok) {
            // A failed or cancelled switch is transactional: restore the old
            // scope and the old definition so callers can retry without losing
            // the running plugin. The failed generation has already been
            // disposed by activate().
            this.#workspaceId = previousId;
            this.#activeDefinition = definition;
            const restored = await this.activate(definition);
            if (!restored.ok) {
                // Restoration itself failed: the host now runs no plugin for
                // either workspace. Report the rollback failure explicitly
                // rather than implying the old plugin was restored.
                return pluginError(
                    'internal',
                    `Workspace switch failed (${reactivated.error.message}) and rollback failed: ${restored.error.message}`,
                    {
                        details: {
                            rollback: 'failed',
                            switchError: reactivated.error.message,
                            restoreError: restored.error.message,
                        },
                    }
                );
            }
            return pluginError(
                reactivated.error.code,
                `Workspace switch activated no plugin: ${reactivated.error.message}`,
                {
                    retryable: reactivated.error.retryable,
                    ...(reactivated.error.details === undefined
                        ? {}
                        : { details: reactivated.error.details }),
                }
            );
        }
        // Notify the old generation only after the new scope has committed.
        // Subscribers are best-effort and may already be stale by the time
        // they run; the new setup receives the authoritative snapshot.
        const change = { previousId, id, reason: 'user' } as const;
        for (const listener of previousListeners) {
            notifyPluginListener(listener, change);
        }
        for (const listener of this.#eventListeners.get('workspace.changed') ?? []) {
            notifyPluginListener(
                listener as (payload: PluginEventMap['workspace.changed']) => void | Promise<void>,
                change
            );
        }
        return pluginOk({ id });
    }

    async install(definition: Or3PluginDefinition): Promise<PluginTestActivationResult> {
        return this.activate(definition);
    }

    async disable(): Promise<void> {
        this.#activeDefinition = undefined;
        await this.deactivate();
    }

    async activate(definition: Or3PluginDefinition): Promise<PluginTestActivationResult> {
        try {
            await this.deactivate();
        } catch (error) {
            return pluginError(
                'internal',
                error instanceof Error
                    ? `Plugin activation could not stop the previous generation: ${error.message}`
                    : 'Plugin activation could not stop the previous generation'
            );
        }
        if (!this.#simulate) {
            if (definition.manifest.trust !== 'trusted-host') {
                return pluginError('unsupported', 'Use createPortableTestHost for portable packages');
            }
            const unavailable = definition.manifest.requestedGrants.find(grant => !trustedGrants.has(grant));
            if (unavailable) return pluginError('unsupported', `Unqualified trusted grant: ${unavailable}`);
        }
        this.#activeDefinition = definition;
        const generation = ++this.#generation;
        const controller = new AbortController();
        const cleanups: Array<() => void | Promise<void>> = [];
        const activations: Array<() => void | Promise<void>> = [];
        this.#cleanupSink = cleanups;
        const requested = new Set(definition.manifest.requestedGrants);
        const grants = [...this.#approvedGrants].filter((grant) => requested.has(grant));
        const approved = new Set(grants);
        let stagedContributions = 0;
        let stagedHooks = 0;
        const handle = (dispose: () => void): PluginRegistrationHandle => {
            let disposed = false;
            const registration = Object.freeze({
                dispose: () => {
                    if (disposed) return;
                    disposed = true;
                    dispose();
                },
            });
            cleanups.push(registration.dispose);
            return registration;
        };
        // Palette registrations stay staged-local until commit: a setup that
        // is superseded mid-flight must never publish into (or later remove
        // from) the replacement generation's surfaces.
        let stagedPalettePostSources: PluginContribution[] = [];
        let stagedPaletteCommands: PluginContribution[] = [];
        let committed = false;
        const contributions: PluginContributions = {
            register: (contribution) => {
                if (controller.signal.aborted) throw new Error('Plugin activation was aborted');
                const kind = contribution.kind;
                const simulatedCommand = this.#simulate && kind === 'ui.command-palette.command';
                const grant = simulatedCommand ? 'ui.command-palette.register' : trustedContributionGrant(contribution, (id) => this.#commands.has(id));
                if (!approved.has(grant)) throw new Error(`Grant ${grant} was not approved`);
                if (!simulatedCommand && contribution.kind === 'ui.command-palette.command') {
                    const { id, handler = this.#commands.get(id)!.handler } = contribution.definition;
                    this.#commandHandlers.set(contribution.id, {
                        generation, handler: () => handler({ commandId: id, signal: controller.signal }),
                    });
                }
                stagedContributions += 1;
                if (committed && this.#activeGeneration === generation) {
                    this.#contributionCount = stagedContributions;
                }
                const recorded = contribution as PluginContribution;
                if (kind === 'ui.command-palette.post-source') {
                    stagedPalettePostSources.push(recorded);
                }
                if (kind === 'ui.command-palette.command') {
                    stagedPaletteCommands.push(recorded);
                }
                return handle(() => {
                    stagedContributions = Math.max(0, stagedContributions - 1);
                    if (kind === 'ui.command-palette.post-source') {
                        const index = stagedPalettePostSources.indexOf(recorded);
                        if (index >= 0) stagedPalettePostSources.splice(index, 1);
                    }
                    if (kind === 'ui.command-palette.command') {
                        const index = stagedPaletteCommands.indexOf(recorded);
                        if (index >= 0) stagedPaletteCommands.splice(index, 1);
                        if (this.#commandHandlers.get(contribution.id)?.generation === generation) {
                            this.#commandHandlers.delete(contribution.id);
                        }
                    }
                    if (committed && this.#activeGeneration === generation) {
                        this.#contributionCount = stagedContributions;
                    }
                });
            },
        };
        const hooks: PluginHooks = {
            emitAction: async () => pluginError('unsupported', 'Hook emission is unavailable'),
            onAction: (name: string) => {
                if (name.startsWith('workspace.files:') && !approved.has('files.catalog.read')) {
                    throw new Error('Workspace file hook grant was not approved');
                }
                if (!approvedActionHooks.has(name)) throw new Error(`Unsupported hook ${name}`);
                if (!approved.has('hooks.register')) {
                    throw new Error('Grant hooks.register was not approved');
                }
                stagedHooks += 1;
                return handle(() => {
                    stagedHooks = Math.max(0, stagedHooks - 1);
                });
            },
            onFilter: (name: string) => {
                if (name.startsWith('workspace.files:') && !approved.has('files.catalog.write')) {
                    throw new Error('Workspace file hook grant was not approved');
                }
                if (!approvedFilterHooks.has(name)) throw new Error(`Unsupported hook ${name}`);
                if (!approved.has('hooks.register')) {
                    throw new Error('Grant hooks.register was not approved');
                }
                stagedHooks += 1;
                return handle(() => {
                    stagedHooks = Math.max(0, stagedHooks - 1);
                });
            },
        };
        const features: PluginFeatureNegotiation = {
            has: (feature) => this.#supportedFeatures.has(feature),
            require: (feature) => {
                if (!this.#supportedFeatures.has(feature)) {
                    throw new Error(`Required test feature is unavailable: ${feature}`);
                }
            },
            optional: (feature) => this.#supportedFeatures.has(feature),
            available: this.#supportedFeatures,
        };
        const context = createHostPluginContext({
            identity: {
                pluginId: definition.manifest.id,
                version: definition.manifest.version,
                workspaceId: this.#workspaceId,
                generation,
                trust: definition.manifest.trust,
            },
            grants,
            signal: controller.signal,
            logger,
            features,
            hooks,
            contributions,
            clients: {
                createSettingsClient: (scope) => this.#createSettingsClient(scope),
                createStorageClient: (scope) => this.#createStorageClient(scope),
                createClients: (scope) => this.#createClients(scope),
            },
            onCleanup: (callback) => cleanups.push(callback),
            onActivate: (callback) => activations.push(callback),
        });
        // The generation is published before awaiting setup so a concurrent
        // disable/replacement can abort this attempt — but nothing commits to
        // the shared host state until the epoch check below passes.
        this.#activeGeneration = generation;
        this.#controller = controller;
        const disposeStaged = async (): Promise<void> => {
            controller.abort();
            for (const callback of [...cleanups].reverse()) {
                try {
                    await callback();
                } catch {
                    // Disposal is best effort; settlement below stays authoritative.
                }
            }
        };
        try {
            await definition.setup(context);
            for (const callback of activations) {
                if (controller.signal.aborted || this.#activeGeneration !== generation) break;
                await callback();
            }
            if (controller.signal.aborted || this.#activeGeneration !== generation) {
                // Superseded while setting up: dispose staged resources
                // locally and never touch the replacement's committed state.
                await disposeStaged();
                return pluginError(
                    'aborted',
                    'Plugin activation was superseded before it could commit'
                );
            }
            this.#cleanups = cleanups;
            this.#cleanupSink = undefined;
            this.#activeContext = context;
            this.#contributionCount = stagedContributions;
            this.#hookCount = stagedHooks;
            this.#palettePostSources.push(...stagedPalettePostSources);
            this.#paletteCommands.push(...stagedPaletteCommands);
            // Re-point disposal at the committed arrays so a later dispose
            // removes the global entry rather than a dropped staging copy.
            stagedPalettePostSources = this.#palettePostSources;
            stagedPaletteCommands = this.#paletteCommands;
            committed = true;
            return pluginOk({ context, generation });
        } catch (error) {
            await disposeStaged();
            if (this.#activeGeneration !== generation) {
                // A replacement owns the host now; its state must survive a
                // predecessor settling late. The supersede is authoritative.
                return pluginError(
                    'aborted',
                    'Plugin activation was superseded before it could commit'
                );
            }
            this.#activeGeneration = undefined;
            this.#controller = undefined;
            this.#cleanups = [];
            this.#cleanupSink = undefined;
            this.#activeContext = undefined;
            this.#activeDefinition = undefined;
            this.#contributionCount = 0;
            this.#hookCount = 0;
            return pluginError(
                'internal',
                error instanceof Error ? error.message : 'Plugin activation failed'
            );
        }
    }

    async deactivate(): Promise<void> {
        if (this.#activeGeneration === undefined) return;
        this.#controller?.abort();
        let firstFailure: unknown;
        for (const callback of [...this.#cleanups].reverse()) {
            try {
                await callback();
            } catch (error) {
                firstFailure ??= error;
            }
        }
        this.#activeGeneration = undefined;
        this.#controller = undefined;
        this.#cleanups = [];
        this.#cleanupSink = undefined;
        this.#activeContext = undefined;
        this.#contributionCount = 0;
        this.#hookCount = 0;
        this.#palettePostSources = [];
        this.#paletteCommands = [];
        this.#commandHandlers.clear();
        this.#commands.clear();
        this.#panes.clear();
        this.#uiDefinitions.clear();
        this.#chatRequestIds.clear();
        this.#eventListeners.clear();
        this.#workspaceListeners.clear();
        this.#activitySources.clear();
        if (firstFailure) throw firstFailure;
    }

    async #runCommand(commandId: string, data?: PluginJsonValue): Promise<PluginResult<PluginJsonValue>> {
        if (this.#activeGeneration === undefined || !this.#activeContext) {
            return pluginError('host-unavailable', 'No plugin is installed');
        }
        const command = this.#commands.get(commandId);
        if (!command) return pluginError('not-found', `Command ${commandId} was not found`);
        try {
            return await command.handler({
                commandId,
                signal: this.#activeContext.signal,
                ...(data === undefined ? {} : { data }),
            });
        } catch (error) {
            return pluginError('internal', error instanceof Error ? error.message : String(error));
        }
    }

    #registerUiDefinition(
        scope: HostPluginScope,
        surface: PluginUiSurface,
        definition: object,
        handle: (dispose: () => void) => PluginRegistrationHandle
    ): PluginRegistrationHandle {
        const rawDefinition = definition as Record<string, unknown>;
        if (
            typeof rawDefinition.id !== 'string' ||
            rawDefinition.id.length === 0 ||
            rawDefinition.id.length > 128 ||
            /[\u0000-\u001f\u007f]/.test(rawDefinition.id)
        ) {
            throw new Error(`${surface} registration id must be a bounded identifier`);
        }
        const label = rawDefinition.label ?? rawDefinition.title;
        if (typeof label !== 'string' || label.length === 0 || label.length > 256) {
            throw new Error(`${surface} registration requires a bounded label`);
        }
        const key = `${scope.pluginId}\u0000${surface}\u0000${rawDefinition.id}`;
        if (this.#uiDefinitions.has(key)) {
            throw new Error(`${surface} registration ${rawDefinition.id} is already registered`);
        }
        const recorded = {
            surface,
            id: rawDefinition.id,
            definition: rawDefinition as PluginJsonValue,
        } as const;
        this.#uiDefinitions.set(key, recorded);
        return handle(() => {
            if (this.#uiDefinitions.get(key) === recorded) this.#uiDefinitions.delete(key);
        });
    }

    #guard(scope: HostPluginScope, grant: PluginGrant, capability?: PluginTestCapability) {
        const scoped = this.#scopeFailure(scope, grant);
        if (scoped) return scoped;
        const failure = capability === undefined ? undefined : this.#failures.get(capability);
        if (failure && capability !== undefined) {
            this.#failures.delete(capability);
            return pluginError(failure.code, failure.message, {
                retryable: failure.retryable,
                details: failure.details,
            });
        }
        return null;
    }

    #resultGuard<T>(scope: HostPluginScope, grant: PluginGrant): PluginResult<T> | null {
        const denied = this.#guard(scope, grant);
        return denied ? denied : null;
    }

    #scopeFailure(scope: HostPluginScope, grant: PluginGrant): PluginResult<never> | null {
        if (scope.generation !== this.#activeGeneration) {
            return pluginError('conflict', 'Plugin generation is stale');
        }
        if (isScopeAborted(scope)) return pluginError('aborted', 'Plugin generation is stopped');
        if (!scope.grants.has(grant)) {
            return pluginError('permission-denied', `Grant ${grant} was not approved`);
        }
        return null;
    }

    #createClients(scope: HostPluginScope): PluginHostClients {
        const base = createUnsupportedPluginClients({ workspaceId: scope.workspaceId });
        const { secrets: secretsStore, files: filesStore } = this.#stateFor(scope);
        const guard = (grant: PluginGrant): void => {
            if (scope.generation !== this.#activeGeneration) {
                throw new Error('Plugin generation is stale');
            }
            if (isScopeAborted(scope)) throw new Error('Plugin generation is stopped');
            if (!scope.grants.has(grant)) {
                throw new Error(`Grant ${grant} was not approved`);
            }
        };
        const handle = (dispose: () => void): PluginRegistrationHandle => {
            let disposed = false;
            const registration = Object.freeze({
                dispose: () => {
                    if (disposed) return;
                    disposed = true;
                    dispose();
                },
            });
            (this.#cleanupSink ?? this.#cleanups).push(registration.dispose);
            return registration;
        };
        const emit = <K extends PluginEventName>(
            name: K,
            payload: PluginEventMap[K]
        ): void => {
            for (const listener of this.#eventListeners.get(name) ?? []) {
                notifyPluginListener(listener as (value: PluginEventMap[K]) => void | Promise<void>, payload);
            }
        };
        const events = {
            on: <K extends PluginEventName>(
                name: K,
                listener: (payload: PluginEventMap[K]) => void | Promise<void>
            ) => {
                guard(name === 'connections.changed' ? 'workspace.connections.read' : 'events.register');
                let listeners = this.#eventListeners.get(name);
                if (!listeners) {
                    listeners = new Set();
                    this.#eventListeners.set(name, listeners);
                }
                const callback = listener as (payload: never) => void | Promise<void>;
                listeners.add(callback);
                return handle(() => {
                    listeners.delete(callback);
                    if (listeners.size === 0) this.#eventListeners.delete(name);
                });
            },
        };
        const workspace = {
            id: scope.workspaceId,
            onChange: (listener: (change: PluginEventMap['workspace.changed']) => void | Promise<void>) => {
                guard('workspace.read');
                this.#workspaceListeners.add(listener);
                return handle(() => this.#workspaceListeners.delete(listener));
            },
            switch: async (id: string) => {
                const denied = this.#resultGuard<{ readonly id: string }>(scope, 'workspace.switch');
                if (denied) return denied;
                return this.switchWorkspace(id);
            },
            connections: base.workspace.connections,
        };
        const panes = {
            open: async (input: { app: string; data: PluginJsonValue; instanceKey?: string; target?: 'focus-or-new' | 'new' | 'replace-active' }) => {
                const denied = this.#resultGuard<PluginPaneRef>(scope, 'panes.open');
                if (denied) return denied;
                const validated = validatePluginPaneOpenInput(input);
                if (!validated.ok) {
                    const quota =
                        validated.message.includes('exceeds') ||
                        validated.message.includes('oversized') ||
                        validated.message.includes('items');
                    return pluginError(
                        quota ? 'quota-exceeded' : 'invalid-input',
                        validated.message
                    );
                }
                const { app, data, instanceKey, target = 'focus-or-new' } = validated.value;
                if (target === 'focus-or-new' && instanceKey) {
                    const existing = [...this.#panes.values()].find(
                        (pane) => pane.app === app && pane.instanceKey === instanceKey
                    );
                    if (existing) {
                        for (const pane of this.#panes.values()) pane.focused = false;
                        existing.focused = true;
                        return pluginOk({ id: existing.id, app: existing.app, instanceKey: existing.instanceKey });
                    }
                }
                if (target === 'replace-active') {
                    for (const [id, pane] of this.#panes) {
                        if (pane.focused) this.#panes.delete(id);
                    }
                }
                for (const pane of this.#panes.values()) pane.focused = false;
                const id = `pane-${++this.#nextPaneId}`;
                const resolvedInstanceKey = instanceKey ?? id;
                const ref = { id, app, instanceKey: resolvedInstanceKey };
                this.#panes.set(id, {
                    ...ref,
                    data,
                    focused: true,
                    ownerPluginId: scope.pluginId,
                    ownerGeneration: scope.generation,
                });
                (this.#cleanupSink ?? this.#cleanups).push(() => {
                    this.#panes.delete(id);
                });
                return pluginOk(ref);
            },
            focus: async (id: string) => {
                const denied = this.#resultGuard<void>(scope, 'panes.open');
                if (denied) return denied;
                const pane = this.#panes.get(id);
                if (!pane || pane.ownerPluginId !== scope.pluginId) {
                    return pluginError('not-found', `Pane ${id} was not found`);
                }
                for (const current of this.#panes.values()) current.focused = false;
                pane.focused = true;
                return pluginOk(undefined);
            },
            close: async (id: string) => {
                const denied = this.#resultGuard<void>(scope, 'panes.open');
                if (denied) return denied;
                const pane = this.#panes.get(id);
                if (!pane || pane.ownerPluginId !== scope.pluginId) {
                    return pluginError('not-found', `Pane ${id} was not found`);
                }
                this.#panes.delete(id);
                return pluginOk(undefined);
            },
        };
        const commands = {
            register: (definition: PluginCommandDefinition, handlerFn: PluginCommandHandler) => {
                guard('commands.register');
                if (this.#commands.has(definition.id)) {
                    throw new Error(`Command ${definition.id} is already registered`);
                }
                this.#commands.set(definition.id, { definition, handler: handlerFn, scope });
                return handle(() => this.#commands.delete(definition.id));
            },
            run: async (commandId: string, data?: PluginJsonValue) => {
                const command = this.#commands.get(commandId);
                if (!command) return pluginError('not-found', `Command ${commandId} was not found`);
                const commandGrant = command.scope.pluginId === scope.pluginId
                    ? 'commands.register'
                    : 'commands.run.public';
                const runDenied = this.#resultGuard<PluginJsonValue>(scope, commandGrant);
                if (runDenied) return runDenied;
                try {
                    const invocation: PluginCommandInvocation = {
                        commandId,
                        signal: scope.signal,
                        ...(data === undefined ? {} : { data }),
                    };
                    return await command.handler(invocation);
                } catch (error) {
                    return pluginError('internal', error instanceof Error ? error.message : String(error));
                }
            },
        };
        const ui = {
            registerSidebar: (definition: { id: string; label: string; icon?: string; order?: number }) => {
                guard('ui.sidebar.register');
                return this.#registerUiDefinition(scope, 'sidebar', definition, handle);
            },
            registerPane: (definition: { id: string; label: string; icon?: string; order?: number; dataVersion?: number }) => {
                guard('ui.pane.register');
                const validated = validatePluginPaneDefinition(definition);
                if (!validated.ok) throw new Error(validated.message);
                return this.#registerUiDefinition(scope, 'pane', validated.value, handle);
            },
            registerChatHomeWidget: (definition: PluginChatHomeWidgetDefinition) => {
                guard('ui.pane.register');
                if (!validTrustedChatHomeWidget(definition)) throw new Error('Invalid chat home widget definition');
                return this.#registerUiDefinition(scope, 'chat-home-widget', definition, handle);
            },
            registerCard: (definition: { id: string; title: string; order?: number }) => {
                guard('ui.card.register');
                return this.#registerUiDefinition(scope, 'card', definition, handle);
            },
            registerAction: (definition: { id: string; label: string; surface: 'sidebar' | 'pane' | 'chat' | 'message'; order?: number }) => {
                guard('ui.action.register');
                return this.#registerUiDefinition(scope, 'action', definition, handle);
            },
            toast: (input: { message: string; tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger'; durationMs?: number }) => {
                const denied = this.#resultGuard<void>(scope, 'ui.toast');
                if (denied) return denied;
                if (!input.message) return pluginError('invalid-input', 'Toast message is required');
                return pluginOk(undefined);
            },
            confirm: async () => {
                const denied = this.#resultGuard<boolean>(scope, 'ui.confirm');
                if (denied) return denied;
                return pluginOk(this.#confirmResult);
            },
            progress: (input: { label: string; max?: number }) => {
                const denied = this.#resultGuard<PluginProgressHandle>(scope, 'ui.progress');
                if (denied) return denied;
                if (!input.label) return pluginError('invalid-input', 'Progress label is required');
                let disposed = false;
                const progress = {
                    update: () => disposed ? pluginError('stale-context', 'Progress is disposed') : pluginOk(undefined),
                    dispose: () => { disposed = true; },
                };
                const registration = handle(progress.dispose);
                return pluginOk({ ...progress, dispose: registration.dispose });
            },
        };
        const chat = {
            create: async (input: { title?: string } = {}) => {
                const denied = this.#resultGuard<PluginChatRef>(scope, 'chat.create');
                if (denied) return denied;
                const id = `chat-${++this.#nextChatId}`;
                this.#chats.set(id, {
                    pluginId: scope.pluginId,
                    workspaceId: scope.workspaceId,
                    title: input.title,
                    messages: new Map(),
                });
                emit('chat.created', { chatId: id, ...(input.title ? { title: input.title } : {}) });
                return pluginOk({ id, ...(input.title ? { title: input.title } : {}) });
            },
            open: async (id: string) => {
                const denied = this.#resultGuard<PluginChatRef>(scope, 'chat.read');
                if (denied) return denied;
                const chatRecord = this.#chats.get(id);
                if (
                    !chatRecord ||
                    chatRecord.pluginId !== scope.pluginId ||
                    chatRecord.workspaceId !== scope.workspaceId
                ) return pluginError('not-found', `Chat ${id} was not found`);
                return pluginOk({ id, ...(chatRecord.title ? { title: chatRecord.title } : {}) });
            },
            appendMessage: async (
                chatId: string,
                message: PluginChatMessage,
                options: { readonly requestId?: string } = {}
            ) => {
                const denied = this.#resultGuard<{ readonly messageId: string }>(scope, 'chat.message.write');
                if (denied) return denied;
                const chatRecord = this.#chats.get(chatId);
                if (
                    !chatRecord ||
                    chatRecord.pluginId !== scope.pluginId ||
                    chatRecord.workspaceId !== scope.workspaceId
                ) return pluginError('not-found', `Chat ${chatId} was not found`);
                const validated = validatePluginChatMessage(message);
                if (!validated.ok) return pluginError('invalid-input', validated.message);
                const attachmentIds = new Set<string>([
                    ...(validated.value.fileIds ?? []),
                    ...(validated.value.attachments ?? []).map((attachment) => attachment.fileId),
                ]);
                for (const fileId of attachmentIds) {
                    if (!filesStore.has(fileId)) {
                        return pluginError('not-found', `File ${fileId} was not found`);
                    }
                }
                const requestId = options.requestId;
                if (requestId !== undefined) {
                    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId)) {
                        return pluginError('invalid-input', 'Chat requestId is invalid');
                    }
                    const requestKey = `${scope.pluginId}\u0000${chatId}\u0000${requestId}`;
                    const existing = this.#chatRequestIds.get(requestKey);
                    if (existing) return pluginOk({ messageId: existing });
                    this.#chatRequestIds.set(requestKey, `message-${this.#nextMessageId + 1}`);
                }
                const messageId = `message-${++this.#nextMessageId}`;
                chatRecord.messages.set(messageId, validated.value);
                emit('chat.message.created', { chatId, messageId, role: validated.value.role });
                return pluginOk({ messageId });
            },
        };
        const secrets = {
            get: async (key: string) => {
                const denied = this.#resultGuard<string | null>(scope, 'secrets.read');
                if (denied) return denied;
                const validKey = validatePluginSecretKey(key);
                if (!validKey.ok) return pluginError('invalid-input', validKey.message);
                return pluginOk(secretsStore.get(key)?.value ?? null);
            },
            set: async (
                key: string,
                value: string,
                options: { readonly persistence?: 'session' | 'remember' } = {}
            ) => {
                const denied = this.#resultGuard<void>(scope, 'secrets.write');
                if (denied) return denied;
                const validKey = validatePluginSecretKey(key);
                if (!validKey.ok) return pluginError('invalid-input', validKey.message);
                const validValue = validatePluginSecretValue(value);
                if (!validValue.ok) return pluginError('invalid-input', validValue.message);
                const revision = (secretsStore.get(key)?.revision ?? 0) + 1;
                secretsStore.set(key, {
                    value,
                    revision,
                    persistence: options.persistence === 'remember' ? 'persistent' : 'session',
                });
                return pluginOk(undefined);
            },
            delete: async (key: string) => {
                const denied = this.#resultGuard<void>(scope, 'secrets.write');
                if (denied) return denied;
                const validKey = validatePluginSecretKey(key);
                if (!validKey.ok) return pluginError('invalid-input', validKey.message);
                secretsStore.delete(key);
                return pluginOk(undefined);
            },
            ref: async (key: string) => {
                const denied = this.#resultGuard<PluginSecretRef>(scope, 'secrets.use');
                if (denied) return denied;
                const validKey = validatePluginSecretKey(key);
                if (!validKey.ok) return pluginError('invalid-input', validKey.message);
                const secret = secretsStore.get(key);
                if (!secret) return pluginError('not-found', `Secret ${key} was not found`);
                return pluginOk({
                    id: key,
                    revision: secret.revision,
                    owner: 'plugin' as const,
                    persistence: secret.persistence,
                    state: 'available' as const,
                });
            },
            status: async (key?: string) => {
                const denied = this.#resultGuard<PluginSecretState>(scope, 'secrets.use');
                if (denied) return denied;
                if (key !== undefined) {
                    const validKey = validatePluginSecretKey(key);
                    if (!validKey.ok) return pluginError('invalid-input', validKey.message);
                }
                const value: PluginSecretState = key === undefined
                    ? 'available'
                    : secretsStore.has(key) ? 'available' : 'missing';
                return pluginOk(value);
            },
            unlock: async () => {
                const denied = this.#resultGuard<void>(scope, 'secrets.use');
                if (denied) return denied;
                return pluginOk(undefined);
            },
        };
        const files = {
            pick: async (options: { multiple?: boolean; accept?: readonly string[]; signal?: AbortSignal } = {}) => {
                const denied = this.#resultGuard<readonly PluginFileRef[]>(scope, 'files.pick');
                if (denied) return denied;
                if (options.signal?.aborted) return pluginError('aborted', 'File selection was cancelled');
                if (!this.#simulate) return pluginError('unsupported', 'File selection is unavailable');
                const selected = [...filesStore.values()].filter((file) =>
                    !options.accept?.length || options.accept.some((accept) => file.mimeType === accept || accept === '*/*')
                );
                return pluginOk(options.multiple ? selected.map(({ data: _data, ...ref }) => ref) : selected.slice(0, 1).map(({ data: _data, ...ref }) => ref));
            },
            read: async (id: string, options: { signal?: AbortSignal } = {}) => {
                const denied = this.#resultGuard<PluginFileRead>(scope, 'files.read');
                if (denied) return denied;
                const file = filesStore.get(id);
                if (!file) return pluginError('not-found', `File ${id} was not found`);
                const validRef = validatePluginFileRef(file);
                if (!validRef.ok) return pluginError('internal', validRef.message);
                const controller = new AbortController();
                let settled = false;
                let settleResult!: (result: PluginResult<void>) => void;
                const result = new Promise<PluginResult<void>>((resolve) => {
                    settleResult = resolve;
                });
                let onAbort: (() => void) | undefined;
                let onScopeAbort: (() => void) | undefined;
                const settle = (value: PluginResult<void>) => {
                    if (settled) return;
                    settled = true;
                    settleResult(value);
                    if (onAbort && options.signal) {
                        options.signal.removeEventListener('abort', onAbort);
                    }
                    if (onScopeAbort) {
                        scope.signal.removeEventListener('abort', onScopeAbort);
                    }
                };
                const scopeFailure = () => this.#scopeFailure(scope, 'files.read');
                const abortRead = () => {
                    controller.abort();
                    settle(pluginError('aborted', 'File read was cancelled'));
                };
                onAbort = () => abortRead();
                // Generation teardown while the iterator is idle must still
                // settle the result: the activation signal aborts the read.
                onScopeAbort = () => abortRead();
                options.signal?.addEventListener('abort', onAbort, { once: true });
                scope.signal.addEventListener('abort', onScopeAbort, { once: true });
                if (options.signal?.aborted) {
                    controller.abort();
                    settle(pluginError('aborted', 'File read was cancelled'));
                }
                const chunks = async function* () {
                    try {
                        for (let offset = 0; offset < file.data.byteLength; offset += 64 * 1024) {
                            const stale = scopeFailure();
                            if (stale) {
                                settle(stale);
                                return;
                            }
                            if (controller.signal.aborted) {
                                settle(pluginError('aborted', 'File read was cancelled'));
                                return;
                            }
                            yield file.data.slice(offset, Math.min(offset + 64 * 1024, file.data.byteLength));
                        }
                        settle(pluginOk(undefined));
                    } finally {
                        // Breaking out of the iteration (or an idle generator
                        // dropped by its consumer) still settles exactly once:
                        // abandoning the stream cancels the transfer.
                        if (!settled) {
                            settle(pluginError('aborted', 'File read was cancelled'));
                        }
                    }
                };
                const iterable: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]: chunks };
                return pluginOk({
                    ...iterable,
                    result,
                    cancel: () => {
                        controller.abort();
                        settle(pluginError('aborted', 'File read was cancelled'));
                    },
                } as PluginFileRead);
            },
            write: async (input: { name: string; mimeType: string; data: AsyncIterable<Uint8Array>; replace?: { id: string; ifRevision: number }; signal?: AbortSignal }) => {
                const denied = this.#resultGuard<PluginFileRef>(scope, 'files.write');
                if (denied) return denied;
                if (input.signal?.aborted) return pluginError('aborted', 'File write was cancelled');
                const metadata = validatePluginFileRef({
                    id: input.replace?.id ?? 'file-pending',
                    name: input.name,
                    mimeType: input.mimeType,
                    size: 0,
                    revision: 1,
                    origin: 'generated',
                });
                if (!metadata.ok) return pluginError('invalid-input', metadata.message);
                if (input.replace) {
                    const current = filesStore.get(input.replace.id);
                    if (!current || (current.revision ?? 0) !== input.replace.ifRevision) {
                        return pluginError('conflict', 'File revision is stale');
                    }
                }
                const parts: Uint8Array[] = [];
                let size = 0;
                let iterator: AsyncIterator<Uint8Array> | undefined;
                let completed = false;
                let cancel!: () => void;
                const cancelled = new Promise<IteratorResult<Uint8Array>>((resolve) => {
                    cancel = () => resolve({ done: true, value: undefined });
                });
                input.signal?.addEventListener('abort', cancel, { once: true });
                scope.signal.addEventListener('abort', cancel, { once: true });
                try {
                    if (input.signal?.aborted || isScopeAborted(scope)) return pluginError('aborted', 'File write was cancelled');
                    iterator = input.data[Symbol.asyncIterator]();
                    for (;;) {
                        const next = await Promise.race([cancelled, iterator.next()]);
                        if (input.signal?.aborted || isScopeAborted(scope)) return pluginError('aborted', 'File write was cancelled');
                        if (next.done) { completed = true; break; }
                        const chunk = next.value;
                        if (!isUint8Chunk(chunk)) {
                            return pluginError('invalid-input', 'File chunks must be Uint8Array values');
                        }
                        size += chunk.byteLength;
                        if (size > 4 * 1024 * 1024) return pluginError('quota-exceeded', 'File exceeds the test host limit');
                        parts.push(new Uint8Array(chunk));
                    }
                } catch (error) {
                    if (input.signal?.aborted || isScopeAborted(scope)) return pluginError('aborted', 'File write was cancelled');
                    return pluginError('internal', error instanceof Error ? error.message : 'File input failed');
                } finally {
                    input.signal?.removeEventListener('abort', cancel);
                    scope.signal.removeEventListener('abort', cancel);
                    // A producer may never settle next()/return(). Request cleanup
                    // without allowing that producer to hold cancellation hostage.
                    if (!completed) {
                        try { void Promise.resolve(iterator?.return?.()).catch(() => {}); }
                        catch { /* The transfer's original result stays authoritative. */ }
                    }
                }
                // The iterable may have finished after a cancellation landed
                // in its final next(): check both the caller and generation
                // signals again immediately before commit.
                if (input.signal?.aborted || isScopeAborted(scope)) {
                    return pluginError('aborted', 'File write was cancelled');
                }
                const stale = this.#scopeFailure(scope, 'files.write');
                if (stale) return stale;
                if (input.replace) {
                    const current = filesStore.get(input.replace.id);
                    if (!current || (current.revision ?? 0) !== input.replace.ifRevision) {
                        return pluginError('conflict', 'File revision is stale');
                    }
                }
                const data = new Uint8Array(size);
                let offset = 0;
                for (const part of parts) { data.set(part, offset); offset += part.byteLength; }
                let id = input.replace?.id;
                if (!id) {
                    let nextId = filesStore.size + 1;
                    id = `file-${nextId}`;
                    while (filesStore.has(id)) {
                        nextId += 1;
                        id = `file-${nextId}`;
                    }
                }
                const revision = (filesStore.get(id)?.revision ?? 0) + 1;
                const ref: PluginTestFile = { id, name: input.name, mimeType: input.mimeType, size, revision, origin: 'generated', data };
                const validRef = validatePluginFileRef(ref);
                if (!validRef.ok) return pluginError('invalid-input', validRef.message);
                filesStore.set(id, ref);
                const { data: _data, ...publicRef } = ref;
                return pluginOk(publicRef);
            },
        };
        const activity = {
            registerSource: (input: PluginActivitySource) => {
                guard('activity.register');
                if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(input.id) || input.id.length > 100) {
                    throw new Error('Activity source id is invalid');
                }
                if (!input.label || input.label.length > 100) {
                    throw new Error('Activity source label is invalid');
                }
                const key = `${scope.pluginId}\u0000${input.id}`;
                if (this.#activitySources.has(key)) {
                    throw new Error(`Activity source ${input.id} is already registered`);
                }
                this.#activitySources.set(key, { pluginId: scope.pluginId, source: input });
                return handle(() => {
                    if (this.#activitySources.get(key)?.source === input) {
                        this.#activitySources.delete(key);
                    }
                });
            },
        };
        return {
            ...base,
            ui: { ...base.ui, ...ui },
            panes: { ...base.panes, ...panes },
            commands,
            chat: { ...base.chat, ...chat },
            workspace,
            events,
            secrets,
            files: { ...base.files, ...files },
            activity,
        };
    }

    #createSettingsClient(scope: HostPluginScope): PluginSettingsClient {
        const { settings, defaults, revisions } = this.#stateFor(scope);
        const write = async (key: string, mutation: { value: PluginJsonValue } | null) => {
            const denied = this.#guard(scope, 'settings.write', 'settings') ?? invalidStoreKey(key, 'Setting');
            if (denied) return denied;
            if (mutation) {
                settings.set(key, cloneTestValue(mutation.value));
            } else {
                const fallback = defaults.get(key);
                if (fallback === undefined) settings.delete(key);
                else settings.set(key, cloneTestValue(fallback));
            }
            const revision = (revisions.get(key) ?? 0) + 1;
            revisions.set(key, revision);
            for (const listener of this.#eventListeners.get('settings.changed') ?? []) {
                notifyPluginListener(
                    listener as (value: PluginEventMap['settings.changed']) => void | Promise<void>,
                    { key, revision, deleted: mutation === null }
                );
            }
            return pluginOk(undefined);
        };
        return Object.freeze({
            get: async <T extends PluginJsonValue>(key: string) => {
                const denied = this.#guard(scope, 'settings.read', 'settings') ?? invalidStoreKey(key, 'Setting');
                if (denied) return denied;
                const stored = settings.get(key) ?? null;
                return pluginOk((stored === null ? null : cloneTestValue(stored)) as T | null);
            },
            list: async () => {
                const denied = this.#guard(scope, 'settings.read', 'settings');
                if (denied) return denied;
                const snapshot: Record<string, PluginJsonValue> = {};
                for (const [key, value] of settings) snapshot[key] = cloneTestValue(value);
                return pluginOk(Object.freeze(snapshot));
            },
            set: (key: string, value: PluginJsonValue) => write(key, { value }),
            delete: (key: string) => write(key, null),
        });
    }

    #stateFor(scope: HostPluginScope) {
        const key = `${scope.workspaceId}\u0000${scope.pluginId}`;
        let state = this.#workspaces.get(key);
        if (!state) {
            this.#initialStateOwner ??= scope.pluginId;
            const owned = this.#initialStateOwner === scope.pluginId && this.#initialWorkspaceId === scope.workspaceId;
            state = createWorkspaceState(owned ? this.#fixture : {});
            this.#workspaces.set(key, state);
        }
        return state;
    }

    #createStorageClient(scope: HostPluginScope): PluginStorageClient {
        const { storage } = this.#stateFor(scope);
        // An empty initial storage scope is seeded each time the fixture is activated.
        if (this.#initialStateOwner === scope.pluginId && scope.workspaceId === this.#initialWorkspaceId &&
            storage.values.size === 0) {
            for (const [key, value] of Object.entries(this.#fixture.initialStorage ?? {})) {
                storage.values.set(key, cloneTestValue(value));
                storage.revisions.set(key, 1);
                storage.updatedAt.set(key, 0);
            }
        }
        const listEntries = (prefix: string, cursor?: string) => [...storage.values.entries()]
            .filter(([key]) => key.startsWith(prefix) && (cursor === undefined || comparePluginStorageKeys(key, cursor) > 0))
            .sort(([left], [right]) => comparePluginStorageKeys(left, right))
            .map(([key, value]) => ({
                key,
                sizeBytes: new TextEncoder().encode(JSON.stringify(value)).byteLength,
                updatedAt: storage.updatedAt.get(key) ?? 0,
                revision: storage.revisions.get(key) ?? 0,
            }));
        return Object.freeze({
            get: async <T extends PluginJsonValue>(key: string) => {
                const denied = this.#guard(scope, 'storage.read', 'storage') ?? invalidStoreKey(key, 'Storage');
                if (denied) return denied;
                const stored = storage.values.get(key) ?? null;
                return pluginOk((stored === null ? null : cloneTestValue(stored)) as T | null);
            },
            getRecord: async <T extends PluginJsonValue>(key: string) => {
                const denied = this.#guard(scope, 'storage.read', 'storage') ?? invalidStoreKey(key, 'Storage');
                if (denied) return denied;
                const stored = (storage.values.get(key) ?? null) as T | null;
                const value = stored === null ? null : cloneTestValue(stored);
                return pluginOk({
                    value,
                    revision: storage.revisions.get(key) ?? 0,
                    sizeBytes: value === null ? 0 : new TextEncoder().encode(JSON.stringify(value)).byteLength,
                    updatedAt: storage.updatedAt.get(key) ?? 0,
                });
            },
            set: async (
                key: string,
                value: PluginJsonValue,
                options: PluginStorageMutationOptions = {}
            ) => {
                const denied = this.#guard(scope, 'storage.write', 'storage') ?? invalidStoreKey(key, 'Storage');
                if (denied) return denied;
                let serialized: string;
                try {
                    const encoded = JSON.stringify(value);
                    if (typeof encoded !== 'string') {
                        return pluginError('invalid-input', 'Storage values must be JSON-serializable');
                    }
                    serialized = encoded;
                } catch {
                    return pluginError('invalid-input', 'Storage values must be JSON-serializable');
                }
                if (new TextEncoder().encode(serialized).byteLength > 32 * 1024) {
                    return pluginError('quota-exceeded', 'Storage values must be at most 32768 bytes');
                }
                const currentRevision = storage.revisions.get(key) ?? 0;
                if (
                    options.ifRevision !== undefined &&
                    (options.ifRevision === null
                        ? storage.values.has(key)
                        : options.ifRevision !== currentRevision)
                ) {
                    return pluginError('conflict', 'Storage revision is stale', {
                        details: { key, expected: options.ifRevision, current: currentRevision },
                    });
                }
                storage.values.set(key, cloneTestValue(value));
                storage.revisions.set(key, currentRevision + 1);
                storage.updatedAt.set(key, Date.now());
                return pluginOk(undefined);
            },
            delete: async (key: string) => {
                const denied = this.#guard(scope, 'storage.write', 'storage') ?? invalidStoreKey(key, 'Storage');
                if (denied) return denied;
                storage.values.delete(key);
                storage.revisions.delete(key);
                storage.updatedAt.delete(key);
                return pluginOk(undefined);
            },
            list: async (prefix = '') => {
                const denied = this.#guard(scope, 'storage.read', 'storage');
                if (denied) return denied;
                if (prefix.length > 200 || prefix.includes('\u0000')) {
                    return pluginError('invalid-input', 'Storage list prefix is invalid');
                }
                return pluginOk(listEntries(prefix));
            },
            listPage: async (options: { prefix?: string; cursor?: string; limit?: number } = {}) => {
                const denied = this.#guard(scope, 'storage.read', 'storage');
                if (denied) return denied;
                const prefix = options.prefix ?? '';
                if (prefix.length > 200 || prefix.includes('\u0000')) {
                    return pluginError('invalid-input', 'Storage list prefix is invalid');
                }
                if (options.cursor !== undefined && !options.cursor.startsWith('cursor:')) {
                    return pluginError('invalid-input', 'Storage list cursor is invalid');
                }
                const requestedLimit = typeof options.limit === 'number' && Number.isFinite(options.limit)
                    ? Math.floor(options.limit)
                    : 100;
                const limit = Math.max(1, Math.min(200, requestedLimit));
                const cursor = options.cursor?.startsWith('cursor:') ? options.cursor.slice(7) : '';
                if (cursor.length > 200 || cursor.includes('\u0000')) {
                    return pluginError('invalid-input', 'Storage list cursor is invalid');
                }
                const entries = listEntries(prefix, cursor);
                const page = entries.slice(0, limit);
                return pluginOk({
                    entries: page,
                    ...(entries.length > page.length && page.length > 0
                        ? { nextCursor: `cursor:${page[page.length - 1]!.key}` }
                        : {}),
                });
            },
        });
    }
}

export function createPluginTestHost(options: PluginTestHostOptions = {}): PluginTestHost {
    return new PluginTestHost(options);
}

/** Recommended short name for the host-backed SDK harness. */
export function createTestHost(options: PluginTestHostOptions = {}): PluginTestHost {
    return createPluginTestHost(options);
}

/* ---------------------------------------------------------------------------
 * Portable profile test host
 * ------------------------------------------------------------------------ */

export interface PortableTestCall {
    readonly method: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly deadlineMs?: number;
}

export type PortableTestResponse = unknown | ((params: Readonly<Record<string, unknown>>) => unknown);

export interface PortableTestHostOptions {
    /** Version supplied by the simulated host, independent of the worker definition. */
    readonly version?: string;
    /** Workspace-visible capture metadata to return from the mediated media API. */
    readonly captures?: readonly import('./portable-media').PortableAudioCaptureMetadata[];
    readonly approvedGrants?: readonly PluginGrant[];
    readonly supportedFeatures?: readonly string[];
    readonly pluginId?: string;
    readonly generation?: number;
    /** Canned capability answers: `ai.models`, `ai.complete`, custom methods. */
    readonly responses?: Readonly<Record<string, PortableTestResponse>>;
    readonly initialSettings?: Readonly<Record<string, PluginJsonValue>>;
    readonly initialStorage?: Readonly<Record<string, PluginJsonValue>>;
    /**
     * Capabilities this host does not provide. A call to an unavailable
     * capability is refused like the production broker refuses an unregistered
     * method, so a package cannot pass its tests against a host that would not
     * expose the capability in production.
     */
    readonly unavailableCapabilities?: readonly PluginTestCapability[];
}

export interface PortableTestHost {
    readonly client: PortableClient;
    readonly bootstrap: {
        readonly version: string;
        readonly trust: 'isolated-client';
        readonly pluginId: string;
        readonly workspaceId: string;
        readonly abiVersion: number;
        readonly features: readonly string[];
        readonly grants: readonly string[];
        readonly session: { readonly sessionId: string; readonly sourceId: string; readonly generation: number };
    };
    readonly calls: PortableTestCall[];
    readonly renders: PortableUiView[];
    readonly contributions: readonly { readonly slot: string; readonly id: string; readonly view: PortableUiView }[];
    readonly events: readonly { readonly name: string; readonly payload: Readonly<Record<string, unknown>> }[];
    /** Inject a host-origin event. client.emit() records outbound events only. */
    emitHostEvent(name: string, payload?: Readonly<Record<string, unknown>>): void;
    readonly settings: Map<string, PluginJsonValue>;
    readonly storage: Map<string, PluginJsonValue>;
    /**
     * Deliver a host→plugin request exactly as the runtime would: the resolved
     * value is the same `{ ok, result } | { ok: false, code, message }` envelope
     * `WorkerIsolationRuntime.callPlugin()` produces, never the raw handler
     * payload. Package tests must read `result` like production code does.
     */
    invokeRequest(
        method: string,
        params?: Readonly<Record<string, unknown>>
    ): Promise<{ readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly code: string; readonly message: string }>;
    /** True when a request handler is registered for the method. */
    hasRequestHandler(method: string): boolean;
}

/* ---------------------------------------------------------------------------
 * Portable UI validation mirror
 *
 * The host re-validates every rendered tree in `shared/plugins/isolation/
 * ui-primitives.ts`. The SDK package cannot import host code, so this mirrors
 * the host's schema and budgets for the test host. `tests/unit/
 * plugin-sdk-test-harness.test.ts` runs a corpus through both validators so a
 * drift in either one fails a repository test instead of silently weakening
 * package tests.
 * ------------------------------------------------------------------------ */

const TEST_UI_MAX_TEXT_BYTES = 8 * 1024;
const TEST_UI_MAX_TREE_BYTES = 64 * 1024;
const TEST_UI_MAX_NODES = 1000;
const TEST_UI_MAX_DEPTH = 12;
/** Whole-tree item budget (`maxUiTreeItems` in the host containment budgets). */
const TEST_UI_MAX_TREE_ITEMS = 12_000;
/** Per-collection cap (`PORTABLE_UI_MAX_ITEMS`: children, list items, rows). */
const TEST_UI_MAX_ITEMS = 200;
const TEST_UI_MAX_COLUMNS = 12;
const TEST_UI_MAX_OPTIONS = 100;
const TEST_UI_MAX_BADGES = 4;
const TEST_UI_MAX_ITEM_CHILDREN = 50;
const TEST_UI_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

const TEST_UI_FIELD_TYPES = new Set(['field.text', 'field.textarea', 'field.select', 'field.toggle', 'field.color', 'field.range']);
const TEST_UI_HEX = /^#[0-9a-f]{6}$/i;
const TEST_UI_TONES = ['neutral', 'info', 'success', 'warning', 'danger'];
const TEST_UI_TEXT_TONES = ['default', 'muted', 'success', 'warning', 'danger'];
const TEST_UI_ACCENTS = ['slate', 'blue', 'violet', 'pink', 'green', 'amber', 'orange', 'red'];

function testUtf8Bytes(value: string): number {
    return new TextEncoder().encode(value).byteLength;
}

/**
 * Validate a rendered view the way the host does: known node types, host-safe
 * identifiers, per-string and whole-tree text budgets, node/depth/item caps.
 * Throws on the first violation with the offending field named.
 */
export function assertValidPortableTestView(view: PortableUiView, source: string): void {
    const rawView: unknown = view;
    if (!rawView || typeof rawView !== 'object' || !Array.isArray((rawView as { nodes?: unknown }).nodes)) {
        throw new Error(`${source}: render() requires a PortableUiView ({ title?, nodes })`);
    }
    let nodes = 0;
    let textBytes = 0;
    let items = 0;
    let maxDepth = 0;

    function fail(message: string): never {
        throw new Error(`${source}: ${message}`);
    }
    const addText = (value: string): void => {
        textBytes += testUtf8Bytes(value);
        if (textBytes > TEST_UI_MAX_TREE_BYTES) {
            fail(`UI tree text exceeds ${TEST_UI_MAX_TREE_BYTES} bytes`);
        }
    };
    const visitData = (value: unknown): void => {
        if (typeof value === 'string') {
            addText(value);
            return;
        }
        if (Array.isArray(value)) {
            items += value.length;
            if (items > TEST_UI_MAX_TREE_ITEMS) {
                fail(`UI tree has more than ${TEST_UI_MAX_TREE_ITEMS} items`);
            }
            for (const entry of value) visitData(entry);
            return;
        }
        if (value && typeof value === 'object') {
            const entries = Object.entries(value as Record<string, unknown>);
            items += entries.length;
            if (items > TEST_UI_MAX_TREE_ITEMS) {
                fail(`UI tree has more than ${TEST_UI_MAX_TREE_ITEMS} items`);
            }
            for (const [, entry] of entries) visitData(entry);
        }
    };
    const boundedString = (value: unknown, field: string, maxBytes = TEST_UI_MAX_TEXT_BYTES): string => {
        if (typeof value !== 'string') return fail(`${field} must be a string`);
        if (testUtf8Bytes(value) > maxBytes) fail(`${field} exceeds ${maxBytes} bytes`);
        return value;
    };
    const boundedId = (value: unknown, field: string): string => {
        if (typeof value !== 'string' || !TEST_UI_ID_PATTERN.test(value)) {
            fail(`${field} must match ${String(TEST_UI_ID_PATTERN)}`);
        }
        return value;
    };
    const validateFieldChange = (value: unknown, field: string): void => {
        if (value !== undefined && boundedId(value, field).startsWith('host.')) {
            fail(`${field} must name a plugin action`);
        }
    };
    /**
     * Per-collection cap only. The whole-tree item budget is counted once, by
     * the generic `visitData` pass over the node's fields, exactly like the
     * host's `walkData`; counting here too would refuse trees production accepts.
     */
    const boundedNumber = (value: unknown, field: string, min: number, max: number): number => {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
            fail(`${field} must be a number from ${min} to ${max}`);
        }
        return value;
    };
    const hexColor = (value: unknown, field: string): void => {
        if (typeof value !== 'string' || !TEST_UI_HEX.test(value)) {
            fail(`${field} must be a 6-digit hex color such as #3366cc`);
        }
    };
    const boundedItems = (value: unknown, field: string, max: number): readonly unknown[] => {
        if (!Array.isArray(value)) fail(`${field} must be an array`);
        if (value.length > max) fail(`${field} exceeds ${max}`);
        return value;
    };

    const visit = (raw: unknown, depth: number): void => {
        if (depth > TEST_UI_MAX_DEPTH) fail(`UI tree depth exceeds ${TEST_UI_MAX_DEPTH}`);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('UI node must be an object');
        maxDepth = Math.max(maxDepth, depth);
        nodes += 1;
        if (nodes > TEST_UI_MAX_NODES) fail(`UI tree has more than ${TEST_UI_MAX_NODES} nodes`);
        const node = raw as Record<string, unknown>;
        const type = typeof node.type === 'string' ? node.type : '';
        switch (type) {
            case 'heading':
                boundedString(node.text, 'heading.text', 512);
                if (node.level !== undefined && node.level !== 2 && node.level !== 3) fail('heading.level must be 2 or 3');
                if (node.description !== undefined) boundedString(node.description, 'heading.description', 1024);
                if (node.meta !== undefined) boundedString(node.meta, 'heading.meta', 256);
                break;
            case 'badge':
                boundedString(node.label, 'badge.label', 64);
                if (node.tone !== undefined && !TEST_UI_TONES.includes(String(node.tone))) {
                    fail('badge.tone must be one of neutral|info|success|warning|danger');
                }
                break;
            case 'divider':
                break;
            case 'item':
                boundedId(node.id, 'item.id');
                boundedString(node.label, 'item.label', 512);
                boundedString(node.action, 'item.action', 256);
                if (node.description !== undefined) boundedString(node.description, 'item.description', 1024);
                if (node.meta !== undefined) boundedString(node.meta, 'item.meta', 256);
                if (node.color !== undefined && !TEST_UI_ACCENTS.includes(String(node.color))) {
                    fail('item.color must be a known accent');
                }
                if (node.badges !== undefined) {
                    const badges = boundedItems(node.badges, 'item.badges', TEST_UI_MAX_BADGES);
                    for (const badge of badges) {
                        if (!badge || typeof badge !== 'object' || Array.isArray(badge)) {
                            fail('item.badges entries must be objects');
                        }
                        const record = badge as { label?: unknown; tone?: unknown };
                        boundedString(record.label, 'badge.label', 64);
                        if (record.tone !== undefined && !TEST_UI_TONES.includes(String(record.tone))) {
                            fail('badge.tone must be one of neutral|info|success|warning|danger');
                        }
                    }
                }
                if (node.deleteAction !== undefined) boundedString(node.deleteAction, 'item.deleteAction', 256);
                if (node.detailAction !== undefined) boundedString(node.detailAction, 'item.detailAction', 256);
                if (node.expandAction !== undefined) boundedString(node.expandAction, 'item.expandAction', 256);
                if (node.expanded !== undefined && typeof node.expanded !== 'boolean') {
                    fail('item.expanded must be boolean');
                }
                if (node.selected !== undefined && typeof node.selected !== 'boolean') fail('item.selected must be boolean');
                if (node.checked !== undefined && typeof node.checked !== 'boolean') fail('item.checked must be boolean');
                if (node.children !== undefined) {
                    boundedItems(node.children, 'item.children', TEST_UI_MAX_ITEM_CHILDREN);
                }
                break;
            case 'columns': {
                const bands = boundedItems(node.children, 'columns children', TEST_UI_MAX_COLUMNS);
                if (bands.length === 0) fail('columns requires column children');
                for (const band of bands) {
                    if (!band || typeof band !== 'object' || Array.isArray(band)) {
                        fail('columns children must be column nodes');
                    }
                    if ((band as { type?: unknown }).type !== 'column') {
                        fail('columns children must be column nodes');
                    }
                }
                break;
            }
            case 'column':
                if (
                    node.width !== undefined &&
                    !['sm', 'md', 'lg', 'fill'].includes(String(node.width))
                ) {
                    fail('column.width must be sm|md|lg|fill');
                }
                break;
            case 'text':
                boundedString(node.text, 'text');
                if (node.tone !== undefined && !TEST_UI_TEXT_TONES.includes(String(node.tone))) {
                    fail('text.tone must be one of default|muted|success|warning|danger');
                }
                break;
            case 'markdown':
                boundedString(node.markdown, 'markdown');
                break;
            case 'link': {
                boundedString(node.label, 'label', 512);
                const href = boundedString(node.href, 'href', 2048);
                if (!/^https:\/\//.test(href)) fail('link href must be an https URL');
                break;
            }
            case 'result':
                boundedString(node.label, 'result.label', 512);
                boundedString(node.text, 'result.text');
                break;
            case 'field.color':
            case 'field.range': {
                boundedId(node.id, 'field.id');
                boundedString(node.label, 'field.label', 512);
                if (node.value !== undefined) boundedString(node.value, 'field.value', 64);
                if (node.description !== undefined) boundedString(node.description, 'field.description');
                validateFieldChange(node.onChange, `${type}.onChange`);
                if (type === 'field.range') {
                    const min = boundedNumber(node.min, 'field.range.min', -1e6, 1e6);
                    const max = boundedNumber(node.max, 'field.range.max', -1e6, 1e6);
                    if (max <= min) fail('field.range.max must be greater than min');
                    if (node.step !== undefined) boundedNumber(node.step, 'field.range.step', Number.MIN_VALUE, max - min);
                    if (node.unit !== undefined) boundedString(node.unit, 'field.range.unit', 8);
                }
                break;
            }
            case 'pane':
                if (depth !== 1 || view.nodes.length !== 1 || node !== view.nodes[0] || source === 'contribute') fail('A pane must be the only root node in its view.');
                parsePortablePane(node);
                break;
            case 'audio.recorder': break;
            case 'keypad': parsePortableKeypad(node); break;
            case 'swatch':
                hexColor(node.color, 'swatch.color');
                boundedString(node.label, 'swatch.label', 256);
                if (node.description !== undefined) boundedString(node.description, 'swatch.description', 512);
                if (node.textColor !== undefined) hexColor(node.textColor, 'swatch.textColor');
                break;
            case 'gradient': {
                boundedString(node.label, 'gradient.label', 512);
                boundedNumber(node.angle, 'gradient.angle', -1e6, 1e6);
                const stops = boundedItems(node.stops, 'gradient.stops', 8);
                if (stops.length < 2) fail('gradient.stops requires 2 to 8 stops');
                for (const stop of stops) {
                    const record = (stop ?? {}) as { color?: unknown; position?: unknown };
                    hexColor(record.color, 'gradient.stop.color');
                    if (record.position !== undefined) boundedNumber(record.position, 'gradient.stop.position', 0, 100);
                }
                break;
            }
            case 'shadow': {
                boundedString(node.label, 'shadow.label', 256);
                if (node.description !== undefined) boundedString(node.description, 'shadow.description', 512);
                if (node.surface !== undefined && !['theme', 'light', 'dark'].includes(String(node.surface))) {
                    fail('shadow.surface must be one of theme|light|dark');
                }
                const layers = boundedItems(node.shadows, 'shadow.shadows', 4);
                if (layers.length < 1) fail('shadow.shadows requires 1 to 4 layers');
                for (const layer of layers) {
                    const record = (layer ?? {}) as Record<string, unknown>;
                    for (const key of ['x', 'y', 'spread']) boundedNumber(record[key], `shadow.${key}`, -500, 500);
                    boundedNumber(record.blur, 'shadow.blur', 0, 500);
                    hexColor(record.color, 'shadow.color');
                    if (record.opacity !== undefined) boundedNumber(record.opacity, 'shadow.opacity', 0, 1);
                    if (record.inset !== undefined && typeof record.inset !== 'boolean') fail('shadow.inset must be boolean');
                }
                break;
            }
            case 'progress': {
                const value = Number(node.value);
                if (!Number.isFinite(value)) fail('progress.value must be a number');
                if (node.max !== undefined && (!Number.isFinite(Number(node.max)) || Number(node.max) <= 0)) {
                    fail('progress.max must be a positive number');
                }
                if (node.label !== undefined) boundedString(node.label, 'progress.label', 512);
                break;
            }
            case 'list': {
                const listItems = boundedItems(node.items, 'list items', TEST_UI_MAX_ITEMS);
                for (const item of listItems) {
                    if (!item || typeof item !== 'object' || Array.isArray(item)) {
                        fail('list items must be objects');
                    }
                    const record = item as { label?: unknown; description?: unknown };
                    boundedString(record.label, 'item.label', 512);
                    if (record.description !== undefined) {
                        boundedString(record.description, 'item.description');
                    }
                }
                break;
            }
            case 'table': {
                const columns = boundedItems(node.columns, 'table columns', TEST_UI_MAX_COLUMNS);
                if (columns.length === 0) fail('table requires columns');
                for (const column of columns) {
                    if (!column || typeof column !== 'object' || Array.isArray(column)) {
                        fail('table columns must be objects');
                    }
                    const record = column as { key?: unknown; label?: unknown };
                    boundedString(record.key, 'column.key', 64);
                    boundedString(record.label, 'column.label', 512);
                }
                const rows = boundedItems(node.rows, 'table rows', TEST_UI_MAX_ITEMS);
                for (const row of rows) {
                    if (!row || typeof row !== 'object' || Array.isArray(row)) {
                        fail('table rows must be objects');
                    }
                    const record = row as Record<string, unknown>;
                    for (const column of columns) {
                        const key = String((column as { key: string }).key);
                        const cell = record[key];
                        if (cell === undefined || cell === null) continue;
                        boundedString(String(cell), `table cell ${key}`);
                    }
                }
                if (node.caption !== undefined) boundedString(node.caption, 'table.caption', 512);
                break;
            }
            case 'open-document':
                boundedString(node.label, 'open-document.label', 512);
                boundedId(node.documentId, 'open-document.documentId');
                break;
            case 'open-pane':
                boundedString(node.label, 'open-pane.label', 512);
                boundedId(node.paneId, 'open-pane.paneId');
                break;
            case 'form': {
                boundedId(node.id, 'form.id');
                if (
                    node.layout !== undefined &&
                    !['card', 'inline', 'plain'].includes(String(node.layout))
                ) {
                    fail('form.layout must be card|inline|plain');
                }
                const formChildren = Array.isArray(node.children) ? node.children : [];
                for (const child of formChildren) {
                    const childType =
                        child && typeof child === 'object' && !Array.isArray(child)
                            ? String((child as { type?: unknown }).type ?? '')
                            : '';
                    if (!childType.startsWith('field.') && childType !== 'button') {
                        fail('form children must be fields or buttons');
                    }
                }
                break;
            }
            case 'button':
                boundedId(node.id, 'button.id');
                boundedString(node.label, 'button.label', 512);
                boundedId(node.action, 'button.action');
                break;
            case 'field.text':
            case 'field.textarea':
            case 'field.select':
            case 'field.toggle': {
                boundedId(node.id, 'field.id');
                boundedString(node.label, 'field.label', 512);
                // The host reads a string value for text/textarea/select and
                // coerces anything else for toggle; anything stricter here
                // would refuse a tree production accepts.
                if (type !== 'field.toggle' && node.value !== undefined && typeof node.value !== 'string') {
                    fail('field.value must be a string');
                }
                if (node.description !== undefined) boundedString(node.description, 'field.description');
                if (type === 'field.text' && node.placeholder !== undefined) {
                    boundedString(node.placeholder, 'field.placeholder');
                }
                if (type === 'field.text' && node.search !== undefined && typeof node.search !== 'boolean') {
                    fail('field.search must be boolean');
                }
                if (type !== 'field.toggle') validateFieldChange(node.onChange, `${type}.onChange`);
                if (type === 'field.select') {
                    const options = boundedItems(node.options, 'field.select options', TEST_UI_MAX_OPTIONS);
                    if (options.length === 0) fail('field.select requires options');
                    for (const option of options) {
                        if (!option || typeof option !== 'object' || Array.isArray(option)) {
                            fail('field.select options must be objects');
                        }
                        const record = option as { value?: unknown; label?: unknown };
                        boundedString(record.value, 'option.value', 512);
                        boundedString(record.label, 'option.label', 512);
                    }
                }
                break;
            }
            case 'stack':
                if (node.direction !== 'row' && node.direction !== 'column') {
                    fail('stack.direction must be row|column');
                }
                break;
            case 'box':
                break;
            default:
                if (!type) fail('UI node requires a type');
                fail(`Unsupported UI node type: ${type}`);
        }
        if (TEST_UI_FIELD_TYPES.has(type) && typeof node.value === 'string' && testUtf8Bytes(node.value) > TEST_UI_MAX_TEXT_BYTES) {
            fail(`field.value exceeds ${TEST_UI_MAX_TEXT_BYTES} bytes`);
        }
        const children = Array.isArray(node.children) ? node.children : [];
        if (children.length > TEST_UI_MAX_NODES) fail(`children exceeds ${TEST_UI_MAX_NODES} nodes`);
        for (const [key, value] of Object.entries(node)) {
            if (key === 'children' || key === 'type') continue;
            visitData(value);
        }
        for (const child of children) visit(child, depth + 1);
    };

    for (const node of [...view.nodes, ...(view.navigation ?? [])]) visit(node, 1);
}

/**
 * A portable-profile host stand-in for package tests.
 *
 * It implements the same `PortableClient` contract the sandbox shim provides, so
 * a package's `client.mjs` runs through the real `createPortablePlugin()` path
 * with canned capability answers and captured renders — no browser, no worker.
 */
export function createPortableTestHost(options: PortableTestHostOptions = {}): PortableTestHost {
    const grants = (options.approvedGrants ?? []).filter(grant => portableGrants.has(grant));
    const calls: PortableTestCall[] = [];
    const renders: PortableUiView[] = [];
    const contributions: { slot: string; id: string; view: PortableUiView }[] = [];
    const events: { name: string; payload: Readonly<Record<string, unknown>> }[] = [];
    const requestHandlers = new Map<
        string,
        (params: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>
    >();
    const settings = cloneEntries(options.initialSettings);
    const storage = cloneEntries(options.initialStorage);
    const storageRevisions = new Map<string, number>(
        [...storage.keys()].map((key) => [key, 1])
    );
    const storageUpdatedAt = new Map<string, number>();
    // Match production live-value quotas and the retained name/history cap.
    const TEST_STORAGE_MAX_KEYS = 1000;
    const TEST_STORAGE_MAX_BYTES = 1024 * 1024;
    const TEST_STORAGE_MAX_RETAINED_KEYS = 10_000;
    const testValueBytes = (value: PluginJsonValue | null): number =>
        new TextEncoder().encode(JSON.stringify(value)).byteLength;
    let testQuotaBytes = 0;
    let testQuotaKeys = 0;
    for (const value of storage.values()) {
        testQuotaBytes += testValueBytes(value);
        testQuotaKeys += 1;
    }
    const eventListeners = new Set<(event: { name: string; payload: Readonly<Record<string, unknown>> }) => void>();
    const unavailable = new Set<PluginTestCapability>(options.unavailableCapabilities ?? []);
    const responses = options.responses ?? {};
    const pluginId = options.pluginId ?? 'or3.test-plugin';
    const generation = options.generation ?? 1;

    const client: PortableClient = {
        emit(name, payload = {}) {
            const event = { name, payload };
            events.push(cloneTestValue(event));
        },
        render(view) {
            // A test host that accepts any tree hides exactly the contract
            // errors (bad identifiers, oversized strings) the production host
            // refuses.
            assertValidPortableTestView(view, 'render');
            renders.push(view);
        },
        contribute(slot, id, view) {
            if (!grants.includes('ui.dashboard.register') || (slot as string) !== 'dashboard') {
                throw new Error('Dashboard contributions require ui.dashboard.register');
            }
            assertValidPortableTestView(view, 'contribute');
            contributions.push({ slot, id, view });
        },
        withdraw(id) {
            if (id === undefined) {
                contributions.length = 0;
                return;
            }
            const kept = contributions.filter((entry) => entry.id !== id);
            contributions.length = 0;
            contributions.push(...kept);
        },
        async call<T = unknown>(
            method: string,
            params: Readonly<Record<string, unknown>> = {},
            callOptions: { readonly deadlineMs?: number } = {}
        ): Promise<PortableHostResult<T>> {
            calls.push({
                method,
                params,
                ...(callOptions.deadlineMs === undefined ? {} : { deadlineMs: callOptions.deadlineMs }),
            });
            // The host-owned stores behave like the real ones, so a package's
            // settings/storage code is exercised without canned responses.
            const capability: PluginTestCapability | null = method.startsWith('settings.')
                ? 'settings'
                : method.startsWith('storage.')
                  ? 'storage'
                  : null;
            if (capability && unavailable.has(capability)) {
                return {
                    ok: false,
                    code: 'unknown-method',
                    message: `No host method ${method}`,
                };
            }
            // Grant enforcement mirrors production dispatch (see
            // `SDK_LOGIC_RPC_METHODS` in the host broker): an unapproved
            // settings/storage call is refused before any handler runs.
            const requiredGrant = getStoreMethodGrant(method)
                ?? (method === 'ai.images.generate' ? 'ai.images.generate'
                    : ['ai.models', 'ai.complete', 'connections.dispatch'].includes(method) ? 'network.http' : undefined);
            if (requiredGrant && !grants.includes(requiredGrant)) {
                return {
                    ok: false,
                    code: 'grant-denied',
                    message: `Grant ${requiredGrant} was not approved`,
                };
            }
            const store = requiredGrant === undefined ? null : capability === 'settings' ? settings : capability === 'storage' ? storage : null;
            // Key shape mirrors the production validators: malformed keys are
            // refused, never coerced into an empty-key lookup. Listing methods
            // take a prefix instead of a key and skip this check.
            const takesKey =
                method.endsWith('.get') ||
                method === 'storage.getRecord' ||
                method.endsWith('.set') ||
                method.endsWith('.delete');
            const rawKey = params.key;
            const key = typeof rawKey === 'string' ? rawKey : '';
            if (store && takesKey && (!key || key.length > 200 || key.includes('\u0000'))) {
                return {
                    ok: false,
                    code: 'invalid-input',
                    message: capability === 'settings'
                        ? 'Setting keys must be 1–200 characters without NUL'
                        : 'Storage keys must be 1–200 characters without NUL',
                };
            }
            if (store) {
                if (method.endsWith('.get')) {
                    const stored = store.get(key) ?? null;
                    return {
                        ok: true,
                        result: { value: stored === null ? null : cloneTestValue(stored) } as T,
                    };
                }
                if (method === 'storage.getRecord') {
                    const stored = store.get(key) ?? null;
                    const value = stored === null ? null : cloneTestValue(stored);
                    const serialized = JSON.stringify(value);
                    return {
                        ok: true,
                        result: {
                            value,
                            revision: storageRevisions.get(key) ?? 0,
                            sizeBytes: store.has(key) ? new TextEncoder().encode(serialized).byteLength : 0,
                            updatedAt: storageUpdatedAt.get(key) ?? 0,
                        } as T,
                    };
                }
                if (method.endsWith('.set')) {
                    let serialized: string;
                    try {
                        const encoded = JSON.stringify(params.value ?? null);
                        if (typeof encoded !== 'string') throw new Error('not serializable');
                        serialized = encoded;
                    } catch {
                        return {
                            ok: false,
                            code: 'invalid-input',
                            message: 'Storage values must be JSON-serializable',
                        };
                    }
                    if (method.startsWith('storage.') && new TextEncoder().encode(serialized).byteLength > 32 * 1024) {
                        return {
                            ok: false,
                            code: 'invalid-input',
                            message: 'Storage values must be at most 32768 bytes',
                        };
                    }
                    const currentRevision = storageRevisions.get(key) ?? 0;
                    // A malformed condition is refused, never degraded to an
                    // unconditional write — same rule as production dispatch.
                    if (method.startsWith('storage.') && params.ifRevision !== undefined) {
                        const condition = params.ifRevision as unknown;
                        if (
                            condition !== null &&
                            (!Number.isSafeInteger(condition) || (condition as number) < 0)
                        ) {
                            return {
                                ok: false,
                                code: 'invalid-input',
                                message: 'storage.set ifRevision must be null or a non-negative safe integer',
                            };
                        }
                        if (condition === null ? store.has(key) : condition !== currentRevision) {
                            return {
                                ok: false,
                                code: 'conflict',
                                message: 'Storage revision is stale',
                                details: { currentRevision },
                            };
                        }
                    }
                    const incoming = JSON.parse(serialized) as PluginJsonValue;
                    if (method.startsWith('storage.')) {
                        const previous = store.get(key) ?? null;
                        const nextBytes = testQuotaBytes - (store.has(key) ? testValueBytes(previous) : 0) + testValueBytes(incoming);
                        const nextKeys = testQuotaKeys + (store.has(key) ? 0 : 1);
                        if (nextBytes > TEST_STORAGE_MAX_BYTES || nextKeys > TEST_STORAGE_MAX_KEYS ||
                            (!storageRevisions.has(key) && storageRevisions.size >= TEST_STORAGE_MAX_RETAINED_KEYS)) {
                            return {
                                ok: false,
                                code: 'quota-exceeded',
                                message: 'Storage quota exceeded',
                            };
                        }
                        testQuotaBytes = nextBytes;
                        testQuotaKeys = nextKeys;
                    }
                    store.set(key, incoming);
                    if (method.startsWith('storage.')) {
                        storageRevisions.set(key, currentRevision + 1);
                        storageUpdatedAt.set(key, Date.now());
                    }
                    return { ok: true, result: {} as T };
                }
                if (method.endsWith('.delete')) {
                    // Deleting a missing key is a no-op (no revision forged),
                    // matching the production tombstone behavior.
                    if (!store.has(key)) return { ok: true, result: {} as T };
                    if (method.startsWith('storage.')) {
                        testQuotaBytes = Math.max(0, testQuotaBytes - testValueBytes(store.get(key) ?? null));
                        testQuotaKeys = Math.max(0, testQuotaKeys - 1);
                    }
                    store.delete(key);
                    if (method.startsWith('storage.')) {
                        storageRevisions.set(key, (storageRevisions.get(key) ?? 0) + 1);
                        storageUpdatedAt.set(key, Date.now());
                    }
                    return { ok: true, result: {} as T };
                }
                if (method === 'storage.listPage') {
                    const prefix = typeof params.prefix === 'string' ? params.prefix : '';
                    if (prefix.length > 200 || prefix.includes('\u0000')) {
                        return {
                            ok: false,
                            code: 'invalid-input',
                            message: 'storage.listPage prefix is too long or invalid',
                        };
                    }
                    if (
                        params.cursor !== undefined &&
                        (typeof params.cursor !== 'string' || !(params.cursor as string).startsWith('cursor:'))
                    ) {
                        return {
                            ok: false,
                            code: 'invalid-input',
                            message: 'storage.listPage cursor is invalid',
                        };
                    }
                    const cursor =
                        typeof params.cursor === 'string' && (params.cursor as string).startsWith('cursor:')
                            ? (params.cursor as string).slice(7)
                            : '';
                    if (cursor.length > 200 || cursor.includes('\u0000')) {
                        return {
                            ok: false,
                            code: 'invalid-input',
                            message: 'storage.listPage cursor is invalid',
                        };
                    }
                    if (cursor && !cursor.startsWith(prefix)) {
                        return { ok: false, code: 'invalid-input', message: 'storage.listPage cursor does not match prefix' };
                    }
                    const requestedLimit =
                        typeof params.limit === 'number' && Number.isFinite(params.limit)
                            ? Math.floor(params.limit as number)
                            : 100;
                    const limit = Math.max(1, Math.min(200, requestedLimit));
                    const all = [...store.entries()]
                        .filter(([entryKey]) => entryKey.startsWith(prefix) && comparePluginStorageKeys(entryKey, cursor) > 0)
                        .sort(([left], [right]) => comparePluginStorageKeys(left, right))
                        .map(([entryKey, value]) => ({
                            key: entryKey,
                            sizeBytes: new TextEncoder().encode(JSON.stringify(value ?? null)).byteLength,
                            updatedAt: 0,
                            revision: storageRevisions.get(entryKey) ?? 0,
                        }));
                    const entries = all.slice(0, limit);
                    return {
                        ok: true,
                        result: {
                            entries,
                            ...(all.length > entries.length && entries.length > 0
                                ? { nextCursor: `cursor:${entries[entries.length - 1]!.key}` }
                                : {}),
                        } as T,
                    };
                }
                if (method.endsWith('.list')) {
                    const prefix = typeof params.prefix === 'string' ? params.prefix : '';
                    if (prefix.length > 200) {
                        return {
                            ok: false,
                            code: 'invalid-input',
                            message: 'storage.list prefix is too long',
                        };
                    }
                    const entries = [...store.entries()]
                        .filter(([entryKey]) => entryKey.startsWith(prefix))
                        .sort(([left], [right]) => comparePluginStorageKeys(left, right))
                        .slice(0, 200)
                        .map(([entryKey, value]) => ({
                            key: entryKey,
                            sizeBytes: new TextEncoder().encode(JSON.stringify(value ?? null)).byteLength,
                            updatedAt: 0,
                            ...(method.startsWith('storage.') ? { revision: storageRevisions.get(entryKey) ?? 0 } : {}),
                        }));
                    return {
                        ok: true,
                        result: (method.startsWith('settings.')
                            ? { values: cloneTestValue(Object.fromEntries(store.entries())) }
                            : { entries }) as T,
                    };
                }
            }
            if (method === 'media.listCaptures') {
                if (!grants.includes('media.captures.metadata.read')) {
                    return { ok: false, code: 'grant-denied', message: 'Capture metadata access was not approved.' };
                }
                try {
                    const { id, limit = 20 } = parsePortableCaptureQuery(params);
                    const rows = [...(options.captures ?? [])].filter(row => id === undefined || row.id === id)
                        .sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
                    return { ok: true, result: structuredClone(rows) as T };
                } catch (error) {
                    return { ok: false, code: 'invalid-input', message: (error as Error).message };
                }
            }
            const configured = responses[method];
            if (configured === undefined) {
                // Unregistered methods answer `unknown-method`, matching broker
                // dispatch (mapped to `unsupported` by the SDK error codec).
                return { ok: false, code: 'unknown-method', message: `No host method ${method}` };
            }
            const value: unknown =
                typeof configured === 'function'
                    ? await (configured as (params: Readonly<Record<string, unknown>>) => unknown)(params)
                    : configured;
            // A canned refusal is returned verbatim, so failure paths are tested
            // through the same shape the real transport uses.
            if (value && typeof value === 'object' && (value as { ok?: unknown }).ok === false) {
                return value as PortableHostResult<T>;
            }
            return { ok: true, result: value as T };
        },
        onEvent(listener) {
            eventListeners.add(listener);
            return () => eventListeners.delete(listener);
        },
        onRequest(method, handler) {
            requestHandlers.set(method, handler);
            return () => {
                requestHandlers.delete(method);
            };
        },
    };

    let inFlight = 0;
    const dispatch = client.call;
    client.call = async <T>(method: string, params?: Readonly<Record<string, unknown>>, callOptions?: import('./portable').PortableCallOptions) => {
        if (inFlight >= PORTABLE_CONCURRENCY) {
            return { ok: false as const, code: 'backpressure', message: 'Too many concurrent calls' };
        }
        inFlight++;
        try {
            return await dispatch<T>(method, params, callOptions);
        } finally {
            inFlight--;
        }
    };
    return {
        client,
        bootstrap: {
            pluginId,
            version: options.version ?? '1.0.0',
            trust: 'isolated-client',
            workspaceId: 'test-workspace',
            abiVersion: 1,
            features: options.supportedFeatures ?? ['or3-portable-client-v1'],
            grants,
            session: { sessionId: 'test-session', sourceId: 'test-source', generation },
        },
        calls,
        renders,
        contributions,
        events,
        emitHostEvent(name, payload = {}) {
            if (name !== 'settings.changed') throw new Error('Unsupported portable host event');
            for (const listener of eventListeners) listener(cloneTestValue({ name, payload }));
        },
        settings,
        storage,
        hasRequestHandler: (method) => requestHandlers.has(method),
        async invokeRequest(method, params = {}) {
            const handler = requestHandlers.get(method);
            if (!handler) throw new Error(`No request handler registered for ${method}`);
            try {
                const result = await handler(params);
                return { ok: true, result };
            } catch (error) {
                return {
                    ok: false,
                    code: 'internal',
                    message: error instanceof Error ? error.message : String(error),
                };
            }
        },
    };
}

export { createToolCardHarness } from './cards-testing';
