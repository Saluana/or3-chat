<script setup lang="ts">
import { isSha256 } from '~~/shared/plugins/acquisition/release-metadata';
import SiteUpdateReview from './SiteUpdateReview.vue';
import MarketplaceState from './MarketplaceState.vue';
import { pluginName } from './pluginPresentation';
import ToolCardAuthorityReview from '~/components/plugins/ToolCardAuthorityReview.vue';
import { describeDestinationScopes, describePluginGrant } from '~~/shared/plugins/grant-description';
/**
 * Dashboard > Marketplace > Updates.
 *
 * Updates are recorded candidates on the same package lifecycle the installer
 * uses: each one is health-checked (including the hidden browser canary for
 * contained client packages) and only then promoted by exact digest. A newer
 * expanded authority needs one deployment-wide approval before the check can pass.
 */
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter, useToast } from '#imports';
import MarketplaceFailure from './MarketplaceFailure.vue';
import { acquisitionDiagnosticReport, acquisitionFailureHelp } from '~~/shared/plugins/acquisition/failure-presentation';
import { ACTIVATION_NOT_CONFIRMED_COPY } from '~~/shared/plugins/lifecycle/lifecycle-view';
import {
    useMarketplaceInstall,
    useMarketplaceInstalled,
    useMarketplaceConsent,
    useMarketplaceUpdateCheck,
    type AcquisitionStatusView,
    type MarketplaceInstallTarget,
    type MarketplaceUpdateCheckPlugin,
    marketplaceTargetKey,
    marketplacePluginDeepLink,
    sameMarketplaceTarget,
} from '~/composables/marketplace/useMarketplace';
import { reportCandidateClientCanary } from '~/composables/plugins/portable-canary';
import {
    browserEngineQualified,
    detectBrowserEngine,
    QUALIFIED_BROWSER_ENGINES,
} from '~~/shared/plugins/isolation/portable-bootstrap';
import { setMarketplaceSetupPlugin } from '~/composables/marketplace/useMarketplaceSetup';

const toast = useToast();
const route = useRoute();
const router = useRouter();
const installed = useMarketplaceInstalled();
const install = useMarketplaceInstall();
const consent = useMarketplaceConsent();
const updateCheck = useMarketplaceUpdateCheck();
const resolved = ref(false);
let checkRevision = 0;
let loadRevision = 0;
onBeforeUnmount(() => { loadRevision++; checkRevision++; installed.invalidate?.(); });
watch(() => {
    const session = getCachedSessionContext();
    return JSON.stringify([session?.user?.id, session?.workspace?.id, session?.role,
        session?.deploymentAdmin, session?.authorizationRevision]);
}, () => {
    checkRevision++;
    updateCheck.result.value = null;
    updateCheck.error.value = null;
    updateCheck.loading.value = false;
    resolved.value = false;
    installed.invalidate();
    install.reset();
    void loadInstalled();
}, { flush: 'sync' });
const busyPluginId = ref<string | null>(null);
const canaryNote = ref<Record<string, string>>({});
/** Per-plugin outcome after a resume attempt, so a stuck update offers the next step. */
const updateNote = ref<Record<string, { readonly message: string; readonly retryable: boolean }>>(
    {}
);
const workspaceBlocks = ref<Record<string, { readonly total: number; readonly items: readonly { readonly workspaceId: string; readonly code: string }[] }>>({});
const browserEngine = ref<string>('unknown');
const approvedUpdates = ref<Record<string, string>>({});
/** Last confirmation target per plugin, so a timeout can retry observation only. */
const confirmationTargets = ref<Record<string, { pluginId: string; packageTreeSha256: string; workspaceId: string }>>({});
const confirmationBusy = ref<Record<string, boolean>>({});
/**
 * Per-plugin confirmation outcome, derived from the confirmation result —
 * never from a global flag. Recovery actions render whenever the installed
 * update is not confirmed running, whether the observation timed out or the
 * activation itself failed.
 */
const confirmationFailed = ref<Record<string, boolean>>({});
const confirmationTimedOut = ref<Record<string, boolean>>({});
const confirmationFailureCode = ref<Record<string, string | null>>({});

function openConfigure(pluginId: string): void {
    setMarketplaceSetupPlugin(pluginId);
    const operation = install.status.value?.pluginId === pluginId &&
        !['completed', 'canceled'].includes(install.status.value.status) ? install.status.value : null;
    const version = candidates.value.find((entry) => entry.pluginId === pluginId)?.display?.candidateVersion
        ?? operation?.version
        ?? updateCheck.result.value?.plugins.find((entry) => entry.pluginId === pluginId)?.latestVersion;
    void router.replace({ query: { ...route.query, dashboard: 'marketplace', page: 'configure',
        from: 'updates', setup: '1', plugin: pluginId, version: version ?? undefined,
        workspace: installed.workspaceId.value ?? undefined,
        acquisition: operation && operation.version === version ? operation.operationId : undefined } });
}
function repairWorkspaceLink(pluginId: string, version: string | null, workspaceId: string, code: string): string {
    const link = marketplacePluginDeepLink('', pluginId, version ?? undefined, undefined, workspaceId);
    return `${link}${code.startsWith('setup-') ? '&setup=1' : ''}`;
}

/** Record one confirmation outcome: status text follows the result, not the attempt. */
function settleConfirmation(
    pluginId: string,
    confirmation: { readonly confirmed: boolean; readonly reason?: string; readonly code?: string } | null
): boolean {
    if (confirmation?.confirmed === true) {
        canaryNote.value = { ...canaryNote.value, [pluginId]: 'running' };
        confirmationFailed.value = { ...confirmationFailed.value, [pluginId]: false };
        confirmationTimedOut.value = { ...confirmationTimedOut.value, [pluginId]: false };
        confirmationFailureCode.value = { ...confirmationFailureCode.value, [pluginId]: null };
        const { [pluginId]: _cleared, ...rest } = updateNote.value;
        updateNote.value = rest;
        const { [pluginId]: _target, ...targets } = confirmationTargets.value;
        confirmationTargets.value = targets;
        return true;
    }
    const timedOut = confirmation?.reason === 'timeout';
    canaryNote.value = {
        ...canaryNote.value,
        [pluginId]: timedOut ? 'activation not confirmed' : `activation failed (${confirmation?.code ?? confirmation?.reason ?? 'not observed'})`,
    };
    confirmationFailed.value = { ...confirmationFailed.value, [pluginId]: true };
    confirmationTimedOut.value = { ...confirmationTimedOut.value, [pluginId]: timedOut };
    confirmationFailureCode.value = {
        ...confirmationFailureCode.value,
        [pluginId]: timedOut ? null : (confirmation?.code ?? confirmation?.reason ?? null),
    };
    return false;
}

function updateTarget(entry: MarketplaceUpdateCheckPlugin): MarketplaceInstallTarget | null {
    if (!entry.latestVersion || !entry.release || entry.release.version !== entry.latestVersion) {
        return null;
    }
    return {
        pluginId: entry.pluginId,
        releaseId: entry.release.releaseId,
        version: entry.release.version,
        archiveSha256: entry.release.archiveSha256,
        packageTreeSha256: entry.release.packageTreeSha256,
        authoritySha256: entry.release.authoritySha256,
        requestedGrants: entry.release.requestedGrants,
        authority: entry.release.authority,
    };
}

function updateTargetKey(entry: MarketplaceUpdateCheckPlugin): string {
    const target = updateTarget(entry);
    return target ? marketplaceTargetKey(target) : '';
}

function accessChangeLabel(kind: string): string {
    if (kind === 'trust-changed') return 'Trust mode changed';
    if (kind === 'connection-changed') return 'Connection changed';
    return `New ${kind.replace(/-added$/, '').replaceAll('-', ' ')}`;
}

async function refreshUpdates(): Promise<void> {
    approvedUpdates.value = {};
    const request = ++checkRevision;
    updateCheck.loading.value = true;
    updateCheck.error.value = null;
    const next = useMarketplaceUpdateCheck();
    await next.check();
    if (request !== checkRevision) return;
    updateCheck.result.value = next.error.value ? null : next.result.value;
    updateCheck.error.value = next.error.value;
    updateCheck.loading.value = false;
}

async function loadInstalled() {
    const request = ++loadRevision;
    const loaded = await installed.load();
    if (request !== loadRevision || loaded === false) return;
    resolved.value = true;
    if (installed.canManageSitePlugins.value && installed.packages.value.length && !installed.error.value) {
        void refreshUpdates();
    }
}
onMounted(() => {
    browserEngine.value = detectBrowserEngine();
    void loadInstalled();
});

const candidates = computed(() =>
    installed.packages.value.filter((entry) => Boolean(entry.pointer?.candidate))
);
const postSelectionResults = computed(() => [...new Set([
    ...Object.keys(updateNote.value), ...Object.keys(confirmationTargets.value),
])].filter((pluginId) => {
    if (candidates.value.some((entry) => entry.pluginId === pluginId)) return false;
    const target = confirmationTargets.value[pluginId];
    if (!target) return true;
    const selected = installed.packages.value.find((entry) => entry.pluginId === pluginId);
    return target.workspaceId === installed.workspaceId.value &&
        (selected?.display?.selectedDigest ?? selected?.startup.selectedDigest) === target.packageTreeSha256;
}));
watch(() => installed.workspaceId.value, (next, previous) => {
    if (previous === null || next === previous) return;
    checkRevision++;
    updateCheck.result.value = null;
    updateCheck.loading.value = false;
    approvedUpdates.value = {};
    updateNote.value = {};
    workspaceBlocks.value = {};
    confirmationTargets.value = {};
    confirmationBusy.value = {};
    confirmationFailed.value = {};
    confirmationTimedOut.value = {};
    confirmationFailureCode.value = {};
});

/** Newer published releases that nobody has staged yet. */
const availableUpdates = computed(() =>
    (updateCheck.result.value?.plugins ?? []).filter(
        (entry) => entry.status === 'update-available' && entry.latestVersion !== null
    )
);

const siteReviews = computed(() => (updateCheck.result.value?.plugins ?? []).filter(
    entry => entry.status === 'site-review' && entry.reviewVersion
));

/** Releases the registry itself refuses (quarantine, revocation, no metadata). */
const problemChecks = computed(() =>
    (updateCheck.result.value?.plugins ?? []).filter(
        (entry) => entry.status === 'blocked' || entry.status === 'unknown'
    )
);

async function reviewUpdate(entry: MarketplaceUpdateCheckPlugin): Promise<void> {
    const target = updateTarget(entry);
    const reviewedWorkspaceId = installed.workspaceId.value;
    if (!target || !reviewedWorkspaceId) return;
    if (
        entry.release?.profile === 'or3-portable-client-v1' &&
        !browserEngineQualified(browserEngine.value, QUALIFIED_BROWSER_ENGINES)
    ) {
        updateNote.value = {
            ...updateNote.value,
            [entry.pluginId]: {
                message: `This update needs a qualified browser (${QUALIFIED_BROWSER_ENGINES.join(', ')}); the current browser is ${browserEngine.value}.`,
                retryable: false,
            },
        };
        toast.add({
            title: 'This browser cannot run the update',
            description: 'Open the update in a qualified browser before staging it.',
            color: 'warning',
        });
        return;
    }
    const grants = target.requestedGrants;
    const authorityReviewRequired = entry.release?.approvalRequired === true;
    if (authorityReviewRequired && !target.authority) {
        updateNote.value = {
            ...updateNote.value,
            [entry.pluginId]: {
                message: 'The full list of permissions is unavailable, so this update cannot be approved safely.',
                retryable: false,
            },
        };
        toast.add({
            title: 'Permission review unavailable',
            description: 'Ask the publisher to provide the full list of permissions for this update.',
            color: 'warning',
        });
        return;
    }
    if (authorityReviewRequired && approvedUpdates.value[entry.pluginId] !== marketplaceTargetKey(target)) {
        updateNote.value = {
            ...updateNote.value,
            [entry.pluginId]: {
                message: 'Review and approve the requested access for enabled workspaces before staging this update.',
                retryable: false,
            },
        };
        toast.add({
            title: 'Permission review required',
            description: 'Approve the displayed permissions, then review the update again.',
            color: 'warning',
        });
        return;
    }
    if (authorityReviewRequired) {
        const recorded = await consent.approve({
            pluginId: target.pluginId,
            expectedWorkspaceId: reviewedWorkspaceId,
            approvedGrants: grants,
            expectedPackageDigest: target.packageTreeSha256,
            expectedAuthoritySha256: target.authoritySha256,
            version: target.version,
            deploymentWide: true,
            expectedEnabledWorkspaceSha256: entry.release!.enabledWorkspaceSha256,
        });
        if (!recorded) {
            toast.add({
                title: 'The update permissions were not recorded',
                description: consent.error.value ?? 'Reload and review the release again.',
                color: 'error',
            });
            return;
        }
    }
    if (installed.workspaceId.value !== reviewedWorkspaceId) {
        toast.add({ title: 'The active workspace changed', description: 'Reload Updates and review this release again.', color: 'warning' });
        return;
    }
    const currentEntry = updateCheck.result.value?.plugins.find(
        (candidate) => candidate.pluginId === entry.pluginId
    );
    if (!isSha256(target.packageTreeSha256) || !currentEntry || !sameMarketplaceTarget(updateTarget(currentEntry), target)) {
        delete approvedUpdates.value[entry.pluginId];
        toast.add({
            title: 'The reviewed release changed',
            description: 'Refresh the update list and review the new release before staging it.',
            color: 'warning',
        });
        return;
    }
    busyPluginId.value = entry.pluginId;
    const { [entry.pluginId]: _oldBlocks, ...remainingBlocks } = workspaceBlocks.value;
    workspaceBlocks.value = remainingBlocks;
    canaryNote.value = { ...canaryNote.value, [entry.pluginId]: 'staging review' };
    try {
        // Reviewing starts the ordinary acquisition operation for the selected
        // release: compatibility, advisories, grants, setup and the canary all
        // still run before anything is selected.
        const finished = await install.start({
            pluginId: entry.pluginId,
            version: target.version,
            installOnly: true,
            expectedRelease: { releaseId: target.releaseId, packageTreeSha256: target.packageTreeSha256 },
            workspaceId: reviewedWorkspaceId,
            expectedWorkspaceId: reviewedWorkspaceId,
        });
        if (installed.workspaceId.value !== reviewedWorkspaceId) return;
        reportOutcome(entry.pluginId, finished);
        await Promise.all([installed.load(), refreshUpdates()]);
    } finally {
        busyPluginId.value = null;
    }
}

function reportOutcome(pluginId: string, view: AcquisitionStatusView | null): void {
    if (view?.status === 'completed') {
        // Acquisition completion selects the package; it does not prove this
        // browser runs it. Confirmation follows before any "running" claim.
        canaryNote.value = { ...canaryNote.value, [pluginId]: 'installed, confirming activation' };
        const { [pluginId]: _cleared, ...rest } = updateNote.value;
        updateNote.value = rest;
        void confirmUpdateRunning(pluginId, view);
        return;
    }
    const status = view?.status ?? 'pending';
    canaryNote.value = { ...canaryNote.value, [pluginId]: status };
    const message =
        (view?.failure ? acquisitionFailureHelp(view).message : null) ??
        (status === 'paused'
            ? 'Finish the required setup, then continue.'
            : 'Resume when the blocker is cleared.');
    updateNote.value = {
        ...updateNote.value,
        [pluginId]: { message, retryable: view?.retryable === true },
    };
    toast.add({
        title:
            status === 'paused'
                ? 'Setup required'
                : view?.retryable === true
                  ? 'The update needs another attempt'
                  : 'The update is still pending',
        description: message,
        color: 'warning',
    });
}

/**
 * Observe the newly selected package running here. A timeout leaves the
 * installed update in place and offers confirmation retry plus diagnostics;
 * it never reinstalls blindly.
 */
async function confirmUpdateRunning(pluginId: string, view: AcquisitionStatusView): Promise<void> {
    const workspaceId = installed.workspaceId.value ?? view.workspaceId;
    const target = {
        pluginId,
        packageTreeSha256: view.release.packageTreeSha256,
        workspaceId,
    };
    confirmationTargets.value = { ...confirmationTargets.value, [pluginId]: target };
    confirmationBusy.value = { ...confirmationBusy.value, [pluginId]: true };
    try {
        const confirmation = await install.confirmActivation(target);
        if (settleConfirmation(pluginId, confirmation)) {
            toast.add({
                title: 'Updated and running',
                description: `Version ${view.version} is running in this workspace.`,
                color: 'success',
            });
            return;
        }
        updateNote.value = {
            ...updateNote.value,
            [pluginId]: {
                message: `${ACTIVATION_NOT_CONFIRMED_COPY}: version ${view.version} is installed. Retry confirmation or copy diagnostics; the update stays selected.`,
                retryable: false,
            },
        };
        toast.add({
            title: ACTIVATION_NOT_CONFIRMED_COPY,
            description: `Version ${view.version} is installed but not confirmed running here yet.`,
            color: 'warning',
        });
    } finally {
        confirmationBusy.value = { ...confirmationBusy.value, [pluginId]: false };
    }
}

async function retryUpdateConfirmation(pluginId: string): Promise<void> {
    const target = confirmationTargets.value[pluginId];
    if (!target) return;
    const selected = installed.packages.value.find((entry) => entry.pluginId === pluginId);
    if (target.workspaceId !== installed.workspaceId.value ||
        (selected?.display?.selectedDigest ?? selected?.startup.selectedDigest) !== target.packageTreeSha256) {
        toast.add({ title: 'The selected workspace or release changed', description: 'Refresh Installed before checking again.', color: 'warning' });
        return;
    }
    confirmationBusy.value = { ...confirmationBusy.value, [pluginId]: true };
    try {
        const confirmation = await install.retryActivationConfirmation(target);
        if (settleConfirmation(pluginId, confirmation)) {
            toast.add({ title: 'Running', description: 'The installed update was observed in this workspace.', color: 'success' });
        }
    } finally {
        confirmationBusy.value = { ...confirmationBusy.value, [pluginId]: false };
    }
}

/** Confirm a directly promoted candidate runs here; selection stands on timeout. */
async function confirmPromotedCandidate(
    pluginId: string,
    candidateDigest: string,
    candidateVersion: string
): Promise<void> {
    const workspaceId = installed.workspaceId.value;
    if (!workspaceId) {
        toast.add({
            title: 'Updated',
            description: 'The reviewed version is now the selected one.',
            color: 'success',
        });
        return;
    }
    const target = { pluginId, packageTreeSha256: candidateDigest, workspaceId };
    confirmationTargets.value = { ...confirmationTargets.value, [pluginId]: target };
    confirmationBusy.value = { ...confirmationBusy.value, [pluginId]: true };
    try {
        const confirmation = await install.confirmActivation(target);
        if (settleConfirmation(pluginId, confirmation)) {
            toast.add({
                title: 'Updated and running',
                description: `Version ${candidateVersion} is running in this workspace.`,
                color: 'success',
            });
            return;
        }
        updateNote.value = {
            ...updateNote.value,
            [pluginId]: {
                message: `${ACTIVATION_NOT_CONFIRMED_COPY}: version ${candidateVersion} is installed. Retry confirmation below; the update stays selected.`,
                retryable: false,
            },
        };
        toast.add({
            title: ACTIVATION_NOT_CONFIRMED_COPY,
            description: `Version ${candidateVersion} is installed but not confirmed running here yet.`,
            color: 'warning',
        });
    } finally {
        confirmationBusy.value = { ...confirmationBusy.value, [pluginId]: false };
    }
}

async function copyUpdateDiagnostics(pluginId: string): Promise<void> {
    const operation = install.status.value;
    const target = confirmationTargets.value[pluginId];
    if (!target) return;
    try {
        await navigator.clipboard.writeText(
            operation?.pluginId === pluginId
                ? acquisitionDiagnosticReport(operation, { activationTimedOut: confirmationTimedOut.value[pluginId] === true })
                : JSON.stringify({ pluginId, workspaceId: target.workspaceId,
                    selectedPackageDigest: target.packageTreeSha256,
                    activationTimedOut: confirmationTimedOut.value[pluginId] === true,
                    activationFailureCode: confirmationFailureCode.value[pluginId] ?? null }, null, 2)
        );
        toast.add({ title: 'Diagnostics copied', description: 'Only operation and release identities are included.', color: 'success' });
    } catch {
        toast.add({ title: 'Could not copy diagnostics', color: 'warning' });
    }
}

async function apiPost<T>(
    url: string,
    options: { readonly body?: unknown } = {}
): Promise<T> {
    return (await (
        $fetch as unknown as (input: string, init: Record<string, unknown>) => Promise<unknown>
    )(url, {
        method: 'POST',
        headers: { 'x-or3-admin-intent': 'admin' },
        ...(options.body === undefined ? {} : { body: options.body }),
    })) as T;
}

async function activate(entry: {
    readonly pluginId: string;
    readonly display?: {
        readonly candidateDigest: string | null;
        readonly candidateVersion: string | null;
    };
    readonly pointer: {
        readonly candidate?: { readonly packageDigest?: string } | null;
    } | null;
}): Promise<void> {
    const candidateDigest = entry.display?.candidateDigest ?? entry.pointer?.candidate?.packageDigest;
    if (!candidateDigest) return;
    const candidateVersion = entry.display?.candidateVersion ?? '';
    busyPluginId.value = entry.pluginId;
    const { [entry.pluginId]: _oldBlocks, ...remainingBlocks } = workspaceBlocks.value;
    workspaceBlocks.value = remainingBlocks;
    canaryNote.value = { ...canaryNote.value, [entry.pluginId]: 'checking' };
    try {
        // A candidate the acquisition pipeline staged belongs to that operation:
        // resume it, so preflight, setup readiness and the browser canary all
        // still apply. Promoting it here would be a side door around them.
        const resumable = await install.restore(entry.pluginId, {
            version: candidateVersion,
            ...(installed.workspaceId.value === null
                ? {}
                : { workspaceId: installed.workspaceId.value }),
        });
        // Only resume the operation that staged *this* candidate; an unrelated
        // unfinished install must not be adopted to activate a different version.
        if (resumable && resumable.version === candidateVersion && resumable.status !== 'completed') {
            canaryNote.value = { ...canaryNote.value, [entry.pluginId]: 'resuming install' };
            const finished = await install.adopt(entry.pluginId, resumable.operationId);
            reportOutcome(entry.pluginId, finished);
            await installed.load();
            return;
        }
        const runCanary = () =>
            apiPost<{
                ok?: boolean;
                status?: string;
                clientCanary?: {
                    status: string;
                    ticket: Parameters<typeof reportCandidateClientCanary>[0];
                };
            }>(`/api/admin/plugins/packages/${entry.pluginId}/canary`, { body: {} });

        const canary = await runCanary();
        if (canary.clientCanary?.status === 'awaiting-client') {
            const outcome = await reportCandidateClientCanary(canary.clientCanary.ticket);
            canaryNote.value = { ...canaryNote.value, [entry.pluginId]: outcome.status };
            if (outcome.status !== 'passed') {
                toast.add({
                    title: 'This browser could not run the update',
                    description: `${outcome.code ?? 'blocked'} — the update stays pending.`,
                    color: 'warning',
                });
                return;
            }
            const rerun = await runCanary();
            if (!rerun.ok) {
                canaryNote.value = { ...canaryNote.value, [entry.pluginId]: rerun.status ?? 'blocked' };
                toast.add({ title: 'The update did not pass its health check', color: 'error' });
                return;
            }
        } else if (!canary.ok) {
            canaryNote.value = { ...canaryNote.value, [entry.pluginId]: canary.status ?? 'blocked' };
            toast.add({
                title: 'The update did not pass its health check',
                description: 'Check the workspace grant review, then try again.',
                color: 'error',
            });
            return;
        }

        try {
            const promotion = await apiPost<{ workspaceEnablement?: 'enabled' | 'pending' | 'unchanged'; warning?: string }>(`/api/admin/plugins/packages/${entry.pluginId}/promote`, {
                body: { candidateDigest },
            });
            installed.reconcile('manifest-revision-change');
            if (promotion.workspaceEnablement === 'pending') {
                await installed.load();
                updateNote.value = { ...updateNote.value, [entry.pluginId]: {
                    message: promotion.warning ?? 'The selected package changed, but workspace enablement needs attention in Installed.',
                    retryable: false,
                } };
                return;
            }
        } catch (promotionError) {
            // The promotion boundary refuses a candidate that an install
            // operation owns; resume that operation instead of reporting failure.
            const response = (promotionError as { data?: { data?: unknown; code?: string; operationId?: string } }).data;
            const data = (response?.data ?? response) as { code?: string; operationId?: string;
                blockingCount?: number; blockingWorkspaces?: readonly { workspaceId: string; code: string }[] } | undefined;
            if (data?.code === 'workspace-preflight-blocked') {
                if (data.blockingWorkspaces) workspaceBlocks.value = { ...workspaceBlocks.value, [entry.pluginId]: {
                    total: data.blockingCount ?? data.blockingWorkspaces.length,
                    items: data.blockingWorkspaces,
                } };
            }
            if (data?.code === 'acquisition-required' && data.operationId) {
                canaryNote.value = {
                    ...canaryNote.value,
                    [entry.pluginId]: 'resuming install',
                };
                const finished = await install.adopt(entry.pluginId, data.operationId);
                reportOutcome(entry.pluginId, finished);
                await installed.load();
                return;
            }
            throw promotionError;
        }
        // Promotion selects the candidate; confirm it runs here before any
        // "running" claim. A timeout keeps the selection and offers retry.
        await installed.load();
        await confirmPromotedCandidate(entry.pluginId, candidateDigest, candidateVersion);
    } catch (error) {
        toast.add({
            title: 'The update could not be activated',
            description: error instanceof Error ? error.message : 'The request was refused.',
            color: 'error',
        });
    } finally {
        busyPluginId.value = null;
    }
}
</script>

<template>
    <div class="dashboard-page-frame" data-testid="marketplace-updates"
        :aria-busy="installed.loading.value || updateCheck.loading.value"
        :inert="installed.loading.value || updateCheck.loading.value">
        <MarketplaceFailure v-if="install.status.value?.failure" :operation="install.status.value" />
        <MarketplaceState v-if="installed.error.value" icon="i-lucide-circle-alert" role="alert"
            title="Couldn’t check installed plugins" :description="installed.error.value">
            <UButton :loading="installed.loading.value" @click="loadInstalled()">Try again</UButton>
        </MarketplaceState>
        <p v-else-if="!resolved" class="or3-loading-delay text-sm text-(--ui-text-muted)">Loading…</p>
        <MarketplaceState v-else-if="!installed.canManageSitePlugins.value" icon="i-lucide-shield-check"
            title="Managed by your administrator" description="Ask your administrator about plugin updates." />
        <MarketplaceState v-else-if="!installed.packages.value.length" icon="i-lucide-puzzle"
            title="No plugins yet" description="Updates will appear here after you install a plugin." />
        <div v-else class="update-actions" :class="{ 'update-actions--empty': !updateCheck.result.value && !candidates.length && !postSelectionResults.length && !updateCheck.error.value }">
            <UIcon name="i-lucide-cloud-download" class="updates-art" aria-hidden="true" />
            <p v-if="!updateCheck.error.value" class="text-sm text-(--ui-text-muted)" role="status">
                <template v-if="updateCheck.loading.value">Checking for updates…</template>
                <template v-else-if="updateCheck.result.value?.configured === false">Connect Marketplace to check for updates.</template>
                <template v-else-if="availableUpdates.length || siteReviews.length">Available updates</template>
                <template v-else-if="problemChecks.length">Some plugins couldn’t be checked.</template>
                <template v-else-if="updateCheck.result.value?.ok && !candidates.length">No updates found.</template>
                <template v-else>You choose which updates to install.</template>
            </p>
            <UButton
                size="sm"
                color="neutral"
                variant="soft"
                icon="i-lucide-refresh-cw"
                :loading="updateCheck.loading.value"
                data-testid="marketplace-update-check"
                @click="refreshUpdates()"
            >
                Check for updates
            </UButton>
        </div>
        <p
            v-if="updateCheck.error.value"
            role="alert"
            class="rounded-lg border border-(--ui-border) p-3 text-sm text-(--ui-text-error)"
        >
            {{ updateCheck.error.value }}
        </p>
        <SiteUpdateReview v-for="entry in siteReviews"
            :key="entry.pluginId + entry.reviewVersion + installed.workspaceId.value"
            :entry="entry" :name="installed.packages.value.find(pkg => pkg.pluginId === entry.pluginId)?.display?.name || pluginName(entry.pluginId)"
            @approved="refreshUpdates" />
        <ul
            v-if="availableUpdates.length > 0"
            class="flex flex-col gap-4"
            data-testid="marketplace-update-available"
        >
            <li
                v-for="entry in availableUpdates"
                :key="entry.pluginId"
                class="flex flex-col gap-3 rounded-lg border border-(--ui-border) p-4"
            >
                <div class="flex flex-wrap items-center gap-2">
                    <span class="font-medium">{{ pluginName(entry.pluginId) }}</span>
                    <span
                        class="font-medium inline-flex items-center text-xs px-2 py-1 gap-1 rounded-md ring ring-inset bg-info text-[var(--md-on-info)] ring-[var(--md-info)]/25"
                    >Proposed {{ entry.latestVersion }}</span>
                    <span class="text-xs text-(--ui-text-muted)">
                        Current {{ entry.installedVersion }}
                    </span>
                </div>
                <UButton size="xs" color="neutral" variant="link"
                    :to="marketplacePluginDeepLink('', entry.pluginId, entry.latestVersion ?? undefined, undefined, installed.workspaceId.value ?? undefined)">
                    View plugin details
                </UButton>
                <details v-if="entry.release?.releaseNotes" class="text-sm text-(--ui-text-muted)">
                    <summary class="cursor-pointer">Release notes</summary>
                    <p class="mt-2 whitespace-pre-wrap break-words">{{ entry.release.releaseNotes }}</p>
                </details>
                <p class="text-xs text-(--ui-text-muted)">
                    This update affects {{ entry.release?.affectedWorkspaces?.toLocaleString() ?? 'an unknown number of' }} enabled workspace(s).
                    Disabled workspaces stay disabled.
                </p>
                <details class="text-sm text-(--ui-text-muted)">
                    <summary class="cursor-pointer">After updating</summary>
                    <p>You can restore {{ entry.installedVersion }} if safety checks pass. If this plugin was a default for new workspaces, set it as a default again.</p>
                </details>
                <p v-if="entry.release?.requestedGrants.length" class="text-sm">
                    <strong>Permissions</strong> · {{ entry.release.requestedGrants.map(describePluginGrant).join(', ') }}
                </p>
                <div v-if="entry.release?.approvalRequired" class="text-xs">
                    <p class="font-medium">New access for all enabled workspaces</p>
                    <ul v-if="entry.release.addedAccess.length" class="list-disc pl-5">
                        <li v-for="change in entry.release.addedAccess" :key="`${change.kind}:${change.detail}`">
                            {{ accessChangeLabel(change.kind) }}: {{ change.detail }}
                        </li>
                    </ul>
                    <p v-else>Some workspaces still need to approve these permissions.</p>
                </div>
                <p v-else class="text-xs text-(--ui-text-muted)">No new access approval is needed for enabled workspaces.</p>
                <details v-if="entry.release?.authority" class="rounded-lg border border-(--ui-border) p-3 text-xs">
                    <summary class="cursor-pointer font-medium">See all permissions</summary>
                    <div class="mt-2 flex flex-col gap-2">
                        <p><strong>Trust:</strong> {{ entry.release.authority.trust }}</p>
                        <p><strong>Features:</strong> {{ entry.release.authority.features.join(', ') || 'none' }}</p>
                        <p><strong>Engines:</strong> {{ entry.release.authority.engines.join(', ') || 'none' }}</p>
                        <div>
                            <strong>Destinations</strong>
                            <ul class="list-disc pl-5">
                                <li v-for="destination in entry.release.authority.destinations" :key="`${destination.host}:${destination.connection ?? ''}`">
                                    {{ destination.host }} — {{ destination.methods.join(', ') || 'no methods' }}
                                    ({{ describeDestinationScopes(destination.pathPrefixes) }})
                                    <span v-if="destination.connection">via {{ destination.connection }}</span>
                                </li>
                            </ul>
                        </div>
                        <p><strong>Connection scopes:</strong> {{ entry.release.authority.connectionScopes.join(', ') || 'none' }}</p>
                        <p><strong>Data scopes:</strong> {{ entry.release.authority.dataScopes.join(', ') || 'none' }}</p>
                        <p><strong>Writes:</strong> {{ entry.release.authority.writes.join(', ') || 'none' }}</p>
                        <p><strong>Setup hooks:</strong> {{ entry.release.authority.setupHooks.join(', ') || 'none' }}</p>
                        <ToolCardAuthorityReview :dependencies="entry.release.authority.dependencies" />
<p><strong>Dependencies:</strong> {{ entry.release.authority.dependencies.join(', ') || 'none' }}</p>
                    </div>
                </details>
                <p v-else-if="entry.release?.requestedGrants.length" class="text-xs text-(--ui-text-error)">
                    We couldn’t verify all permissions. This update is blocked for your safety.
                </p>
                <label
                    v-if="entry.release?.approvalRequired"
                    class="flex items-center gap-2 text-xs text-(--ui-text-muted)"
                >
                    <input
                        v-model="approvedUpdates[entry.pluginId]"
                        type="checkbox"
                        :true-value="updateTargetKey(entry)"
                        :false-value="''"
                        data-testid="marketplace-update-grant-approve"
                    />
                    I approve this release's access for every enabled workspace and this admin workspace for the compatibility check. Disabled workspaces stay disabled.
                </label>
                <div class="flex flex-wrap gap-2">
                    <UButton
                        size="sm"
                        color="primary"
                        variant="soft"
                        icon="i-lucide-eye"
                        :loading="busyPluginId === entry.pluginId"
                        data-testid="marketplace-update-review"
                        @click="reviewUpdate(entry)"
                    >
                        Review update
                    </UButton>
                </div>
            </li>
        </ul>
        <div v-if="problemChecks.length > 0" class="flex flex-col gap-2">
            <details v-for="entry in problemChecks" :key="entry.pluginId" class="text-sm text-(--ui-text-muted)">
                <summary class="cursor-pointer">{{ pluginName(entry.pluginId) }} · {{ entry.status === 'blocked' ? 'Update blocked' : 'Couldn’t check' }}</summary>
                <p>{{ entry.reason ?? 'No update information available.' }}</p>
            </details>
        </div>
        <h3 v-if="candidates.length" class="text-base font-semibold">Ready for review</h3>
        <ul v-if="candidates.length" class="flex flex-col gap-4">
            <li
                v-for="entry in candidates"
                :key="entry.pluginId"
                class="flex flex-col gap-3 rounded-lg border border-(--ui-border) p-4"
            >
                <div class="flex flex-wrap items-center gap-2">
                    <span class="font-medium">{{ pluginName(entry.pluginId) }}</span>
                    <span
                        class="font-medium inline-flex items-center text-xs px-2 py-1 gap-1 rounded-md ring ring-inset bg-info text-[var(--md-on-info)] ring-[var(--md-info)]/25"
                    >
                        Update being checked: {{ entry.display?.candidateVersion ?? 'Version pending' }}
                    </span>
                    <span class="text-xs text-(--ui-text-muted)">
                        Current {{ entry.display?.version ?? 'none' }}
                    </span>
                </div>
                <UButton size="xs" color="neutral" variant="link"
                    :to="marketplacePluginDeepLink('', entry.pluginId, entry.display?.candidateVersion ?? undefined, undefined, installed.workspaceId.value ?? undefined)">
                    View plugin details
                </UButton>
                <p class="text-xs text-(--ui-text-muted)">
                    The update is applied after its checks pass. You must approve any additional access first.
                </p>
                <p v-if="canaryNote[entry.pluginId]" class="text-xs text-(--ui-text-muted)">
                    Update check: {{ canaryNote[entry.pluginId] }}
                </p>
                <p
                    v-if="updateNote[entry.pluginId]"
                    class="text-xs"
                    data-testid="marketplace-update-note"
                >
                    {{ updateNote[entry.pluginId]?.message }}
                </p>
                <div v-if="workspaceBlocks[entry.pluginId]" class="text-xs" data-testid="marketplace-update-workspace-blocks">
                    <p>{{ workspaceBlocks[entry.pluginId]?.total }} workspace(s) need setup, permissions, or state repair before this version can be selected.</p>
                    <ul class="mt-2 max-h-48 space-y-2 overflow-y-auto">
                        <li v-for="block in workspaceBlocks[entry.pluginId]?.items" :key="`${block.workspaceId}:${block.code}`" class="flex flex-wrap items-center gap-2 break-all">
                            <span>Workspace needs attention</span><details><summary>Technical details</summary>{{ block.workspaceId }} · {{ block.code }}</details>
                            <UButton size="xs" color="neutral" variant="soft" :to="repairWorkspaceLink(entry.pluginId, entry.display?.candidateVersion ?? null, block.workspaceId, block.code)">
                                {{ block.code.startsWith('setup-') ? 'Open workspace setup' : 'Open workspace review' }}
                            </UButton>
                        </li>
                    </ul>
                    <p v-if="workspaceBlocks[entry.pluginId]!.total > workspaceBlocks[entry.pluginId]!.items.length">
                        More workspaces are blocked. Retry after repairing the listed workspaces to refresh the review.
                    </p>
                </div>
                <div class="flex flex-wrap gap-2">
                    <UButton
                        size="sm"
                        color="primary"
                        variant="soft"
                        icon="i-lucide-check"
                        :loading="busyPluginId === entry.pluginId"
                        data-testid="marketplace-update-activate"
                        @click="activate(entry)"
                    >
                        {{ updateNote[entry.pluginId]?.retryable ? 'Continue' : 'Check and activate' }}
                    </UButton>
                    <UButton
                        size="sm"
                        color="neutral"
                        variant="ghost"
                        @click="openConfigure(entry.pluginId)"
                    >
                        Review setup
                    </UButton>
                </div>
            </li>
        </ul>
        <section v-for="pluginId in postSelectionResults" :key="pluginId"
            class="flex flex-col gap-3 rounded-lg border border-(--ui-border) p-4 text-xs"
            role="status" aria-live="polite" aria-atomic="true"
            data-testid="marketplace-update-confirmation">
            <p class="font-medium">{{ pluginName(pluginId) }} · Update</p>
            <p v-if="updateNote[pluginId]" data-testid="marketplace-update-note">{{ updateNote[pluginId]?.message }}</p>
            <p v-if="confirmationBusy[pluginId]">Confirming the installed update runs in this workspace…</p>
            <template v-else-if="confirmationTargets[pluginId]">
                <p v-if="confirmationTimedOut[pluginId]">{{ ACTIVATION_NOT_CONFIRMED_COPY }}. The installation stands.</p>
                <p v-else-if="confirmationFailed[pluginId]">
                    Activation did not complete{{ confirmationFailureCode[pluginId] ? ` (${confirmationFailureCode[pluginId]})` : '' }}. The installation stands.
                </p>
                <div class="flex flex-wrap gap-2">
                    <UButton size="sm" color="neutral" variant="soft" icon="i-lucide-rotate-ccw"
                        data-testid="marketplace-update-retry-confirmation" @click="retryUpdateConfirmation(pluginId)">Retry confirmation</UButton>
                    <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-clipboard-list"
                        data-testid="marketplace-update-copy-diagnostics" @click="copyUpdateDiagnostics(pluginId)">Copy diagnostics</UButton>
                </div>
            </template>
        </section>
    </div>
</template>

<style scoped>
.update-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 16px;
}
.update-actions :deep(button) { border-radius: 999px; padding-inline: 20px; min-height: 44px; }
.updates-art { display: none; }
.update-actions--empty {
    flex-direction: column;
    text-align: center;
    padding: clamp(40px, 9cqi, 76px) 16px;
    background: radial-gradient(ellipse at center top, light-dark(#c4e7f950, #1576bb20), transparent 72%);
    border-radius: 24px;
}
.update-actions--empty .updates-art {
    display: block;
    width: 54px;
    height: 54px;
    color: light-dark(#086db8, #82ccff);
}
.update-actions--empty :deep(button) {
    background: var(--ui-text-highlighted);
    color: var(--ui-bg);
}
</style>
