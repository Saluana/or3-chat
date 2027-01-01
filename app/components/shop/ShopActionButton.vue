<script setup lang="ts">
import { pluginApi } from '~/utils/remote-plugin-api';

/**
 * The one next step for a Shop plugin, shared by every screen that shows one.
 * Callers show the terms, outside costs and permissions beside it.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { browserEngineQualified, detectBrowserEngine } from '~~/shared/plugins/isolation/portable-bootstrap';
import type { ShopAction, ShopPlugin, ShopSetupResult } from '~~/shared/shop/view';
import AppModal from '~/components/ui/AppModal.vue';
import PluginSetupPage from '~/components/plugins/PluginSetupPage.vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useShopChanges, useShopMutationVersion, useShopSessionVersion } from '~/composables/shop/useShopNavigation';
import { usePluginPaneLookup } from '~/composables/plugins/plugin-pane-lookup';
import { openInstalledPluginPane } from '~/composables/plugins/portable-pane';
import { requestWorkspacePluginReconcile } from '~/composables/plugins/workspace-plugin-coordinator';
import { shopError } from './shop-ui';

const props = withDefaults(defineProps<{
    plugin: ShopPlugin;
    size?: 'sm' | 'md' | 'lg';
    block?: boolean;
    compact?: boolean;
    checking?: boolean;
}>(), { size: 'md', checking: undefined });
const emit = defineEmits<{
    updated: [plugin: ShopPlugin];
    /** Something outside this button changed, so the caller should load the plugin again. */
    refresh: [];
}>();

const session = useSessionContext();
const changes = useShopChanges();
const mutationVersion = useShopMutationVersion();
const sessionVersion = useShopSessionVersion();
const userId = computed(() => session.data.value?.session?.user?.id);
const workspaceId = computed(() => session.data.value?.session?.workspace?.id ?? null);
const findPluginPane = usePluginPaneLookup();
const closeDashboard = inject<() => void>('or3:dashboard:close', () => {});
const qualifiedBrowser = ref(true);
onMounted(() => { qualifiedBrowser.value = browserEngineQualified(detectBrowserEngine()); });
const browserSupported = computed(() => !props.plugin.portableClient || qualifiedBrowser.value);

const root = useTemplateRef<HTMLElement>('root');
const busy = ref(false);
const refreshing = ref(false);
let refreshTimeout: ReturnType<typeof setTimeout> | undefined;
function finishRefresh(): void {
    clearTimeout(refreshTimeout);
    refreshing.value = false;
}
watch([() => props.plugin, () => props.checking, workspaceId], finishRefresh);
const message = ref('');
const interrupted = ref(false);
const setupOpen = ref(false);
const setupMounted = ref(false);
let setupRevision = 0;
let clearSetupMessage = false;
function releaseSetup() {
    if (setupOpen.value) return;
    setupMounted.value = false;
    if (clearSetupMessage) message.value = '';
    clearSetupMessage = false;
}
let requestId = crypto.randomUUID();
let disposed = false;

/** A repeated press keeps its request id, so a lost answer cannot claim twice. */
watch(() => [props.plugin.pluginId, props.plugin.offerRevision], () => { requestId = crypto.randomUUID(); });
watch([() => props.plugin.pluginId, userId, workspaceId, sessionVersion], () => {
    message.value = '';
    interrupted.value = false;
    setupOpen.value = false;
    setupRevision++;
    releaseSetup();
}, { flush: 'sync' });

const adding = computed(() => props.plugin.action === 'get-free' || props.plugin.action === 'add-to-library');
const blockedByBrowser = computed(() => adding.value && !browserSupported.value);
const waitingForPane = computed(() => props.plugin.action === 'open' && !props.compact &&
    browserSupported.value && (props.plugin.portableClient || props.plugin.permissions.includes('ui.pane.register')) &&
    !findPluginPane(props.plugin.pluginId));
const retryPane = ref(false);
const attempt = ref(0);
onMounted(() => {
    watch([waitingForPane, () => props.plugin.pluginId, workspaceId, userId, attempt], ([waiting], _, cleanup) => {
        retryPane.value = false;
        if (!waiting) return;
        const timer = setTimeout(() => { retryPane.value = true; }, 10_000);
        cleanup(() => clearTimeout(timer));
    }, { immediate: true });
});
function retryStartup() {
    if (!waitingForPane.value || !retryPane.value) return;
    attempt.value++;
    requestWorkspacePluginReconcile();
}
const label = computed(() => {
    if (blockedByBrowser.value) return null;
    // The server knows the plugin is enabled. Only the browser knows if it has a pane.
    if (props.plugin.action === 'open' && !findPluginPane(props.plugin.pluginId)) return null;
    const labels: Partial<Record<ShopAction, string>> = {
        'get-free': 'Get',
        'add-to-library': 'Add to My plugins',
        open: 'Open',
        'turn-on': interrupted.value ? 'Continue setup' : 'Enable',
        'finish-setup': 'Finish setup',
        'cannot-check': 'Try again',
        'update-pending': 'Refresh',
    };
    return labels[props.plugin.action] ?? null;
});
function actionExplanation(plugin: ShopPlugin): string {
    switch (plugin.action) {
        case 'ask-owner': return 'Saved to My plugins. Only a workspace owner can enable it.';
        case 'update-pending': return 'Waiting for the site update. Refresh when it’s installed.';
        case 'needs-approval': return 'An administrator needs to approve this plugin before it can run here.';
        case 'cannot-check': return 'We can’t check access right now.';
        case 'unavailable': {
            switch (plugin.runtimeBlock) {
                case 'workspace-policy': return 'Your workspace’s plugin access rules don’t allow you to run this plugin.';
                case 'dependency': return 'A required plugin is unavailable to you in this workspace.';
                case 'host': return 'This plugin can’t run in this workspace.';
                default: return 'This plugin can’t be added right now.';
            }
        }
        default: return '';
    }
}

const explanation = computed(() => {
    if (message.value) return message.value;
    if (blockedByBrowser.value) return 'This browser can’t run this plugin. Open this site in Safari, Chrome or Edge to add it.';
    if (adding.value) return props.plugin.canManage
        ? 'Saves to My plugins, then starts setup in this workspace.'
        : 'Saves to My plugins. Only a workspace owner can enable it.';
    if (props.plugin.action === 'open' && !label.value && !props.compact) {
        if (!browserSupported.value) return 'This browser can’t run this plugin. Open this site in Safari, Chrome or Edge.';
        if (waitingForPane.value) return retryPane.value ? 'The plugin pane hasn’t started.' : 'Starting the plugin pane…';
        if (props.plugin.permissions.includes('tools.register.client'))
            return 'Manage this tool in Chat settings → Plugins & Connectors.';
        return 'Enabled in this workspace.';
    }
    return actionExplanation(props.plugin);
});

const RESULT_MESSAGES: Record<ShopSetupResult['setup'], string> = {
    enabled: '', // The live pane or chat tool directions take over after setup.
    'needs-setup': 'Saved to My plugins. Finish setup to turn it on.',
    'needs-approval': 'Saved to My plugins. An administrator needs to approve it before it can be turned on.',
    retry: 'Saved to My plugins, but it isn’t on yet. Continue setup to try again.',
    locked: 'Saved to My plugins. You need Cloud access to enable it.',
    'ask-owner': 'Saved to My plugins. Only a workspace owner can enable it.',
};

async function change(step: 'get' | 'enable'): Promise<ShopSetupResult['setup'] | null> {
    const plugin = props.plugin;
    const workspace = workspaceId.value;
    if (!workspace) {
        message.value = 'Your workspace is still loading. Try again in a moment.';
        return null;
    }
    const user = userId.value;
    // Leaving the listing must not cancel setup. Changing account or workspace must.
    const version = sessionVersion.value;
    const sameSession = () => sessionVersion.value === version && workspaceId.value === workspace && userId.value === user;
    const current = () => !disposed && props.plugin.pluginId === plugin.pluginId && sameSession();
    function publish(next: ShopPlugin) {
        mutationVersion.value++;
        changes.emit(next);
        if (current()) emit('updated', next);
    }
    const path = `/api/shop/plugins/${encodeURIComponent(plugin.pluginId)}` as const;
    const headers = { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT };
    let saved = false;
    try {
        if (step === 'get') {
            const { canManage } = await pluginApi($fetch)<{ canManage: boolean }, `/api/shop/plugins/${string}/get`>(`${path}/get`, {
                method: 'POST', headers,
                body: { workspaceId: workspace, offerRevision: plugin.offerRevision, requestId, claimOnly: true },
            });
            if (!sameSession()) return null;
            saved = true;
            if (current()) message.value = canManage ? 'Saved to My plugins. Setting up in this workspace…' : RESULT_MESSAGES['ask-owner'];
            publish({
                ...plugin, canManage, inLibrary: true, owned: plugin.terms?.kind === 'free',
                action: canManage ? 'turn-on' : 'ask-owner',
            });
            if (!canManage) return 'ask-owner';
        }
        const result = await pluginApi($fetch)<ShopSetupResult, `/api/shop/plugins/${string}/enable`>(`${path}/enable`, {
            method: 'POST', headers, body: { workspaceId: workspace },
        });
        if (!sameSession()) return null;
        if (result.setup === 'enabled') requestWorkspacePluginReconcile();
        publish(result.plugin);
        if (!current()) return null;
        interrupted.value = result.setup === 'retry';
        message.value = result.setup === 'enabled' && result.plugin.action !== 'open'
            ? actionExplanation(result.plugin) || 'Saved to My plugins. Check the current access requirements before opening it.'
            : RESULT_MESSAGES[result.setup];
        return result.setup;
    } catch (error) {
        if (!current()) return null;
        const failure = shopError(error);
        interrupted.value = saved || step === 'enable';
        message.value = interrupted.value ? `Saved to My plugins. Setup could not be confirmed. ${failure.message}` : failure.message;
        if (failure.code === 'workspace_changed') void session.refresh();
        if (failure.code) emit('refresh');
        return null;
    }
}

async function open(): Promise<void> {
    const { pluginId, name } = props.plugin;
    if (!findPluginPane(pluginId)) return;
    if (!browserSupported.value) {
        message.value = `This browser can’t run ${name}. Open this site in Safari, Chrome or Edge.`;
        return;
    }
    try {
        if (await openInstalledPluginPane(pluginId)) closeDashboard();
    } catch (error) {
        message.value = error instanceof Error ? error.message : `${name} could not be opened.`;
    }
}

async function run(): Promise<void> {
    if (busy.value) return;
    message.value = '';
    const { action } = props.plugin;
    if (action === 'finish-setup') {
        setupRevision++;
        clearSetupMessage = false;
        setupMounted.value = true;
        setupOpen.value = true;
        return;
    }
    if (action === 'cannot-check' || action === 'update-pending') {
        if (refreshing.value || props.checking) return;
        refreshing.value = true;
        // Callers without a loading prop may fail without replacing the plugin.
        if (props.checking === undefined) refreshTimeout = setTimeout(finishRefresh, 5_000);
        emit('refresh');
        return;
    }
    const hadFocus = root.value?.contains(document.activeElement) ?? false;
    busy.value = true;
    try {
        if (action === 'open') await open();
        else await change(adding.value ? 'get' : 'enable');
    } finally {
        busy.value = false;
    }
    await nextTick();
    // The button is disabled while it works, and may be gone afterwards.
    if (hadFocus && document.activeElement === document.body) {
        (root.value?.querySelector<HTMLElement>('button, a') ?? root.value)?.focus();
    }
}

async function finishSetup(): Promise<void> {
    if (!setupOpen.value || busy.value) return;
    busy.value = true;
    try {
        const revision = setupRevision;
        const outcome = await change('enable');
        if (revision !== setupRevision) return;
        if (outcome === 'needs-setup') message.value = 'Some settings still need to be filled in and saved.';
        else setupOpen.value = false;
    } finally {
        busy.value = false;
    }
}
function closeSetup(): void {
    if (!setupOpen.value) return;
    clearSetupMessage = true;
    setupRevision++;
    setupOpen.value = false;
    emit('refresh');
}

/** Checkout opens in another tab, so check the plan again when the person comes back. */
function onReturn(): void {
    if (document.visibilityState !== 'visible') return;
    document.removeEventListener('visibilitychange', onReturn);
    emit('refresh');
}
const watchReturn = () => document.addEventListener('visibilitychange', onReturn);
onBeforeUnmount(() => {
    disposed = true;
    clearTimeout(refreshTimeout);
    document.removeEventListener('visibilitychange', onReturn);
});
</script>

<template>
    <div ref="root" tabindex="-1" class="flex min-w-0 flex-col gap-2 outline-none" :class="block ? 'items-stretch' : 'items-start'" data-testid="shop-action">
        <UButton v-if="plugin.action === 'upgrade'" to="/billing" target="_blank" :size="size" :block="block" :aria-label="`Upgrade to use ${plugin.name} (opens in a new tab)`" @click="watchReturn">
            Upgrade
        </UButton>
        <UButton v-else-if="label" :size="size" :block="block" :loading="busy || ((plugin.action === 'cannot-check' || plugin.action === 'update-pending') && (checking || refreshing))" :color="plugin.action === 'cannot-check' ? 'neutral' : 'primary'" :aria-label="`${label}: ${plugin.name}`" @click="run">
            {{ label }}
        </UButton>
        <UButton v-else-if="waitingForPane && retryPane" :size="size" :block="block" color="neutral" @click="retryStartup">
            Try again
        </UButton>
        <p role="status" class="text-sm text-(--ui-text-muted) empty:hidden wrap-anywhere" data-testid="shop-action-message">{{ explanation }}</p>

        <AppModal :open="setupOpen" @after:leave="releaseSetup" :title="`Set up ${plugin.name}`" size="md" @update:open="!$event && closeSetup()">
            <Suspense v-if="setupMounted">
                <PluginSetupPage :plugin-id="plugin.pluginId" embedded shop-setup />
                <template #fallback>
                    <p class="or3-loading-delay text-sm text-(--ui-text-muted)" role="status">Loading setup…</p>
                </template>
            </Suspense>
            <p class="text-sm text-(--ui-text-muted)">Save your settings before enabling the plugin.</p>
            <p v-if="message" role="alert" class="text-sm">{{ message }}</p>
            <template #footer>
                <UButton color="neutral" variant="ghost" @click="closeSetup">Finish later</UButton>
                <UButton :loading="busy" @click="finishSetup">Enable</UButton>
            </template>
        </AppModal>
    </div>
</template>
