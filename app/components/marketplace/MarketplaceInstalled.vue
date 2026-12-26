<script setup lang="ts">
import MarketplaceState from './MarketplaceState.vue';
import MarketplaceTile from './MarketplaceTile.vue';
import { pluginName } from './pluginPresentation';
import { useDashboardNavigation } from '~/composables/dashboard/useDashboardPlugins';
import { shallowRef, computed, inject, onMounted, ref, watch } from 'vue';
import ConfirmDialog from '~/components/admin/ConfirmDialog.vue';
import { useRoute, useRouter, useToast } from '#imports';
import { MarketplaceRefreshError, marketplacePluginDeepLink, useMarketplaceInstalled } from '~/composables/marketplace/useMarketplace';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { setMarketplaceSetupPlugin } from '~/composables/marketplace/useMarketplaceSetup';
import { isPortableActivationReady, usePortableActivations } from '~/composables/plugins/portable-client-runtime';
import {
    describePluginStatus,
} from '~~/shared/plugins/lifecycle/lifecycle-view';
import { pluginLifecycleView } from '~/composables/plugins/plugin-lifecycle-view';
import { usePluginPaneLookup } from '~/composables/plugins/plugin-pane-lookup';
import { openInstalledPluginPane } from '~/composables/plugins/portable-pane';
import { useTrustedV2Activations } from '~/composables/plugins/trusted-v2-manager';
import { requestWorkspacePluginReconcile } from '~/composables/plugins/workspace-plugin-coordinator';


const navigation = useDashboardNavigation();
const toast = useToast();
const route = useRoute();
const router = useRouter();
const installed = useMarketplaceInstalled();
const sessionWorkspaceId = computed(() => getCachedSessionContext()?.workspace?.id ?? null);
const hasCurrentWorkspace = computed(() => !installed.stale.value &&
    (sessionWorkspaceId.value === null || sessionWorkspaceId.value === installed.workspaceId.value));

const pendingUninstall = ref<{ pluginId: string; version: string; digest: string; workspaceId: string | null } | null>(null);
const leavingUninstall = shallowRef<typeof pendingUninstall.value>(null);
watch(pendingUninstall, (next, previous) => {
    leavingUninstall.value = next ? null : previous;
}, { flush: 'sync' });
const displayedUninstall = computed(() => pendingUninstall.value ?? leavingUninstall.value);
const uninstallOpen = computed({ get: () => pendingUninstall.value !== null, set: (open: boolean) => { if (!open) pendingUninstall.value = null; } });
function requestUninstall(pluginId: string): void {
    if (!hasCurrentWorkspace.value) return;
    const entry = installed.packages.value.find((value) => value.pluginId === pluginId);
    const digest = entry?.pointer?.current?.packageDigest;
    if (digest) pendingUninstall.value = { pluginId, digest, version: entry?.display?.version ?? 'selected version', workspaceId: installed.workspaceId.value };
}
const activations = usePortableActivations();
const trustedActivations = useTrustedV2Activations();
const findPluginPane = usePluginPaneLookup();
const closeDashboard = inject<() => void>('or3:dashboard:close', () => {});
const busyPluginId = ref<string | null>(null);
type HealthResult = {
    workspaceId: string;
    digest: string;
    checkedAt: string;
    activation: 'confirmed' | 'failed' | 'not-observed' | 'not-applicable' | 'unavailable';
    observedAt: string | null;
    reason: string | null;
};
const healthResults = ref<Record<string, HealthResult>>({});
const checkingPluginId = ref<string | null>(null);
let healthGeneration = 0;
onMounted(() => installed.load(sessionWorkspaceId.value));
watch(sessionWorkspaceId, (next, previous) => {
    if (next === previous) return;
    pendingUninstall.value = null;
    healthGeneration += 1;
    healthResults.value = {};
    checkingPluginId.value = null;
    installed.invalidate();
    void installed.load(next);
}, { flush: 'sync' });

function openConfigure(pluginId: string): void {
    if (!hasCurrentWorkspace.value) return;
    setMarketplaceSetupPlugin(pluginId);
    void router.replace({ query: { ...route.query, dashboard: 'marketplace', page: 'configure',
        from: 'installed', setup: '1', plugin: pluginId, workspace: installed.workspaceId.value ?? undefined,
        acquisition: undefined, installRequest: undefined, rollout: undefined,
        version: installed.packages.value.find((entry) => entry.pluginId === pluginId)?.display?.version ?? undefined } });
}

async function openPlugin(pluginId: string): Promise<void> {
    if (!hasCurrentWorkspace.value) return;
    try {
        if (await openInstalledPluginPane(pluginId)) closeDashboard();
    } catch (error) {
        toast.add({title: 'Could not open plugin', description: error instanceof Error ? error.message : 'The workspace pane is unavailable.', color: 'warning'});
    }
}

function isEnabled(pluginId: string): boolean {
    return installed.enabled.value.includes(pluginId);
}

function activationFor(pluginId: string) {
    return activations.get(`portable:${pluginId}`) ?? activations.get(pluginId) ?? null;
}

function trustedActivationFor(pluginId: string) {
    const activation = trustedActivations.get(pluginId);
    return activation?.workspaceId === installed.workspaceId.value ? activation : null;
}

type InstalledEntry = (typeof installed.packages.value)[number];

function healthFor(entry: InstalledEntry): HealthResult | null {
    const result = healthResults.value[entry.pluginId];
    return result?.workspaceId === installed.workspaceId.value &&
        result.digest === (entry.display?.selectedDigest ?? entry.startup.selectedDigest) ? result : null;
}

/** Reconcile and observe this browser only; no package acquisition or workflow execution. */
async function runHealthCheck(entry: InstalledEntry): Promise<void> {
    const workspaceId = installed.workspaceId.value;
    const digest = entry.display?.selectedDigest ?? entry.startup.selectedDigest;
    if (!workspaceId || !digest || !hasCurrentWorkspace.value) return;
    const generation = ++healthGeneration;
    checkingPluginId.value = entry.pluginId;
    const finish = (activation: HealthResult['activation'], observedAt: string | null, reason: string | null) => {
        if (generation !== healthGeneration) return;
        healthResults.value = { ...healthResults.value, [entry.pluginId]: {
            workspaceId, digest, checkedAt: new Date().toISOString(), activation, observedAt, reason,
        } };
    };
    try {
        const refreshed = await installed.load(workspaceId);
        if (generation !== healthGeneration || installed.workspaceId.value !== workspaceId) return;
        if (!refreshed) {
            finish('unavailable', null, installed.error.value ?? 'Server status could not be refreshed.');
            return;
        }
        const currentEntry = installed.packages.value.find((item) => item.pluginId === entry.pluginId);
        const currentDigest = currentEntry?.display?.selectedDigest ?? currentEntry?.startup.selectedDigest;
        if (!currentEntry || currentDigest !== digest) {
            finish('not-applicable', null, 'The selected package changed. Run the check again.');
            return;
        }
        if (currentEntry.startup.status !== 'ready' || !isEnabled(entry.pluginId)) {
            finish('not-applicable', null, currentEntry.startup.status !== 'ready' ? 'The selected package is not ready.' : 'Enable this plugin in the workspace first.');
            return;
        }
        requestWorkspacePluginReconcile('manifest-revision-change');
        const deadline = Date.now() + 30_000;
        for (;;) {
            if (generation !== healthGeneration || installed.workspaceId.value !== workspaceId ||
                (installed.packages.value.find((item) => item.pluginId === entry.pluginId)?.display?.selectedDigest ?? entry.startup.selectedDigest) !== digest) return;
            const portable = activationFor(entry.pluginId);
            if (portable?.workspaceId === workspaceId && portable.packageDigest === digest) {
                if (portable.status === 'blocked' || portable.status === 'stopped') {
                    finish('failed', null, portable.blockCode ?? portable.status);
                    return;
                }
                const failedRequired = (['pane', 'sidebar'] as const).find(
                    (surface) => portable.contributionReadiness?.[surface] === 'failed'
                );
                if (failedRequired) {
                    finish('failed', null, `${failedRequired} contribution failed. Check the plugin diagnostics or configuration.`);
                    return;
                }
                if (portable.status === 'active' && isPortableActivationReady(portable)) {
                    finish('confirmed', portable.startedAt === null ? new Date().toISOString() : new Date(portable.startedAt).toISOString(),
                        portable.degradedContributions.length ? `Optional contributions: ${portable.degradedContributions.join(', ')}` : null);
                    return;
                }
            }
            const trusted = trustedActivationFor(entry.pluginId);
            if (trusted?.packageDigest === digest) {
                finish('confirmed', trusted.observedAt, null);
                return;
            }
            if (Date.now() >= deadline) {
                finish('not-observed', null, 'No matching activation was observed in this browser within 30 seconds.');
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
    } finally {
        if (generation === healthGeneration) checkingPluginId.value = null;
    }
}

function lifecycleBadge(entry: InstalledEntry) {
    const status = describePluginStatus(
        pluginLifecycleView(entry, installed.workspaceId.value, activations, trustedActivations),
        {
            enabled: isEnabled(entry.pluginId),
            siteApproval: entry.siteApproval ?? 'unknown',
            grantReview: entry.grantReview ?? 'unknown',
            setup: entry.setup ?? 'unknown',
            packageReady: entry.startup.status === 'ready',
        }
    );
    if (entry.startup.issueCodes.includes('module-loader-outside-canary')) {
        return { ...status, reason: 'This workspace is not approved for plugin execution. Ask a site administrator to review its plugin access.' };
    }
    if (entry.startup.issueCodes.includes('module-loader-disabled')) {
        return { ...status, reason: 'Plugin execution is disabled on this instance. Ask a site administrator to review its plugin settings.' };
    }
    return status;
}

const rows = computed(() => installed.packages.value.map(entry => ({
    entry, status: lifecycleBadge(entry), enabled: isEnabled(entry.pluginId),
    name: entry.display?.name?.trim() || pluginName(entry.pluginId),
})));

async function toggle(pluginId: string): Promise<void> {
    if (!hasCurrentWorkspace.value) return;
    busyPluginId.value = pluginId;
    try {
        await installed.setEnabled(pluginId, !isEnabled(pluginId));
    } catch (error) {
        toast.add({
            title: error instanceof MarketplaceRefreshError ? 'Change saved; refresh needed' : 'Could not change the workspace state',
            description: error instanceof Error ? error.message : 'The request was refused.',
            color: 'error',
        });
    } finally {
        busyPluginId.value = null;
    }
}

async function uninstall(): Promise<void> {
    const confirmed = pendingUninstall.value;
    pendingUninstall.value = null;
    if (!confirmed) return;
    const { pluginId } = confirmed;
    busyPluginId.value = pluginId;
    try {
        if (!hasCurrentWorkspace.value || confirmed.workspaceId !== installed.workspaceId.value || installed.packages.value.find((entry) => entry.pluginId === pluginId)?.pointer?.current?.packageDigest !== confirmed.digest) {
            throw new Error('The selected package changed. Review it again before removing it.');
        }
        await installed.uninstall(pluginId, confirmed.digest);
        toast.add({
            title: 'Plugin removed',
            description: 'Its data is kept unless you delete it explicitly.',
            color: 'success',
        });
    } catch (error) {
        toast.add({
            title: error instanceof MarketplaceRefreshError ? 'Change saved; refresh needed' : 'Could not remove the plugin',
            description: error instanceof Error ? error.message : 'The request was refused.',
            color: 'error',
        });
    } finally {
        busyPluginId.value = null;
    }
}

/** Redacted support report: no settings, secrets, content or signed URLs. */
async function copyDiagnostics(): Promise<void> {
    try {
        const report = (await apiGet<Record<string, unknown>>('/api/plugins/diagnostics')) as Record<
            string,
            unknown
        >;
        const browser = {
            activations: [...activations.entries()].map(([id, activation]) => ({
                pluginId: id,
                status: activation.status,
                packageDigest: activation.packageDigest ?? null,
                version: activation.version ?? null,
                workspaceId: activation.workspaceId ?? null,
                generation: activation.generation ?? null,
                blockCode: activation.blockCode ?? null,
                crashed: activation.crashed,
                logCount: activation.logs.length,
                contributionCount: activation.contributions.length,
                degradedContributions: [...activation.degradedContributions].slice(0, 16),
            })),
            trustedActivations: [...trustedActivations.values()],
            selected: installed.packages.value.map((entry) => ({
                pluginId: entry.pluginId,
                version: entry.display?.version ?? null,
                selectedDigest: entry.display?.selectedDigest ?? entry.startup.selectedDigest,
                candidateVersion: entry.display?.candidateVersion ?? null,
                candidateDigest: entry.display?.candidateDigest ?? null,
            })),
        };
        await navigator.clipboard.writeText(
            JSON.stringify({ ...report, browser }, null, 2)
        );
        toast.add({
            title: 'Diagnostics copied',
            description: 'Settings, secrets, message content and signed URLs are not included.',
            color: 'success',
        });
    } catch (error) {
        toast.add({
            title: 'Could not build the report',
            description: error instanceof Error ? error.message : 'The request was refused.',
            color: 'error',
        });
    }
}

async function apiGet<T>(url: string): Promise<T> {
    return (await ($fetch as unknown as (input: string) => Promise<unknown>)(url)) as T;
}
</script>

<template>
    <div class="dashboard-page-frame">
        <section
            v-if="installed.error.value"
            class="flex flex-col gap-4 rounded-xl border border-(--ui-border) bg-(--ui-bg-elevated)/40 p-4 sm:p-5"
            role="alert"
            data-testid="marketplace-installed-error"
        >
            <div class="flex items-start gap-3">
                <UIcon name="i-lucide-circle-alert" class="mt-0.5 shrink-0 text-(--ui-error)" />
                <div class="min-w-0">
                    <h3 class="font-medium">Couldn't load installed plugins</h3>
                    <p class="mt-1 text-sm text-(--ui-text-muted)">{{ installed.error.value }}</p>
                </div>
            </div>
            <div class="pl-7">
                <UButton size="sm" :loading="installed.loading.value" @click="installed.load(sessionWorkspaceId)">Try again</UButton>
            </div>
        </section>

        <section v-if="!installed.error.value || rows.length" data-testid="marketplace-installed">
            <div v-if="installed.loading.value && !rows.length" class="market-list or3-loading-delay" role="status">
                <span class="sr-only">Loading plugins…</span>
                <div v-for="i in 4" :key="i" class="market-row flex items-center gap-3">
                    <USkeleton class="size-12 shrink-0" />
                    <div class="flex-1 space-y-2">
                        <USkeleton class="h-5 w-1/3" />
                        <USkeleton class="h-4 w-1/2" />
                    </div>
                    <USkeleton class="w-12 h-6" />
                </div>
            </div>
            <MarketplaceState v-else-if="!rows.length" icon="i-lucide-puzzle" title="No plugins yet"
                description="Find a plugin in Discover to add it to your workspace.">
                <UButton @click="navigation.openPage('marketplace', 'discover')">Browse plugins</UButton>
            </MarketplaceState>
            <ul v-else class="market-list">
                <li v-for="{ entry, status, enabled, name } in rows" :key="entry.pluginId" class="market-row relative">
                    <div class="plugin-head">
                        <MarketplaceTile :plugin-id="entry.pluginId" :listing="{ iconName: entry.display?.iconName }" />
                        <div class="min-w-0 flex-1">
                            <h3 class="plugin-title [overflow-wrap:anywhere]">{{ name }}</h3>
                            <span class="plugin-status"
                                :data-lifecycle-state="status.state">
                                <span class="size-1.5 shrink-0 rounded-full" :class="status.state.startsWith('needs-') || status.label === 'Active with issues'
                                    ? 'bg-warning' : status.state === 'active' ? 'bg-success' : 'bg-current opacity-60'" />
                                {{ status.state === 'enabled-unconfirmed' ? 'Enabled' : status.label }}
                            </span>
                        </div>
                        <UButton v-if="entry.display?.canOpen && enabled && !status.state.startsWith('needs-') && findPluginPane(entry.pluginId)" size="sm" color="neutral" variant="soft"
                            class="open-plugin" :disabled="!hasCurrentWorkspace" @click="openPlugin(entry.pluginId)">Open</UButton>
                        <UButton v-else-if="!enabled && installed.canManageWorkspacePlugins.value && status.action === 'enable'"
                            size="sm" class="open-plugin" :loading="busyPluginId === entry.pluginId"
                            :disabled="!hasCurrentWorkspace || installed.loading.value || installed.mutating.value"
                            @click="toggle(entry.pluginId)">Enable</UButton>
                        <UButton v-else-if="status.action === 'configure' && installed.canManageWorkspacePlugins.value"
                            size="sm" :disabled="!hasCurrentWorkspace" @click="openConfigure(entry.pluginId)">Set up</UButton>
                    </div>
                    <div v-if="status.state.startsWith('needs-')" class="mt-3 space-y-2 text-sm text-(--ui-text-muted)">
                        <p>{{ status.reason }}</p>
                        <UButton v-if="installed.canManageSitePlugins.value && (status.action === 'approve-site' || status.action === 'review-permissions')"
                            size="sm" color="neutral" variant="soft" :to="`/admin/plugins?plugin=${encodeURIComponent(entry.pluginId)}`">
                            {{ status.action === 'approve-site' ? 'Review site approval' : 'Review permissions' }}
                        </UButton>
                    </div>
                    <details class="plugin-options">
                        <summary :aria-label="'Manage ' + name" :title="'Manage ' + name">
                            <UIcon name="i-lucide-ellipsis" class="size-5" />
                        </summary>
                        <div class="market-actions my-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                            <UButton size="sm" color="neutral" variant="soft" icon="i-lucide-info"
                                :to="marketplacePluginDeepLink('', entry.pluginId, undefined, undefined, installed.workspaceId.value ?? undefined)">
                                View details
                            </UButton>
                            <UButton
                                v-if="installed.canManageWorkspacePlugins.value"
                                size="sm"
                                color="neutral"
                                variant="soft"
                                icon="i-lucide-settings"
                                :disabled="!hasCurrentWorkspace"
                                @click="openConfigure(entry.pluginId)"
                            >
                                Configure
                            </UButton>
                            <UButton
                                v-if="installed.canManageWorkspacePlugins.value && (enabled || status.action !== 'enable')"
                                icon="i-lucide-power"
                                size="sm"
                                color="neutral"
                                variant="soft"
                                :loading="busyPluginId === entry.pluginId"
                                :disabled="!hasCurrentWorkspace || installed.loading.value || installed.mutating.value"
                                @click="toggle(entry.pluginId)"
                            >
                                {{ enabled ? 'Disable' : 'Enable' }}
                            </UButton>
                            <UButton
                                v-if="installed.canManageSitePlugins.value"
                                size="sm"
                                color="error"
                                variant="ghost"
                                icon="i-lucide-trash-2"
                                :loading="busyPluginId === entry.pluginId"
                                :disabled="!hasCurrentWorkspace || installed.loading.value || installed.mutating.value"
                                @click="requestUninstall(entry.pluginId)"
                            >
                                Uninstall
                            </UButton>
                        </div>
                        <details class="text-xs text-(--ui-text-muted)">
                            <summary class="cursor-pointer py-2">Troubleshooting</summary>
                            <div class="flex flex-wrap gap-2">
                                <UButton size="sm" color="neutral" variant="soft" icon="i-lucide-heart-pulse"
                                    :loading="checkingPluginId === entry.pluginId"
                                    :disabled="!hasCurrentWorkspace || !entry.display?.selectedDigest || checkingPluginId !== null"
                                    @click="runHealthCheck(entry)">
                                    Run check
                                </UButton>
                                <UButton v-if="installed.canManageSitePlugins.value" size="sm" color="neutral"
                                    variant="ghost" icon="i-lucide-clipboard-list"
                                    data-testid="marketplace-copy-diagnostics" @click="copyDiagnostics">Copy site diagnostics</UButton>
                            </div>
                            <div v-if="healthFor(entry)" class="mb-3 text-sm text-(--ui-text-muted)" role="status">
                                <p>{{ healthFor(entry)?.activation === 'confirmed' ? 'Running in this browser' : 'Check complete' }}</p>
                                <p class="break-words">{{ healthFor(entry)?.reason }}</p>
                            </div>
                            <dl class="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                                <dt>Plugin</dt>
                                <dd class="break-all">{{ entry.pluginId }}</dd>
                                <dt>Version</dt>
                                <dd>installed {{ entry.display?.version ?? (entry.startup.status === 'blocked' ? 'version unavailable' : 'no version selected') }}</dd>
                                <dt>Selected digest</dt>
                                <dd class="break-all">{{ entry.display?.selectedDigest ?? entry.startup.selectedDigest ?? 'none' }}</dd>
                                <dt>Running version</dt>
                                <dd class="break-all">{{ activationFor(entry.pluginId)?.version ?? trustedActivationFor(entry.pluginId)?.version ?? 'not running here' }}</dd>
                                <dt>Running digest</dt>
                                <dd class="break-all">{{ activationFor(entry.pluginId)?.packageDigest ?? trustedActivationFor(entry.pluginId)?.packageDigest ?? 'not running here' }}</dd>
                            </dl>
                            <div v-if="healthFor(entry)" class="mt-3 space-y-1">
                                <p>Workspace: {{ healthFor(entry)?.workspaceId }}</p>
                                <p>Selected package: {{ entry.startup.status === 'ready' ? 'ready' : 'blocked' }}</p>
                                <p>Enabled: {{ isEnabled(entry.pluginId) ? 'yes' : 'no' }}; permissions: {{ entry.grantReview ?? 'unknown' }}; setup: {{ entry.setup ?? 'unknown' }}</p>
                                <p>Browser activation: {{ healthFor(entry)?.activation === 'not-observed' ? 'Enabled; browser check pending' : healthFor(entry)?.activation === 'unavailable' ? 'Check unavailable' : healthFor(entry)?.activation }}<span v-if="healthFor(entry)?.observedAt"> at {{ healthFor(entry)?.observedAt }}</span></p>
                            </div>
                            <p class="mt-2">{{ status.label }} · {{ status.reason }}</p>
                        </details>
                    </details>
                </li>
            </ul>
        </section>
    </div>
    <ConfirmDialog v-model="uninstallOpen" @after-leave="leavingUninstall = null" title="Remove plugin from this instance?"
        :message="displayedUninstall ? displayedUninstall.pluginId + ' ' + displayedUninstall.version + ' will stop in every workspace. Its data is retained. To stop it only here, cancel and choose Disable.' : ''"
        confirm-text="Remove from every workspace" danger @confirm="uninstall" />
</template>

<style scoped>
.market-list {
    --row-padding: clamp(16px, 3cqi, 22px);
    --row-gap: clamp(12px, 2.4cqi, 18px);
}
.market-row { padding-block: var(--row-padding); }
.market-row:first-child { padding-top: 10px; --row-padding-top: 10px; }
.market-row + .market-row { border-top: 1px solid color-mix(in srgb, var(--ui-border), transparent 30%); }
.plugin-head {
    display: flex;
    align-items: center;
    gap: var(--row-gap);
    padding-inline-end: 48px;
}
.market-list .plugin-head h3.plugin-title {
    /* Row labels use the theme’s body typeface, as they do in Discover. */
    --app-font-heading-current: var(--app-font-sans-current, var(--font-sans));
    font-size: clamp(16px, 3cqi, 18px);
    font-weight: 625;
    line-height: 1.3;
    letter-spacing: -.025em;
}
.plugin-status {
    display: flex;
    align-items: center;
    margin-top: 4px;
    gap: 6px;
    font-size: 13px;
    color: var(--ui-text-muted);
}
.plugin-head .open-plugin {
    border-radius: 999px;
    min-height: 40px;
    padding-inline: 21px;
    font-size: 14px;
    font-weight: 600;
    color: var(--ui-text-highlighted);
    background: color-mix(in srgb, var(--ui-text-highlighted) 6%, var(--ui-bg));
}
.plugin-head .open-plugin:hover { background: var(--ui-bg-accented); }
.market-actions > * { justify-content: center; min-height: 42px; }
.plugin-options > summary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    position: absolute;
    top: calc(var(--row-padding-top, var(--row-padding)) + clamp(24px, 6cqi, 29px) - 21px);
    right: 0;
    width: 42px;
    height: 42px;
    border-radius: 50%;
    color: var(--ui-text-muted);
    cursor: pointer;
}
.plugin-options > summary::-webkit-details-marker { display: none; }
.plugin-options[open] > summary, .plugin-options > summary:hover {
    color: var(--ui-text-highlighted);
    background: var(--ui-bg-elevated);
}
@container (max-width: 375px) {
    .plugin-head { padding-inline-end: 44px; gap: 8px; }
    .plugin-head .open-plugin { padding-inline: 13px; }
    .market-list { --market-tile-size: 44px; }
}
</style>
