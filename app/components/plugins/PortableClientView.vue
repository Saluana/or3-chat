<script setup lang="ts">
import { pluginApi } from '~/utils/remote-plugin-api';

import AppModal from '~/components/ui/AppModal.vue';
/**
 * Host surface for one contained portable plugin.
 *
 * It renders exactly what the plugin rendered (a validated declarative tree),
 * plus the plugin's status and the host-owned actions. UI events from the tree
 * are forwarded to the plugin as a request; the plugin may render again. A
 * reserved `host.*` action is handled here instead: the click authorizes a
 * write, the target is the document this surface was opened on, and replacing
 * content needs an explicit confirmation of the exact payload the host planned.
 * Nothing here executes plugin code.
 *
 * The activation has a hard containment lifetime, so it is started when this
 * surface opens, and a stopped activation can be restarted without discarding
 * the field values already typed here.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import PortablePaneFrame from './PortablePaneFrame.vue';
import PortableUiTree from './PortableUiTree.vue';
import { closeSidebarIfMobile } from '~/utils/sidebarLayoutApi';
import { isPaneShortcut } from '~/composables/plugins/portable-navigation';
import { openPortablePane, portablePaneId } from '~/composables/plugins/portable-pane';
import { $fetch, navigateTo, useRoute, useToast } from '#imports';
import {
    bindPortableFileRequests,
    ensurePortableClientActivation,
    getPortableClientSource,
    getPortableClientDraft,
    getPortableClientPause,
    finishPausedPortableClient,
    invokePortableUiEvent,
    schedulePortableClientRecovery,
    usePortableActivations,
    readFieldReplacement,
} from '~/composables/plugins/portable-client-runtime';
import {
    usePortableHostActions,
    type PreparedHostAction,
} from '~/composables/plugins/usePortableHostActions';
import { getDocumentInDb } from '~/db/documents';
import { getActiveWorkspaceId, getWorkspaceDb } from '~/db/client';
import {
    HOST_ACTIONS,
    HOST_ACTION_LABELS,
    MAX_FIRST_ACTION_CONTENT_BYTES,
    isHostAction,
    isKnownHostAction,
    tipTapToText,
} from '~/utils/plugins/portable-host-actions';
import type { PortableUiNode } from '~~/shared/plugins/isolation/ui-primitives';
import type { PortableUiEvent } from '~~/shared/plugins/isolation/ui-primitives';
import type { PluginRuntimeManifestEntry } from '~~/shared/plugins/runtime-manifest';
import { requestWorkspacePluginReconcile } from '~/composables/plugins/workspace-plugin-coordinator';

import { PORTABLE_FILE_COUNT, PORTABLE_FILE_GRANTS } from '@or3/plugin-sdk';
import { PORTABLE_FILE_METHODS, type PortableFileOperation } from '@or3/plugin-sdk';
import { withPortableFileTransfer, readPortableFileExport } from '~/composables/plugins/portable-file-transfer';
import { listPortableWorkspaceFiles, readPortableWorkspaceFiles } from '~/composables/plugins/portable-workspace-files';
import { captureWorkspaceOperation, workspaceFilesAvailable } from '~/utils/chat/workspace-access';
import { downloadBlob } from '~/utils/download-blob';
import { useOfflineWorkspace } from '~/composables/auth/offline-workspace';

const props = defineProps<{ readonly pluginId: string; readonly surface?: 'sidebar' | 'pane' }>();

/**
 * Recovery of a stopped activation is centralized in the runtime: a rolling
 * attempt budget shared by every surface, an allowlist of transient stop codes,
 * and one restart timer per plugin/workspace. Refusals that only the user can
 * clear (disabled, uninstalled, access, containment) are left to the explicit
 * restart action instead of looking like ordinary transient failures.
 */

const toast = useToast();
const route = useRoute();
const activations = usePortableActivations();
const hostActions = usePortableHostActions();
const activation = computed(() => activations.get(props.pluginId) ?? null);
// The microphone belongs to the visible pane. A routine worker restart can
// keep the same pane, while source replacement and workspace switches revoke it.
const recorderAuthority = computed(() => {
    const pluginId = props.pluginId;
    const source = getPortableClientSource(pluginId);
    if (props.surface !== 'pane' || !source?.descriptor.effectiveGrants?.includes('media.microphone.record')) return;
    return () => {
        const current = getPortableClientSource(pluginId);
        if (firstActionCancelled || props.pluginId !== pluginId || !current
            || current.workspaceId !== (getActiveWorkspaceId() ?? 'local') || current.workspaceId !== source.workspaceId
            || current.descriptor.descriptorKey !== source.descriptor.descriptorKey
            || !current.descriptor.effectiveGrants.includes('media.microphone.record')) {
            throw new Error('Microphone access changed. Reopen the recorder in its workspace.');
        }
    };
});
const busy = ref(false);
const liveUpdating = ref(false);

/** Draft ownership follows the runtime source rather than the mounted view. */
const emptyDraft = { values: {}, dirty: new Set<string>() };
const fieldDraft = computed(() => {
    const workspaceId = getPortableClientSource(props.pluginId)?.workspaceId ?? activation.value?.workspaceId;
    return workspaceId
        ? getPortableClientDraft(props.pluginId, workspaceId, props.surface ?? 'default')
        : emptyDraft;
});
const fieldStore = computed<Record<string, string | boolean>>(() => fieldDraft.value.values);
const treeRef = ref<{ replaceValues: (values: Record<string, string | boolean>) => void } | null>(
    null
);

/** The document this surface was opened on; the only replace target. */
const selectedDocumentId = computed(() => {
    const value = route.query.documentId;
    return typeof value === 'string' && value.length > 0 ? value : null;
});

/**
 * The last rendered tree is kept while the activation is stopped so the host
 * field store (and the user's typing) survives a containment expiry or a
 * restart. New renders replace it.
 */
const activationPending = ref(!activation.value);
let activationRevision = 0;
const nodes = ref<readonly PortableUiNode[]>([]);
const surfaceNodes = computed(() => {
    const view = activation.value?.view;
    return props.surface === 'sidebar' && view?.navigation?.length
        ? view.navigation
        : view?.nodes ?? [];
});
watch(
    () => {
        const source = getPortableClientSource(props.pluginId);
        return source ? `${source.workspaceId}:${source.descriptor.descriptorKey}` : null;
    },
    async (next, previous) => {
        if (next === previous) return;
        const revision = ++activationRevision;
        activationPending.value = !!next;
        nodes.value = [];
        pendingConfirm.value = null;
        if (next) {
            try {
                await ensurePortableClientActivation(props.pluginId);
                if (revision === activationRevision) nodes.value = surfaceNodes.value;
            } catch (error) {
                if (revision !== activationRevision) return;
                toast.add({
                    title: 'The plugin could not start',
                    description: error instanceof Error ? error.message : 'The sandbox did not start',
                    color: 'error',
                });
            } finally {
                if (revision === activationRevision) activationPending.value = false;
            }
        }
    },
    { flush: 'post' }
);
watch(
    () => activation.value?.view ? surfaceNodes.value : null,
    (next) => {
        if (next) nodes.value = next;
    },
    { immediate: true }
);

/** A host action awaiting the user's confirmation (destructive writes only). */
const pendingConfirm = ref<PreparedHostAction | null>(null);
/**
 * The host dialog primitive owns focus containment, Escape dismissal and focus
 * restoration; closing it (including Escape) cancels the pending write. While
 * the confirmed write is running the dialog cannot be dismissed.
 */
const confirmOpen = computed({
    get: () => pendingConfirm.value !== null,
    set: (open: boolean) => {
        if (!open && !busy.value) pendingConfirm.value = null;
    },
});
/** Initial focus lands on the safe action, not on the destructive one. */
const cancelConfirmButton = ref<{ $el?: HTMLElement } | null>(null);

function focusCancelAction(event: Event): void {
    const element = cancelConfirmButton.value?.$el;
    if (!element) return;
    event.preventDefault();
    element.focus();
}
const restartBusy = ref(false);
const recovering = ref(false);
const pluginName = computed(() => getPortableClientSource(props.pluginId)?.descriptor.name ?? 'the app');
const stoppedMessage = computed(() => {
    if (activation.value?.blockCode === 'activation-time-limit') {
        return `Couldn't reconnect to ${pluginName.value}. Your typed values are still here.`;
    }
    return activation.value?.blockMessage ?? `${pluginName.value} stopped unexpectedly. Your typed values are still here.`;
});
const blockedMessage = computed(() => {
    switch (activation.value?.blockCode) {
        case 'activation-session-required':
            return 'We couldn’t verify your sign-in. If this keeps happening, sign out and sign back in.';
        case 'plan-required':
            return 'This plugin requires Cloud access on your account. Check your plan or ask your workspace owner for help.';
        case 'activation-unavailable':
        case 'activation-invalid-response':
            return 'We couldn’t connect. Check your connection and try again.';
        case 'activation-refused':
            return 'Check that this plugin is enabled in My plugins, or ask your workspace owner for access.';
        default:
            return 'This plugin isn’t available right now. Check My plugins for updates or ask your workspace owner for help.';
    }
});

/** The host execution lock: one write or plugin request at a time. */
const working = computed(
    () => busy.value || firstActionBusy.value || pendingConfirm.value !== null || activation.value?.status !== 'active'
);
/** The person's plan ended, or it could not be checked. Only one last download still works. */
const paused = computed(() => getPortableClientPause(props.pluginId));
// Access is restored before the replacement worker starts. Keep the retained
// tree visibly paused until that worker can actually accept its events.
const resuming = ref(false);
watch(
    () => [paused.value, activation.value, activation.value?.status, activation.value?.view] as const,
    ([reason, current, status, view], [previousReason, previous]) => {
        if (reason || !current || status === 'blocked' || (status === 'active' && view)) {
            resuming.value = false;
        } else if (previousReason) {
            // The old worker is stopped while the new handle is being minted.
            resuming.value = current === previous || status !== 'stopped';
        } else if (status === 'stopped') {
            resuming.value = false;
        }
    }
);
const locked = computed(() => working.value || paused.value !== null || resuming.value);
const lastDownload = computed(() => !working.value && !!activation.value?.view);
const canDownload = computed(() => lastDownload.value && fileAccess.value.download && hasDownload(nodes.value));
function hasDownload(items: readonly PortableUiNode[]): boolean {
    return items.some((node) => node.type === 'file-download' || ('children' in node && hasDownload(node.children as readonly PortableUiNode[])));
}

/** Shown during the last week, so the end of a plan or trial is never a surprise. */
const planEnds = computed(() => {
    const entry = getPortableClientSource(props.pluginId)?.runtimeEntry as PluginRuntimeManifestEntry | undefined;
    if (paused.value || props.surface === 'sidebar' || !entry?.planEndsAt || entry.planEndsAt - Date.now() > 7 * 86_400_000) return null;
    return new Date(entry.planEndsAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
});

/** First action offered by the package plan, with its host-resolved context. */
interface FirstActionState {
    readonly ready: boolean;
    readonly label: string;
    readonly contextKind: 'sample' | 'selected';
    readonly reason: string | null;
    readonly reasonCode?: string;
}
const firstAction = ref<FirstActionState | null>(null);
const firstActionBusy = ref(false);
/**
 * Unmount cancels an in-flight first-action handoff: the async reads above
 * check this after every await, so unmounting never delivers authorized
 * content to a later activation.
 */
let firstActionCancelled = false;

function describeOutcome(status: string): string {
    if (status === 'created-document') return 'Created a new document from the plugin result.';
    if (status === 'replaced-document') return 'Replaced the selected document with the plugin result.';
    return 'Opened a new chat with the chosen result.';
}

/**
 * Host-owned wording for reserved actions. A plugin label is presentation only;
 * the operation is rendered and reported under the host's canonical name.
 */
function canonicalize(nodesToRender: readonly PortableUiNode[]): readonly PortableUiNode[] {
    return nodesToRender.map((node) => {
        if (node.type === 'button' && isKnownHostAction(node.action)) {
            return { ...node, label: HOST_ACTION_LABELS[node.action] };
        }
        if (node.type === 'form' || node.type === 'stack' || node.type === 'box') {
            return {
                ...node,
                children: canonicalize(node.children as readonly PortableUiNode[]),
            } as PortableUiNode;
        }
        return node;
    });
}
const renderNodes = computed(() => canonicalize(nodes.value));
const showSidebarPrompt = computed(() => {
    const navigation = activation.value?.view?.navigation;
    return props.surface === 'pane' && activation.value?.status === 'active'
        && !!navigation?.length && !isPaneShortcut(navigation)
        && renderNodes.value.length === 2 && renderNodes.value[0]?.type === 'heading'
        && renderNodes.value[1]?.type === 'text';
});

async function showPluginSidebar() {
    const id = portablePaneId(props.pluginId);
    try {
        const { openSidebarPlugin } = await import('~/composables/sidebar/useActiveSidebarPage');
        if (await openSidebarPlugin(id)) return;
    } catch {
        // Keep the existing pane usable if the sidebar is unavailable.
    }
    toast.add({ title: 'Couldn’t open the sidebar', description: 'Try opening this plugin from Plugins.', color: 'error' });
}


async function executePrepared(prepared: PreparedHostAction): Promise<void> {
    const result = await hostActions.execute(prepared);
    if (!result.ok) {
        toast.add({ title: 'The result was not written', description: result.message, color: 'warning' });
        return;
    }
    toast.add({ title: describeOutcome(result.outcome.status), color: 'success' });
    // Show the result: the plugin surface is where the action started, not
    // where the written content lives. Navigation is best-effort; the write
    // already succeeded and is reported above.
    try {
        if (result.outcome.threadId) {
            await navigateTo(`/chat/${result.outcome.threadId}`);
        } else if (result.outcome.documentId) {
            await navigateTo(`/docs/${result.outcome.documentId}`);
        }
    } catch {
        /* intentionally empty */
    }
}

/**
 * Prepare the exact payload the user is about to approve. A destructive action
 * opens the confirmation with that frozen plan; everything else executes it
 * immediately.
 */
async function runHostAction(action: string): Promise<void> {
    if (locked.value) return;
    busy.value = true;
    try {
        const prepared = await hostActions.prepare({
            pluginId: props.pluginId,
            action,
            selectedDocumentId: selectedDocumentId.value,
        });
        if (!prepared.ok) {
            toast.add({
                title: 'The result was not written',
                description: prepared.message,
                color: 'warning',
            });
            return;
        }
        if (paused.value) return;
        if (prepared.prepared.requiresConfirmation) {
            pendingConfirm.value = prepared.prepared;
            return;
        }
        await executePrepared(prepared.prepared);
    } finally {
        busy.value = false;
    }
}

async function confirmPending(): Promise<void> {
    const prepared = pendingConfirm.value;
    if (!prepared || busy.value) return;
    pendingConfirm.value = null;
    busy.value = true;
    try {
        await executePrepared(prepared);
    } finally {
        busy.value = false;
    }
}

/**
 * Apply a plugin's field-replacement request (loading a preset, clearing the
 * selection, context replacement) through the renderer's host-approved
 * replacement path. Only rendered field ids and bounded values are accepted.
 */
function applyFieldReplacement(response: unknown): void {
    const next = readFieldReplacement(response);
    if (next) treeRef.value?.replaceValues(next);
}

/** Load the package plan once so the first action can be offered honestly. */
async function loadFirstAction(): Promise<void> {
    try {
        const query = selectedDocumentId.value
            ? `?slot=current&documentId=${encodeURIComponent(selectedDocumentId.value)}`
            : '?slot=current';
        const plan = await pluginApi($fetch)<{
            firstAction?: {
                label?: string;
                ready?: boolean;
                contextKind?: string;
                reason?: string;
                reasonCode?: string;
            };
        }, `/api/plugins/${string}/setup-plan${string}`>(`/api/plugins/${encodeURIComponent(props.pluginId)}/setup-plan${query}`);
        const handoff = plan.firstAction;
        if (!handoff || typeof handoff.label !== 'string') {
            firstAction.value = null;
            return;
        }
        const contextKind = handoff.contextKind === 'selected' ? 'selected' : 'sample';
        firstAction.value = {
            ready: handoff.ready === true,
            label: handoff.label,
            contextKind,
            reason: typeof handoff.reason === 'string' ? handoff.reason : null,
            reasonCode: handoff.reasonCode,
        };
    } catch {
        firstAction.value = null;
    }
}

/**
 * Own the selection handoff: the host asks the server to resolve the authorized,
 * activation-bound selection handle, checks the activation's read authority and
 * size bound, then hands the plugin only the text it is approved to see.
 */
async function runFirstAction(): Promise<void> {
    const action = firstAction.value;
    if (!action?.ready || locked.value) return;
    const current = activation.value;
    if (!current || current.status !== 'active') return;
    // Immutable identity that authorized this content read. Every
    // content-producing await re-checks it, and the final handoff re-checks it
    // again inside invokePortableUiEvent; a workspace change or package
    // replacement aborts the handoff instead of delivering old content to the
    // new runtime. The aborted action is never retried automatically.
    const expected = {
        workspaceId: current.workspaceId,
        packageDigest: current.packageDigest,
        generation: current.generation,
    } as const;
    const stillExpected = (): boolean => {
        if (firstActionCancelled) return false;
        const live = activation.value;
        return (
            !!live &&
            live.status === 'active' &&
            live.workspaceId === expected.workspaceId &&
            live.packageDigest === expected.packageDigest &&
            live.generation === expected.generation
        );
    };
    firstActionBusy.value = true;
    try {
        let title = action.label;
        let content: string | null = null;
        if (action.contextKind === 'sample') {
            const sample = await pluginApi($fetch)<{ content?: string; label?: string }, `/api/plugins/${string}/sample`>(
                `/api/plugins/${encodeURIComponent(props.pluginId)}/sample`
            );
            if (!stillExpected()) return;
            content = typeof sample.content === 'string' ? sample.content : null;
            if (typeof sample.label === 'string' && sample.label.length > 0) title = sample.label;
        } else {
            if (!current.approvedGrants.includes('documents.read')) {
                toast.add({
                    title: 'No starting content',
                    description: 'This plugin has not been approved to read the selected document.',
                    color: 'warning',
                });
                return;
            }
            const resolved = await pluginApi($fetch)<{
                status: string;
                reason?: string;
                handle?: { handleId: string; kind: string; generation: number; contextId: string };
            }, `/api/plugins/${string}/first-action`>(`/api/plugins/${encodeURIComponent(props.pluginId)}/first-action`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-or3-plugin-intent': 'plugin' },
                body: {
                    ...(selectedDocumentId.value ? { documentId: selectedDocumentId.value } : {}),
                    generation: current.generation,
                },
            });
            if (!stillExpected()) return;
            const handle = resolved.handle;
            if (resolved.status !== 'ready' || !handle) {
                toast.add({
                    title: 'The first action could not start',
                    description: resolved.reason ?? 'The host has no authorized selection for this plugin.',
                    color: 'warning',
                });
                return;
            }
            if (handle.kind !== 'document' || handle.generation !== expected.generation) {
                toast.add({
                    title: 'The first action could not start',
                    description: 'The selection handle is not valid for this activation.',
                    color: 'error',
                });
                return;
            }
            const db = getWorkspaceDb(expected.workspaceId);
            const document = await getDocumentInDb(db, handle.contextId);
            if (!stillExpected()) return;
            content = document && !document.deleted ? tipTapToText(document.content) : null;
            if (document && document.title) title = document.title;
        }
        if (!stillExpected()) return;
        if (!content) {
            toast.add({
                title: 'No starting content',
                description: 'Select a document or use the package sample to run this action.',
                color: 'warning',
            });
            return;
        }
        if (new TextEncoder().encode(content).byteLength > MAX_FIRST_ACTION_CONTENT_BYTES) {
            toast.add({
                title: 'The selection is too large',
                description: `The selected content exceeds ${MAX_FIRST_ACTION_CONTENT_BYTES} bytes; select a smaller part.`,
                color: 'warning',
            });
            return;
        }
        const response = await invokePortableUiEvent(
            props.pluginId,
            {
                action: 'host.first-action.run',
                context: { kind: action.contextKind, title, content },
            },
            expected
        );
        if (!stillExpected()) return;
        applyFieldReplacement(response);
    } catch (error) {
        toast.add({
            title: 'The first action could not start',
            description: error instanceof Error ? error.message : 'The plugin did not accept the action',
            color: 'error',
        });
    } finally {
        firstActionBusy.value = false;
    }
}

/** Explicitly restart the sandbox, including an active session with no view. */
async function restartActivation(): Promise<void> {
    if (restartBusy.value) return;
    restartBusy.value = true;
    try {
        const source = getPortableClientSource(props.pluginId);
        if (!source) throw new Error('This plugin is not available in the current workspace.');
        const { restartPortableClient } = await import('~/composables/plugins/portable-client-runtime');
        const restarted = await restartPortableClient(props.pluginId);
        if (restarted.status !== 'active') {
            throw new Error(restarted.blockMessage ?? 'The plugin could not start.');
        }
        nodes.value = surfaceNodes.value;
        await loadFirstAction();
    } catch {
        toast.add({
            title: `Couldn't open ${pluginName.value}`,
            description: activation.value?.status === 'blocked' ? blockedMessage.value : 'Please try again.',
            color: 'error',
        });
    } finally {
        restartBusy.value = false;
    }
}

/**
 * Offer a stopped activation to the runtime's centralized recovery: the
 * runtime owns the stop-code allowlist, the rolling attempt budget and the
 * restart timer, so simultaneous surfaces cannot race duplicate restarts and a
 * successful restart cannot reset the budget.
 */
watch(
    () => [activation.value?.status, activation.value?.blockCode] as const,
    ([status]) => {
        recovering.value = status === 'stopped' && schedulePortableClientRecovery(props.pluginId);
    },
    { immediate: true }
);

onBeforeUnmount(() => {
    activationRevision++;
    firstActionCancelled = true;
});

onMounted(async () => {
    // A stopped activation is left to the recovery watcher above: it restarts
    // with a backoff instead of racing a second start on mount.
    const revision = activationRevision;
    if (activation.value === null) {
        try {
            await ensurePortableClientActivation(props.pluginId);
        } catch (error) {
            if (import.meta.dev) {
                console.warn(`[portable-client-view] failed to start "${props.pluginId}"`, error);
            }
        }
    }
    if (revision === activationRevision) activationPending.value = false;
    if (!firstActionCancelled) await loadFirstAction();
});

const contributions = computed(() => activation.value?.contributions ?? []);

const statusLabel = computed(() => {
    const state = activation.value;
    if (!state) return 'Not running';
    if (state.status === 'active') return 'Running';
    if (state.status === 'starting') return 'Starting';
    if (state.status === 'blocked') return 'Blocked';
    return 'Stopped';
});

const canRestart = computed(
    () => (activation.value?.status === 'stopped' ||
        ['activation-session-required', 'activation-unavailable', 'activation-invalid-response'].includes(activation.value?.blockCode ?? '')) && getPortableClientSource(props.pluginId) !== null
);

/**
 * Host-owned navigation for the `open-document` primitive: the plugin names a
 * document, and the host verifies the live activation, its read authority and
 * the document's presence in that activation's workspace before navigating.
 * The document is opened by the host; the plugin never navigates itself.
 */
async function openHostDocument(documentId: string): Promise<void> {
    const state = activation.value;
    if (!state || state.status !== 'active') {
        toast.add({
            title: 'The document could not be opened',
            description: 'The plugin is not running.',
            color: 'warning',
        });
        return;
    }
    if (!state.approvedGrants.includes('documents.read')) {
        toast.add({
            title: 'The document could not be opened',
            description: 'This plugin has not been approved to read documents.',
            color: 'warning',
        });
        return;
    }
    if (locked.value) return;
    const expected = { workspaceId: state.workspaceId, generation: state.generation, packageDigest: state.packageDigest };
    busy.value = true;
    try {
        const document = await getDocumentInDb(
            getWorkspaceDb(state.workspaceId),
            documentId
        );
        const live = activation.value;
        if (
            firstActionCancelled ||
            !live ||
            live.status !== 'active' ||
            live.workspaceId !== expected.workspaceId ||
            live.generation !== expected.generation ||
            live.packageDigest !== expected.packageDigest ||
            !live.approvedGrants.includes('documents.read')
        ) {
            return;
        }
        if (!document || document.deleted) {
            toast.add({
                title: 'The document could not be opened',
                description: 'It is not in this workspace.',
                color: 'warning',
            });
            return;
        }
        await navigateTo(`/docs/${encodeURIComponent(documentId)}`);
    } catch (error) {
        toast.add({
            title: 'The document could not be opened',
            description:
                error instanceof Error ? error.message : 'The host could not open the document',
            color: 'error',
        });
    } finally {
        busy.value = false;
    }
}

const offlineWorkspace = useOfflineWorkspace();
const fileAccess = computed(() => {
    const grants = activation.value?.approvedGrants ?? [];
    return {
        local: grants.includes(PORTABLE_FILE_GRANTS.local),
        workspace: !offlineWorkspace.value && grants.includes(PORTABLE_FILE_GRANTS.workspace) && workspaceFilesAvailable(),
        download: grants.includes(PORTABLE_FILE_GRANTS.download),
    };
});

type FileUiEvent = Extract<PortableUiEvent, { kind: 'local-files' | 'workspace-files' | 'file-download' }>;
const picker = ref<PortableFileOperation | null>(null);
const pickerOpen = ref(false);
function releasePicker() {
    if (pickerOpen.value) return;
    picker.value = null;
    fileChoices.value = [];
    selectedFiles.value = [];
    fileQuery.value = '';
    fileError.value = '';
}
const fileChoices = ref<Awaited<ReturnType<typeof listPortableWorkspaceFiles>>>([]);
const selectedFiles = ref<string[]>([]);
const fileQuery = ref('');
const fileError = ref('');

async function runFileEvent(event: FileUiEvent, workspaceIds?: string[]): Promise<void> {
    const target = activation.value;
    if (!target || working.value || (paused.value && event.kind !== 'file-download')) return;
    busy.value = true;
    fileError.value = '';
    try {
        const grant = event.kind === 'local-files' ? PORTABLE_FILE_GRANTS.local
            : event.kind === 'workspace-files' ? PORTABLE_FILE_GRANTS.workspace : PORTABLE_FILE_GRANTS.download;
        const { request, assertCurrent: assertActivation } = bindPortableFileRequests(props.pluginId, target, grant);
        const assertCurrent = () => {
            if (firstActionCancelled || props.pluginId !== target.pluginId) throw new Error('The plugin pane closed.');
            assertActivation();
        };
        if (event.kind === 'file-download') {
            const file = await readPortableFileExport(request, event.id, assertCurrent);
            assertCurrent();
            downloadBlob(file, file.name);
            finishPausedPortableClient(props.pluginId);
            return;
        }
        const operation = event.operation;
        async function send(files: readonly File[], source: 'local' | 'workspace', check = assertCurrent) {
            await withPortableFileTransfer(request, source, files, operation, async id => {
                check();
                if (await request(PORTABLE_FILE_METHODS.select, { id, source }) !== true) {
                    throw new Error('The tool could not use these files.');
                }
            }, check, id => request(PORTABLE_FILE_METHODS.discard, { id }));
        }
        if (event.kind === 'local-files') {
            await send(event.files, 'local');
            return;
        }
        const scope = captureWorkspaceOperation({
            workspaceId: target.workspaceId, subject: null, threadId: 'portable-files',
            messageId: null, callId: target.pluginId, requestId: target.pluginId,
            abortSignal: new AbortController().signal,
        });
        const check = () => { assertCurrent(); scope.assertCurrent(); };
        if (workspaceIds) {
            const files = await readPortableWorkspaceFiles(scope, workspaceIds, operation);
            await send(files, 'workspace', check);
            check();
            pickerOpen.value = false;
            return;
        }
        const choices = await listPortableWorkspaceFiles(scope, operation, fileQuery.value);
        check();
        fileChoices.value = choices;
        selectedFiles.value = [];
        picker.value = operation;
        pickerOpen.value = true;
    } catch (error) {
        if (!firstActionCancelled && !paused.value && props.pluginId === target.pluginId &&
            activation.value?.epoch === target.epoch && activation.value?.workspaceId === target.workspaceId) {
            fileError.value = error instanceof Error ? error.message : 'The file request failed.';
        }
    } finally {
        busy.value = false;
    }
}

function toggleWorkspaceFile(id: string, checked: boolean) {
    if (!pickerOpen.value || busy.value) return;
    if (!checked) selectedFiles.value = selectedFiles.value.filter(selected => selected !== id);
    else if (!picker.value?.multiple) selectedFiles.value = [id];
    else if (selectedFiles.value.length < PORTABLE_FILE_COUNT) selectedFiles.value.push(id);
}

// A question asked before the pause must not be answerable during or after it.
watch(paused, (reason) => {
    if (!reason) return;
    pendingConfirm.value = null;
    pickerOpen.value = false;
    releasePicker();
}, { flush: 'sync' });

watch([() => props.pluginId, () => activation.value?.workspaceId, () => activation.value?.epoch], () => {
    pickerOpen.value = false;
    releasePicker();
}, { flush: 'sync' });

async function forwardUiEvent(payload: PortableUiEvent, liveField?: true): Promise<void> {
    // The retained tree is display-only until the new activation renders its
    // own view. Never send an old control into a replacement session.
    if (!activation.value?.view) return;
    if (payload.kind === 'local-files' || payload.kind === 'file-download' || payload.kind === 'workspace-files') {
        if (payload.kind === 'workspace-files' && !pickerOpen.value) fileQuery.value = '';
        await runFileEvent(payload);
        return;
    }
    if (payload.kind === 'open-document') {
        await openHostDocument(payload.documentId);
        return;
    }
    if (payload.kind === 'open-pane') {
        // No host registry maps a portable pane id to a navigable surface, so
        // this primitive is refused rather than silently doing nothing. The
        // renderer disables the control; this is the defensive path.
        toast.add({
            title: 'Opening plugin panes is not supported',
            description: 'This host cannot open the pane the plugin asked for.',
            color: 'warning',
        });
        return;
    }
    if (payload.kind !== 'action') return;
    if (locked.value) return;
    // Host-reserved actions never reach the plugin as UI events: the host either
    // performs the approved write itself or reports that it cannot.
    if (isHostAction(payload.action)) {
        if (!isKnownHostAction(payload.action)) {
            toast.add({
                title: 'Unsupported host action',
                description: 'The plugin asked for an action this host does not provide.',
                color: 'error',
            });
            return;
        }
        await runHostAction(payload.action);
        return;
    }
    const current = activation.value;
    if (!current) return;
    const pluginId = props.pluginId;
    const expected = {
        workspaceId: current.workspaceId,
        packageDigest: current.packageDigest,
        generation: current.generation,
    };
    const fieldsAtDispatch = liveField ? { ...fieldStore.value } : null;
    liveUpdating.value = liveField === true;
    busy.value = true;
    try {
        const response = await invokePortableUiEvent(pluginId, {
            action: payload.action,
            ...(payload.formId === undefined ? {} : { formId: payload.formId }),
            values: payload.values,
        }, expected);
        const live = activation.value;
        if (
            firstActionCancelled || props.pluginId !== pluginId || !live ||
            live.status !== 'active' || live.workspaceId !== expected.workspaceId ||
            live.packageDigest !== expected.packageDigest || live.generation !== expected.generation
        ) return;
        const outcome = response as { ok?: boolean; message?: string; result?: { ok?: boolean; message?: string } };
        if (outcome.ok === false || outcome.result?.ok === false) {
            throw new Error(outcome.message ?? outcome.result?.message ?? 'The plugin could not complete this action.');
        }
        if (fieldsAtDispatch) {
            const replacement = readFieldReplacement(response);
            if (replacement) {
                // A slow reply must not overwrite edits made after dispatch.
                treeRef.value?.replaceValues(Object.fromEntries(Object.entries(replacement)
                    .filter(([id]) => fieldStore.value[id] === fieldsAtDispatch[id])));
            }
        } else applyFieldReplacement(response);
        if (props.surface === 'sidebar' && payload.action.startsWith('navigation.open:')) {
            if (await openPortablePane(props.pluginId)) closeSidebarIfMobile();
        }
    } catch (error) {
        toast.add({
            title: 'Plugin action failed',
            description:
                error instanceof Error ? error.message : 'The plugin did not accept the action',
            color: 'error',
        });
    } finally {
        liveUpdating.value = false;
        busy.value = false;
    }
}
</script>

<template>
    <div class="flex min-h-0 flex-col gap-4" :class="surface === 'pane' ? 'h-full overflow-hidden' : ''">
        <div
            v-if="!activation && activationPending"
            class="or3-loading-delay flex items-center gap-2 text-sm"
            role="status"
        >
            <UIcon name="i-lucide-loader-circle" class="animate-spin" />
            <span>Opening {{ pluginName }}…</span>
        </div>
        <div
            v-else-if="!activation"
            class="text-sm text-(--ui-text-muted)"
            data-testid="portable-plugin-idle"
        >
            This plugin is not running in the current workspace.
        </div>

        <section
            v-else-if="activation.status === 'blocked'"
            role="alert"
            data-testid="portable-plugin-blocked"
            class="mx-auto flex w-full max-w-sm flex-col items-center gap-3 px-5 py-10 text-center"
        >
            <span class="flex size-12 items-center justify-center rounded-full bg-(--md-surface-variant)" aria-hidden="true">
                <UIcon :name="activation.blockCode === 'activation-session-required' ? 'i-lucide-lock' : 'i-lucide-puzzle'" class="size-6" />
            </span>
            <h2 class="text-base font-semibold text-balance">Couldn’t open {{ pluginName }}</h2>
            <p class="text-sm leading-relaxed text-(--md-on-surface-variant)">{{ blockedMessage }}</p>
            <UButton v-if="canRestart" class="mt-1 min-h-[max(44px,calc(44px/var(--app-ui-zoom,1)))] px-5" :loading="restartBusy" @click="restartActivation">
                Try again
            </UButton>
        </section>

        <div v-else-if="(activation.status === 'starting' || recovering) && renderNodes.length === 0" class="or3-loading-delay flex items-center gap-2 text-sm">
            <UIcon name="i-lucide-loader-circle" class="animate-spin" />
            <span>Opening {{ pluginName }}…</span>
        </div>

        <template v-else>
            <div v-if="!surface" class="flex items-center gap-2 text-xs text-(--ui-text-muted)">
                <UBadge color="neutral" variant="subtle">{{ statusLabel }}</UBadge>
                <span>v{{ activation.version }}</span>
                <span v-if="activation.crashed" class="text-red-500">a safety check failed</span>
            </div>

            <p v-if="planEnds" class="shrink-0 text-xs text-(--ui-text-muted)" :class="surface === 'pane' && 'px-3 pt-3'" data-testid="portable-plugin-plan-ends">
                Included in your plan until {{ planEnds }}
            </p>

            <div
                v-if="paused || resuming"
                role="status"
                class="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-(--ui-border) p-3"
                :class="surface === 'pane' && 'mx-3 mt-3'"
                data-testid="portable-plugin-paused"
            >
                <span v-if="resuming">Reopening {{ pluginName }}…</span>
                <template v-else>
                    <div class="min-w-0 flex-1 basis-56">
                        <p class="text-sm font-medium">
                            {{ paused === 'plan-required' ? 'Your plan has ended' : 'We can’t check access right now' }}
                        </p>
                        <p class="text-sm text-(--ui-text-muted)">
                            Your text is still here.<template v-if="canDownload"> You can download once more.</template>
                        </p>
                    </div>
                    <!-- A new tab, so checkout never replaces the page holding the typed text. -->
                    <UButton v-if="paused === 'plan-required'" to="/billing" target="_blank" size="sm">Upgrade</UButton>
                    <UButton v-else size="sm" color="neutral" variant="soft" @click="requestWorkspacePluginReconcile()">Try again</UButton>
                </template>
            </div>

            <div
                v-else-if="activation.status === 'stopped' && !recovering"
                class="rounded-lg border border-(--ui-border) p-3"
                data-testid="portable-plugin-stopped"
            >
                <p class="text-sm">
                    {{ stoppedMessage }}
                </p>
                <UButton
                    v-if="canRestart"
                    class="mt-2"
                    size="sm"
                    :loading="restartBusy"
                    @click="restartActivation"
                >
                    Try again
                </UButton>
                <p v-else class="mt-1 text-xs text-(--ui-text-muted)">
                    This app is unavailable in the current workspace.
                </p>
            </div>

            <div
                v-if="!surface && firstAction && !(firstAction.reasonCode === 'selection-required' && renderNodes.length > 0)"
                class="flex flex-wrap items-center gap-2 rounded-lg border border-(--ui-border) p-3"
                data-testid="portable-plugin-first-action"
            >
                <UButton
                    v-if="firstAction.ready"
                    size="sm"
                    :loading="firstActionBusy"
                    :disabled="locked"
                    @click="runFirstAction"
                >
                    {{ firstAction.label }}
                </UButton>
                <p class="text-xs text-(--ui-text-muted)">
                    <template v-if="firstAction.ready">
                        Runs on
                        {{ firstAction.contextKind === 'sample' ? 'the package sample' : 'the selected document' }}.
                    </template>
                    <template v-else>
                        {{ firstAction.reason ?? 'Finish setup before running the first action.' }}
                    </template>
                </p>
            </div>

            <AppModal
                v-model:open="confirmOpen"
                :title="`${HOST_ACTION_LABELS[HOST_ACTIONS.replaceDocument]}?`"
                description="This overwrites the selected document's current content with the plugin result."
                :dismissible="!busy"
                :content="{ onOpenAutoFocus: focusCancelAction }"
            >
                <template #footer>
                    <div class="flex gap-2.5" data-testid="portable-host-confirm">
                        <UButton
                            ref="cancelConfirmButton"
                            size="modal"
                            variant="ghost"
                            :disabled="busy"
                            @click="pendingConfirm = null"
                        >
                            Cancel
                        </UButton>
                        <UButton size="modal" color="error" :loading="busy" @click="confirmPending">
                            Replace
                        </UButton>
                    </div>
                </template>
            </AppModal>

            <div
                v-if="renderNodes.length > 0"
                :class="showSidebarPrompt
                    ? 'flex min-h-0 flex-1 flex-col items-center gap-2 overflow-y-auto px-6 py-8 text-center'
                    : surface === 'pane' ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'flex flex-col gap-2'"
                :aria-busy="busy || activation.status !== 'active' || !activation.view"
                data-testid="portable-plugin-view"
            >
            <p v-if="fileError && !picker" role="alert" class="shrink-0 text-sm text-error">{{ fileError }}</p>
            <AppModal
                v-if="picker"
                :open="pickerOpen"
                @after:leave="releasePicker"
                title="Choose workspace files"
                @update:open="open => { if (!open && !busy) pickerOpen = false }"
            >
                <form :inert="!pickerOpen" class="flex gap-2" @submit.prevent="pickerOpen && runFileEvent({ kind: 'workspace-files', operation: picker })">
                    <UInput v-model="fileQuery" class="min-w-0 flex-1" aria-label="Search saved files" placeholder="Search saved files" />
                    <UButton type="submit" color="neutral" variant="soft" :disabled="busy">Search</UButton>
                </form>
                <ul v-if="fileChoices.length" :inert="!pickerOpen || busy" class="mt-4 max-h-[40vh] space-y-2 overflow-auto">
                    <li v-for="file in fileChoices" :key="file.id" class="break-all">
                        <UCheckbox
                            :label="file.name"
                            :model-value="selectedFiles.includes(file.id)"
                            :disabled="busy || (picker.multiple && selectedFiles.length >= PORTABLE_FILE_COUNT && !selectedFiles.includes(file.id))"
                            @update:model-value="checked => toggleWorkspaceFile(file.id, checked === true)"
                        />
                    </li>
                </ul>
                <p v-else class="mt-4 text-sm text-muted">No matching saved files.</p>
                <p v-if="fileError" role="alert" class="mt-2 text-sm text-error">{{ fileError }}</p>
                <template #footer>
                    <UButton :disabled="!selectedFiles.length || busy" :loading="busy" @click="pickerOpen && runFileEvent({ kind: 'workspace-files', operation: picker }, selectedFiles)">
                        Use selected files
                    </UButton>
                </template>
            </AppModal>
            <div v-if="showSidebarPrompt" class="mt-auto mb-2 grid size-14 shrink-0 place-items-center rounded-2xl bg-elevated">
                <UIcon name="i-lucide-panel-left" class="size-7 text-muted" aria-hidden="true" />
            </div>
            <PortablePaneFrame v-if="surface === 'pane' && activation.status === 'active' && renderNodes.length === 1 && renderNodes[0]?.type === 'pane'"
                :key="[pluginId,activation.workspaceId,activation.generation,activation.descriptorKey,renderNodes[0].id].join(':')"
                :plugin-id="pluginId" :target="activation" :node="renderNodes[0]" :title="getPortableClientSource(pluginId)?.descriptor.name ?? pluginId" />
            <PortableUiTree v-else
                ref="treeRef"
                :key="recorderAuthority && renderNodes.length === 1 && renderNodes[0]?.type === 'audio.recorder'
                    ? getPortableClientSource(pluginId)?.descriptor.descriptorKey : `${pluginId}:${activation.generation}`"
                :nodes="renderNodes"
                :activation-id="activation.activationId"
                :file-access="fileAccess"
                :store="fieldStore"
                :retained-dirty-keys="fieldDraft.dirty"
                :recorder-authority="recorderAuthority"
                :disabled="locked || !activation.view"
                :paused="paused ? (lastDownload ? 'ready' : 'done') : undefined"
                :on-live-field="(payload) => forwardUiEvent(payload, true)"
                :live-updating="liveUpdating && activation.status === 'active' && !!activation.view"
                @ui-event="forwardUiEvent"
            />
            <UButton v-if="showSidebarPrompt" class="mt-3 mb-auto min-h-11 shrink-0" color="neutral" @click="showPluginSidebar">
                Open sidebar
            </UButton>
            </div>
            <div v-else class="text-sm text-(--ui-text-muted)">
                <p>The plugin has not rendered anything yet.</p>
                <UButton v-if="activation.status === 'active'" class="mt-2" size="sm"
                    :loading="restartBusy" @click="restartActivation">
                    Restart plugin
                </UButton>
            </div>

            <section
                v-if="!surface && contributions.length > 0"
                class="flex flex-col gap-3"
                data-testid="portable-plugin-contributions"
            >
                <h3 class="text-sm font-medium">Dashboard cards</h3>
                <article
                    v-for="contribution in contributions"
                    :key="contribution.id"
                    class="rounded-lg border border-(--ui-border) p-3"
                    :data-testid="`portable-plugin-contribution-${contribution.id}`"
                >
                    <h4 v-if="contribution.title" class="text-sm font-medium">
                        {{ contribution.title }}
                    </h4>
                    <PortableUiTree
                        :nodes="contribution.nodes"
                        :activation-id="activation.activationId"
                        :store="fieldStore"
                        :disabled="locked"
                        @ui-event="forwardUiEvent"
                    />
                </article>
            </section>

            <details
                v-if="!surface && activation.logs.length > 0"
                class="rounded-md border border-(--ui-border) p-2 text-xs"
                data-testid="portable-plugin-logs"
            >
                <summary class="cursor-pointer">Plugin activity ({{ activation.logs.length }})</summary>
                <ul class="mt-2 flex flex-col gap-1">
                    <li v-for="(entry, index) in activation.logs" :key="index">
                        <span class="font-medium">{{ entry.level }}</span>
                        {{ entry.message }}
                    </li>
                </ul>
            </details>
        </template>
    </div>
</template>
