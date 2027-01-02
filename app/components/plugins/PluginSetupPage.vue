<script setup lang="ts">
/**
 * Host-rendered setup page for an installed portable plugin.
 *
 * This component is shared by the dashboard Marketplace configure page and the
 * legacy direct setup URL. The server remains the source of truth for the plan,
 * settings, connections and first action.
 */
import { computed, inject, onMounted, ref } from 'vue';
import { pluginApi } from '~/utils/remote-plugin-api';
import { isRemoteAccess } from '~/utils/remote-access';
import PluginSetupPanel from './PluginSetupPanel.vue';
import type { SetupPlan } from '~~/shared/plugins/setup/plan';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { openInstalledPluginPane } from '~/composables/plugins/portable-pane';
import { getPortableClientSource } from '~/composables/plugins/portable-client-runtime';

type SetupPlanResponse = {
    plan: SetupPlan | null;
    status: { status: string; label: string; nextAction?: string; blocked?: boolean };
    firstAction: {
        operationId: string;
        label: string;
        contextKind: 'selected' | 'sample';
        ready: boolean;
        reason?: string;
        reasonCode?: 'setup-incomplete' | 'selection-required';
    };
    problems: readonly string[];
    destinations: readonly {
        id: string;
        hosts: readonly string[];
        methods: readonly string[];
        scopes: readonly string[];
    }[];
    durableConnections: boolean;
    credentialsAvailable: boolean;
    settings: {
        values: Record<string, string | number | boolean>;
        errors: readonly { key: string; message: string }[];
    };
    packageDigest: string | null;
    operationId: string | null;
    setupRevision: number;
    selectionStatus?: string | null;
};

const props = defineProps<{
    readonly pluginId: string;
    /** Dashboard wrappers provide their own plugin heading. */
    readonly embedded?: boolean;
    /** Configure the installed release inside the Shop before it is turned on. */
    readonly shopSetup?: boolean;
}>();
const route = useRoute();
const setupQuery = computed(() => {
    if (props.shopSetup || isRemoteAccess()) return '?slot=current';
    const params = new URLSearchParams();
    if (typeof route.query.version === 'string') params.set('version', route.query.version);
    if (typeof route.query.acquisition === 'string') params.set('operationId', route.query.acquisition);
    if (typeof route.query.workspace === 'string') params.set('workspace', route.query.workspace);
    if (route.query.from === 'installed' && !route.query.acquisition) params.set('slot', 'current');
    const query = params.toString();
    return query ? `?${query}` : '';
});
const currentSlotQuery = computed(() => props.shopSetup || (route.query.from === 'installed' && !route.query.acquisition)
    ? '?slot=current' : '');

const selectedContext = computed(() => {
    const documentId =
        typeof route.query.documentId === 'string' ? route.query.documentId : '';
    const messageId =
        typeof route.query.messageId === 'string' ? route.query.messageId : '';
    return { documentId, messageId };
});

const { data, error, refresh, status } = useFetch<SetupPlanResponse>(
    () => `/api/plugins/${encodeURIComponent(props.pluginId)}/setup-plan${setupQuery.value}`,
    { ...(isRemoteAccess() ? { $fetch: pluginApi($fetch) } : {}), key: () => `plugin-setup-${props.pluginId}${setupQuery.value}` }
);

const currentSetupRevision = computed(() => data.value?.setupRevision ?? 0);
const { listPaneApps } = usePaneApps();
const workspaceApp = computed(() => listPaneApps.value.find(app => app.pluginId === props.pluginId));
const pluginLabel = computed(() => workspaceApp.value?.label || props.pluginId);
const closeDashboard = inject<() => void>('or3:dashboard:close', () => {});
// Trusted workspace apps already expose their interface without a selected
// document. Portable operations keep the server's selection handoff unchanged.
const opensWorkspaceApp = computed(() => Boolean(workspaceApp.value)
    && !getPortableClientSource(props.pluginId)
    && data.value?.plan?.status === 'ready'
    && data.value.selectionStatus !== 'candidate'
    && !data.value.operationId);
const firstAction = computed(() => {
    const action = data.value?.firstAction;
    return action && opensWorkspaceApp.value
        ? { ...action, contextKind: 'workspace' as const, ready: true, reason: undefined }
        : action;
});
const busy = ref(false);
const message = ref<string | null>(null);
const saveState = ref<'idle' | 'saving' | 'saved' | 'error'>('idle');
const fieldErrors = ref<Record<string, string>>({});
const storedConnections = ref(0);

function mutationHeaders(): Record<string, string> {
    return { 'x-or3-plugin-intent': 'plugin' };
}

function captureFieldErrors(payload: unknown): void {
    const errors =
        (payload as { data?: { fieldErrors?: { key: string; message: string }[] } })?.data
            ?.fieldErrors ?? [];
    fieldErrors.value = Object.fromEntries(
        errors.map((fieldError) => [fieldError.key, fieldError.message])
    );
}

async function refreshConnections(): Promise<void> {
    try {
        const result = await pluginApi($fetch)<{ connections: readonly unknown[] }, '/api/plugins/connections'>(
            '/api/plugins/connections'
        );
        storedConnections.value = result.connections.length;
    } catch {
        storedConnections.value = 0;
    }
}

async function saveSettings(
    patch: Record<string, string | number | boolean | null>
): Promise<void> {
    saveState.value = 'saving';
    fieldErrors.value = {};
    try {
        await pluginApi($fetch)<void, `/api/plugins/${string}/setup-values${string}`>(`/api/plugins/${encodeURIComponent(props.pluginId)}/setup-values${currentSlotQuery.value}`, {
            method: 'POST',
            headers: mutationHeaders(),
            body: {
                values: patch,
                operationId: data.value?.operationId ?? null,
                expectedPackageDigest: data.value?.packageDigest ?? null,
                expectedRevision: currentSetupRevision.value,
            },
        });
        saveState.value = 'saved';
        message.value = 'Settings saved.';
        await refresh();
    } catch (caught) {
        saveState.value = 'error';
        captureFieldErrors(caught);
        message.value = 'Settings could not be saved.';
    }
}

async function testConnection(connection: {
    id: string;
    connectionRef?: string;
}): Promise<void> {
    if (!connection.connectionRef) return;
    busy.value = true;
    try {
        const result = await pluginApi($fetch)<{
            status?: string;
            code?: string;
            message?: string;
        }, '/api/plugins/connections/test'>('/api/plugins/connections/test', {
            method: 'POST',
            headers: mutationHeaders(),
            body: {
                ref: connection.connectionRef,
                pluginId: props.pluginId,
                operationId: data.value?.operationId ?? null,
                expectedPackageDigest: data.value?.packageDigest ?? null,
            },
        });
        message.value =
            result.status === 'ok'
                ? 'Connection works.'
                : `Connection test failed (${result.code ?? 'unknown'}).`;
        await refresh();
    } catch (caught) {
        const statusMessage = (caught as { statusMessage?: string })?.statusMessage;
        message.value = statusMessage
            ? `Connection test could not run: ${statusMessage}`
            : 'Connection test could not run.';
    } finally {
        busy.value = false;
    }
}

async function connectConnection(input: {
    slotId: string;
    credential: string;
}): Promise<void> {
    busy.value = true;
    try {
        await pluginApi($fetch)<void, '/api/plugins/connections'>('/api/plugins/connections', {
            method: 'POST',
            headers: mutationHeaders(),
            body: {
                pluginId: props.pluginId,
                slotId: input.slotId,
                credential: input.credential,
                operationId: data.value?.operationId ?? null,
                expectedPackageDigest: data.value?.packageDigest ?? null,
            },
        });
        message.value = 'Credential stored. Test it to finish setup.';
        await Promise.all([refresh(), refreshConnections()]);
    } catch (caught) {
        const statusMessage = (caught as { statusMessage?: string })?.statusMessage;
        message.value = statusMessage
            ? `Credential was not stored: ${statusMessage}`
            : 'Credential was not stored.';
    } finally {
        busy.value = false;
    }
}

async function runFirstAction(): Promise<void> {
    if (busy.value) return;
    busy.value = true;
    try {
        if (opensWorkspaceApp.value) {
            if (await openInstalledPluginPane(props.pluginId)) closeDashboard();
            return;
        }
        const result = await pluginApi($fetch)<{
            status: string;
            handoff?: { label: string; contextKind: string };
            reason?: string;
        }, `/api/plugins/${string}/first-action`>(`/api/plugins/${encodeURIComponent(props.pluginId)}/first-action`, {
            method: 'POST',
            headers: mutationHeaders(),
            body: {
                ...(selectedContext.value.documentId
                    ? { documentId: selectedContext.value.documentId }
                    : {}),
                ...(selectedContext.value.messageId
                    ? { messageId: selectedContext.value.messageId }
                    : {}),
            },
        });
        if (result.status === 'ready') {
            message.value = `${result.handoff?.label ?? 'First action'} is ready on the ${
                result.handoff?.contextKind === 'sample' ? 'package sample' : 'selection'
            }.`;
            return;
        }
        if (result.status === 'pending-activation') {
            message.value =
                result.reason ?? 'Open the plugin first, then run its first action.';
            return;
        }
        message.value =
            result.status === 'needs-selection'
                ? 'Select a document or message in OR3, then open this plugin from there.'
                : 'Finish setup before running the first action.';
    } catch (caught) {
        const statusMessage = (caught as { statusMessage?: string })?.statusMessage;
        message.value = statusMessage ?? 'The first action could not be started.';
    } finally {
        busy.value = false;
    }
}

onMounted(() => {
    void refreshConnections();
});
</script>

<template>
    <div class="mx-auto flex max-w-3xl flex-col gap-4 p-4">
        <div v-if="!props.embedded">
            <h1 class="text-xl font-semibold">{{ pluginLabel }}</h1>
            <p class="text-sm opacity-70">
                Setup is generated by OR3 from the plugin's signed declaration.
            </p>
        </div>

        <div
            v-if="error"
            class="rounded border border-[var(--md-outline-variant)] p-3 text-sm"
            role="alert"
        >
            {{ error.statusCode === 409
                ? (shopSetup
                    ? 'This plugin was updated. Close and reopen setup to try again.'
                    : 'This setup link is stale. Open the plugin again to set up the current version.')
                : "This plugin's setup information is unavailable." }}
        </div>

        <div v-else-if="!data && (status === 'idle' || status === 'pending')" role="status" class="or3-loading-delay space-y-4">
            <span class="sr-only">Loading plugin setup…</span>
            <USkeleton class="h-6 w-1/2" />
            <USkeleton v-for="i in 3" :key="i" class="h-16" />
        </div>

        <PluginSetupPanel
            v-else-if="data?.plan"
            :plugin-id="props.pluginId"
            :plan="data.plan"
            :status="data.status"
            :first-action="shopSetup ? undefined : firstAction"
            :busy="busy"
            :durable-connections="data.durableConnections"
            :credentials-available="data.credentialsAvailable"
            :settings="data.settings"
            :save-state="saveState"
            :field-errors="fieldErrors"
            :stored-connections="storedConnections"
            @save-settings="saveSettings"
            @test-connection="testConnection"
            @connect-connection="connectConnection"
            @run-first-action="runFirstAction"
        />

        <p v-else class="text-sm">
            No setup is available for this plugin on this deployment.
        </p>

        <div
            v-if="!shopSetup && data && !opensWorkspaceApp && !data.firstAction.ready && data.firstAction.reasonCode === 'selection-required'"
            class="text-xs opacity-70"
            role="note"
        >
            Select text in a document or a message, then open this plugin from its
            selection actions. Configuration is saved separately from that selection.
        </div>

        <ul v-if="data?.problems?.length" class="text-xs opacity-70">
            <li v-for="problem in data.problems" :key="problem">{{ problem }}</li>
        </ul>

        <p v-if="busy" class="text-xs opacity-70" role="status">Working…</p>
        <p v-if="message" class="text-xs" role="status">{{ message }}</p>
    </div>
</template>
