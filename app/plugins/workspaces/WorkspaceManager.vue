<template>
    <div class="p-6 space-y-6">
        <header class="space-y-1">
            <h2 class="text-lg font-semibold">Workspaces</h2>
            <p class="text-sm opacity-70">
                Select the active workspace or update its details.
            </p>
        </header>

        <section class="section-card space-y-4">
            <div class="flex items-center justify-between gap-3">
                <h3 class="text-sm font-semibold">Create workspace</h3>
                <UButton
                    size="sm"
                    variant="outline"
                    class="whitespace-nowrap shrink-0"
                    :loading="action?.kind === 'create'"
                    :disabled="busy || !createName.trim()"
                    type="submit"
                    form="workspace-create-form"
                >
                    Create
                </UButton>
            </div>
            <form id="workspace-create-form" class="flex flex-col gap-3" @submit.prevent="createWorkspace">
                <UInput
                    v-model="createName"
                    placeholder="Workspace name"
                    aria-label="Workspace name"
                    class="w-full"
                />
                <UTextarea
                    v-model="createDescription"
                    placeholder="Workspace description (optional)"
                    aria-label="Workspace description"
                    :rows="2"
                    autoresize
                    class="w-full"
                />
                <div class="flex flex-col gap-1">
                    <span class="text-xs font-semibold">On sign out</span>
                    <USelectMenu
                        v-model="createLogoutPolicy"
                        :items="logoutPolicyItems"
                        :value-key="'value'"
                        :label-key="'label'"
                        size="sm"
                        class="w-full"
                        v-bind="logoutPolicySelectProps"
                        :aria-label="`On sign out: ${formatLogoutPolicy(createLogoutPolicy)}`"
                    />
                    <p class="text-[11px] opacity-70">
                        {{ logoutPolicyHint(createLogoutPolicy) }}
                    </p>
                </div>
            </form>
            <div class="flex flex-wrap items-center justify-between gap-3 text-xs opacity-70">
                <span>
                    Legacy data: {{ legacyStats.threads }} threads,
                    {{ legacyStats.messages }} messages,
                    {{ legacyStats.projects }} projects
                </span>
                <UButton
                    size="sm"
                    variant="outline"
                    class="whitespace-nowrap shrink-0"
                    :loading="action?.kind === 'import'"
                    :disabled="busy || !legacyHasData || !importDestination"
                    @click="importLocalData"
                >
                    Import local data
                </UButton>
            </div>
            <p v-if="legacyHasData && !importDestination && !isPending" class="text-xs opacity-70">
                Choose a workspace you can edit before importing local data.
            </p>
        </section>

        <section class="section-card space-y-4">
            <div class="flex items-center justify-between">
                <h3 class="text-sm font-semibold">Your workspaces</h3>
                <span v-if="isPending" class="or3-loading-delay text-xs opacity-60">Loading…</span>
            </div>

            <div v-if="listError" class="flex flex-wrap items-center justify-between gap-2 text-sm" role="status">
                <span>{{ listError }}</span>
                <UButton size="sm" variant="outline" :disabled="busy" @click="fetchWorkspaces()">Retry</UButton>
            </div>
            <div v-else-if="!isPending && !workspaces.length" class="text-sm opacity-70">
                No workspaces yet. Create one to get started.
            </div>

            <div v-if="workspaces.length" class="space-y-3" :inert="isPending" :aria-busy="isPending">
                <div
                    v-for="workspace in workspaces"
                    :key="workspace.id"
                    class="rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[var(--md-outline-variant)] p-4 space-y-3"
                >
                    <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                        <div class="min-w-0 flex-1 space-y-1 pr-2">
                            <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <h4 class="min-w-0 max-w-full line-clamp-2 text-sm font-semibold wrap-anywhere" :title="workspace.name">
                                    {{ workspace.name }}
                                </h4>
                                <span
                                    v-if="workspace.isActive"
                                    class="text-[10px] uppercase tracking-wide px-2 py-0.5 rounded-full bg-[var(--md-surface-container-high)] shrink-0"
                                >
                                    Active
                                </span>
                            </div>
                            <p class="max-w-full line-clamp-2 text-xs opacity-70 wrap-anywhere" :title="workspace.description || ''">
                                {{ workspace.description || 'No description yet.' }}
                            </p>
                            <p class="text-[11px] opacity-60">
                                Role: {{ workspace.role }}
                            </p>
                            <p class="text-[11px] opacity-60">
                                On sign out:
                                <span class="font-medium">
                                    {{ formatLogoutPolicy(workspacePolicies[workspace.id]) }}
                                </span>
                            </p>
                        </div>
                        <div class="w-full sm:w-auto flex flex-wrap gap-2 justify-end sm:justify-start pt-2 sm:pt-0">
                            <UButton
                                size="sm"
                                class="whitespace-nowrap shrink-0"
                                :variant="workspace.isActive ? 'solid' : 'outline'"
                                :loading="action?.kind === 'select' && action.id === workspace.id"
                                :disabled="busy || workspace.isActive"
                                @click="selectWorkspace(workspace)"
                            >
                                {{ workspace.isActive ? 'Active' : 'Select' }}
                            </UButton>
                            <UButton
                                size="sm"
                                class="whitespace-nowrap shrink-0"
                                variant="outline"
                                :disabled="busy || editingWorkspaceId === workspace.id"
                                @click="startEdit(workspace)"
                            >
                                Edit
                            </UButton>
                            <UButton
                                size="sm"
                                class="whitespace-nowrap shrink-0"
                                variant="outline"
                                color="error"
                                :loading="action?.kind === 'delete' && action.id === workspace.id"
                                :disabled="busy"
                                @click="deleteWorkspace(workspace)"
                            >
                                Delete
                            </UButton>
                        </div>
                    </div>

                    <form v-if="editingWorkspaceId === workspace.id" class="flex flex-col gap-3" @submit.prevent="saveEdit(workspace)">
                        <UInput v-model="editName" placeholder="Workspace name" aria-label="Workspace name" class="w-full" />
                        <UTextarea
                            v-model="editDescription"
                            placeholder="Workspace description (optional)"
                            aria-label="Workspace description"
                            :rows="2"
                            autoresize
                            class="w-full"
                        />
                        <div class="flex flex-col gap-1">
                            <span class="text-xs font-semibold">On sign out</span>
                            <USelectMenu
                                v-model="editLogoutPolicy"
                                :items="logoutPolicyItems"
                                :value-key="'value'"
                                :label-key="'label'"
                                size="sm"
                                class="w-full"
                                v-bind="logoutPolicySelectProps"
                                :aria-label="`On sign out: ${formatLogoutPolicy(editLogoutPolicy)}`"
                            />
                            <p class="text-[11px] opacity-70">
                                {{ logoutPolicyHint(editLogoutPolicy) }}
                            </p>
                        </div>
                        <div class="flex gap-2">
                            <UButton
                                size="sm"
                                class="whitespace-nowrap shrink-0"
                                :loading="action?.kind === 'edit'"
                                :disabled="busy || !editName.trim()"
                                type="submit"
                            >
                                Save
                            </UButton>
                            <UButton
                                size="sm"
                                class="whitespace-nowrap shrink-0"
                                variant="outline"
                                type="button"
                                @click="cancelEdit"
                            >
                                Cancel
                            </UButton>
                        </div>
                    </form>
                </div>
            </div>
        </section>
    </div>
</template>

<script setup lang="ts">
import { presentError } from '~~/shared/errors';
import { computed, onMounted, ref, watch } from 'vue';
import { useWorkspaceApi } from '~/core/workspace/composables';
import type { WorkspaceSummary } from '~/core/workspace/types';
import { getDefaultDb } from '~/db/client';
import { getKvByName, setKvByName } from '~/db/kv';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { workspaceSwitchWarning } from '~/composables/workspace/useWorkspaceManager';
import { useWorkspaceManagerSession } from '~/composables/workspace/useWorkspaceManagerSession';
import { useWorkspaceManagerCache } from '~/composables/workspace/useWorkspaceManagerCache';
import { useWorkspaceLegacyImport } from '~/composables/workspace/useWorkspaceLegacyImport';
import type { WorkspaceLogoutPolicy as LogoutPolicy } from '~/utils/workspace-db-logout';

const toast = useToast();
const baseDb = getDefaultDb();
const cacheKey = 'workspace.manager.cache';
const logoutPolicyPrefix = 'workspace.logout.policy.';
const config = useRuntimeConfig().public;
const defaultLogoutPolicy = config.ssrAuthEnabled && config.clearWorkspaceOnLogout === true ? 'clear' : 'keep';

const workspaceApi = useWorkspaceApi() as ReturnType<typeof useWorkspaceApi> & {
    forAccount?: (owner: string) => ReturnType<typeof useWorkspaceApi>;
};
function accountApi(current: ReturnType<typeof captureAccount>) {
    if (!current() || !current.owner) throw new Error('Workspace session changed');
    return workspaceApi.forAccount?.(current.owner) ?? workspaceApi;
}
const isPending = ref(true);
const listError = ref('');

const createName = ref('');
const createDescription = ref('');
const action = ref<{ kind: 'create' | 'edit' | 'import' } | { kind: 'select' | 'delete'; id: string } | null>(null);
const createLogoutPolicy = ref<LogoutPolicy>(defaultLogoutPolicy);
const editLogoutPolicy = ref<LogoutPolicy>(defaultLogoutPolicy);
const workspacePolicies = ref<Record<string, LogoutPolicy>>({});
const logoutPolicyItems: Array<{ label: string; value: LogoutPolicy }> = [
    { label: 'Keep on this device', value: 'keep' },
    { label: 'Clear from this device', value: 'clear' },
];

const logoutPolicySelectProps = computed(() => {
    const overrides = useThemeOverrides({
        component: 'selectmenu',
        context: 'dashboard',
        identifier: 'dashboard.workspace.logout-policy',
        isNuxtUI: true,
    });
    const overrideValue: Record<string, unknown> = overrides.value || {};
    const mergedClass = ['w-full', overrideValue.class || '']
        .filter(Boolean)
        .join(' ');
    return {
        ...overrideValue,
        class: mergedClass,
    };
});

const sessionContext = useSessionContext();
const {
    changeActiveWorkspace,
    refreshSessionAfterWorkspaceRemoval,
    publishCurrentActiveWorkspaceRevision,
    notifyOtherTabsAuthSessionChanged,
} = useWorkspaceManagerSession(sessionContext);

const accountId = computed(() => {
    const session = sessionContext.data.value?.session;
    return session?.authenticated ? session.user?.id ?? null : null;
});
const { workspaces, captureAccount, loadCache, saveCache } =
    useWorkspaceManagerCache(baseDb, cacheKey, accountId);
const { destination, legacyStats, legacyHasData, loadLegacyStats, importLocalData: runLegacyImport } =
    useWorkspaceLegacyImport(baseDb, sessionContext.data);
const busy = computed(() => !accountId.value || isPending.value || !!action.value);
const importDestination = computed(() => {
    const target = destination.value;
    return target && workspaces.value.some(item => item.id === target.id) ? target : null;
});

async function importLocalData() {
    const target = importDestination.value;
    if (busy.value || !target || !legacyHasData.value) return;
    if (!window.confirm(`Copy local data into "${target.name}"? Your local originals will stay on this device.`)) return;

    const current = captureAccount();
    action.value = { kind: 'import' };
    try {
        await runLegacyImport(target, current);
        if (!current()) return;
        toast.add({ title: 'Import complete', description: `Local data copied into "${target.name}".` });
    } catch (error) {
        if (!current()) return;
        toast.add({
            title: 'Import failed',
            description: presentError(error, { source: 'session', fallbackMessage: 'Check the active workspace and try importing again.' }).message,
            color: 'error',
        });
    } finally {
        if (current()) action.value = null;
    }
}

async function fetchWorkspaces(removedId?: string, current = captureAccount(), cache?: Promise<void>) {
    if (!current()) return;
    isPending.value = true;
    listError.value = '';
    try {
        const list = await accountApi(current).list();
        if (!current()) return;
        await saveCache(removedId ? list.filter(item => item.id !== removedId) : list, current.owner);
    } catch {
        // Only a failing server read needs to wait for the fallback list.
        await cache;
        if (!current()) return;
        listError.value = workspaces.value.length
            ? 'Could not refresh workspaces. The list may be out of date.'
            : 'Could not load your workspaces.';
    }
    // Cached rows also need their real sign-out policies when the network fails.
    if (!current()) return;
    try {
        await loadWorkspacePolicies(workspaces.value);
    } catch {
        if (current()) listError.value ||= 'Could not load sign-out settings on this device.';
    } finally {
        if (current()) isPending.value = false;
    }
}

onMounted(() => {
    void loadLegacyStats();
    watch(accountId, async owner => {
        cancelEdit();
        createName.value = createDescription.value = '';
        createLogoutPolicy.value = defaultLogoutPolicy;
        workspacePolicies.value = {};
        action.value = null;
        isPending.value = true;
        listError.value = '';
        if (!owner) return;
        const current = captureAccount();
        // saveCache advances the cache revision, discarding a late device read.
        await fetchWorkspaces(undefined, current, loadCache());
    }, { immediate: true, flush: 'sync' });
});

const editingWorkspaceId = ref<string | null>(null);
const editName = ref('');
const editDescription = ref('');

function startEdit(workspace: WorkspaceSummary) {
    editingWorkspaceId.value = workspace.id;
    editName.value = workspace.name;
    editDescription.value = workspace.description ?? '';
    editLogoutPolicy.value = workspacePolicies.value[workspace.id] ?? defaultLogoutPolicy;
}

function cancelEdit() {
    editingWorkspaceId.value = null;
    editName.value = '';
    editDescription.value = '';
}

function formatLogoutPolicy(policy: LogoutPolicy | undefined) {
    return (policy ?? defaultLogoutPolicy) === 'clear' ? 'Clear from this device' : 'Keep on this device';
}

function logoutPolicyHint(policy: LogoutPolicy) {
    return policy === 'clear'
        ? 'Sign-out clears this browser’s copy if only your account uses it, including unsynced work and local drafts.'
        : 'Workspace data stays in this browser after sign-out.';
}

async function loadWorkspacePolicies(list: WorkspaceSummary[]) {
    const current = captureAccount();
    const entries = await Promise.all(
        list.map(async (workspace) => {
            const res = await getKvByName(`${logoutPolicyPrefix}${workspace.id}`, baseDb);
            const value = res?.value === 'clear' || res?.value === 'keep' ? res.value : defaultLogoutPolicy;
            return [workspace.id, value] as const;
        })
    );
    if (current()) workspacePolicies.value = Object.fromEntries(entries);
}

async function saveWorkspacePolicy(workspaceId: string, policy: LogoutPolicy) {
    const current = captureAccount();
    await setKvByName(`${logoutPolicyPrefix}${workspaceId}`, policy, baseDb, { isValid: current });
    if (!current()) return;
    workspacePolicies.value = { ...workspacePolicies.value, [workspaceId]: policy };
}

async function canLeaveWorkspace(current: () => boolean) {
    const warning = await workspaceSwitchWarning();
    if (!current()) return false;
    if (!warning) return true;
    toast.add({ title: 'Workspace still open', description: warning, color: 'warning' });
    return false;
}

function showRefreshWarning(change: string) {
    toast.add({
        title: change,
        description: 'The server saved this change. Reload to refresh your workspace and check its settings.',
        color: 'warning',
        duration: 0,
        actions: [{ label: 'Reload', onClick: () => reloadNuxtApp({ ttl: 500 }) }],
    });
}

function createWorkspace() {
    if (!createName.value.trim()) return;
    return activateWorkspace();
}

function selectWorkspace(workspace: WorkspaceSummary) {
    if (workspace.isActive) return;
    return activateWorkspace(workspace);
}

/** Both paths must honor draft safety, cross-tab arbitration and confirmed server writes. */
async function activateWorkspace(existing?: WorkspaceSummary) {
    if (busy.value) return;
    const current = captureAccount();
    action.value = existing ? { kind: 'select', id: existing.id } : { kind: 'create' };
    let savedChange = '';
    try {
        if (!await canLeaveWorkspace(current)) return;
        let target = existing;
        if (!target) {
            const details = { name: createName.value.trim(), description: createDescription.value.trim() || null };
            const policy = createLogoutPolicy.value;
            const { id } = await accountApi(current).create(details);
            if (!current()) return;
            savedChange = 'Workspace created';
            target = { ...details, id, role: 'owner', createdAt: Date.now() };
            await saveWorkspacePolicy(id, policy);
            if (!current()) return;
        }
        const { committed } = await changeActiveWorkspace(target.id, async id => {
            if (!current()) throw new Error('The active account changed.');
            await accountApi(current).setActive({ id });
            savedChange ||= 'Active workspace changed';
        });
        if (!current()) return;
        if (committed) {
            const list = existing ? workspaces.value : [...workspaces.value, target];
            const activeId = target.id;
            await saveCache(list.map(item => ({ ...item, isActive: item.id === activeId })));
            if (!current()) return;
            if (!existing) toast.add({ title: 'Workspace created', description: 'Switching to new workspace…' });
        } else {
            toast.add({
                title: 'Workspace switch superseded',
                description: 'A newer workspace selection from another tab was kept.',
            });
        }
        // Full reload ensures clean Dexie DB binding and sync engine restart.
        reloadNuxtApp({ ttl: 500 });
    } catch (error) {
        if (!current()) return;
        if (savedChange) return showRefreshWarning(savedChange);
        toast.add({
            title: existing ? 'Failed to switch workspace' : 'Failed to create workspace',
            description: presentError(error, { source: 'session', fallbackMessage: 'The workspace operation could not be completed.' }).message,
            color: 'error',
        });
    } finally {
        if (current()) action.value = null;
    }
}

async function saveEdit(workspace: WorkspaceSummary) {
    if (busy.value || !editName.value.trim()) return;
    const current = captureAccount();
    action.value = { kind: 'edit' };
    const details = { id: workspace.id, name: editName.value.trim(), description: editDescription.value.trim() || null };
    const policy = editLogoutPolicy.value;
    let updated = false;
    try {
        await accountApi(current).update(details);
        if (!current()) return;
        updated = true;
        await saveCache(workspaces.value.map(item => item.id === workspace.id ? { ...item, ...details } : item));
        if (!current()) return;
        await saveWorkspacePolicy(workspace.id, policy);
        if (!current()) return;
        editingWorkspaceId.value = null;
        toast.add({ title: 'Workspace updated', description: 'Changes saved.' });
    } catch (error) {
        if (!current()) return;
        if (updated) return showRefreshWarning('Workspace updated');
        toast.add({
            title: 'Failed to update workspace',
            description: presentError(error, { source: 'session', fallbackMessage: 'The workspace operation could not be completed.' }).message,
            color: 'error',
        });
    } finally {
        if (current()) action.value = null;
    }
}

async function deleteWorkspace(workspace: WorkspaceSummary) {
    if (busy.value) return;
    const current = captureAccount();
    const confirmed = window.confirm(
        `Delete "${workspace.name}"? This removes synced data for the workspace.`
    );
    if (!confirmed) return;

    action.value = { kind: 'delete', id: workspace.id };
    let deleted = false;
    try {
        const wasActive =
            workspace.isActive ||
            sessionContext.data.value?.session?.workspace?.id === workspace.id;
        if (wasActive && !await canLeaveWorkspace(current)) return;
        if (!current()) return;
        await accountApi(current).remove({ id: workspace.id });
        if (!current()) return;
        deleted = true;
        // Never re-display a confirmed deletion if subsequent session or list reads fail.
        await saveCache(workspaces.value.filter(item => item.id !== workspace.id));
        if (!current()) return;
        const nextWorkspaceId = await refreshSessionAfterWorkspaceRemoval(workspace.id);
        if (!current()) return;
        await refreshNuxtData('auth-session');
        if (!current()) return;
        publishCurrentActiveWorkspaceRevision();
        notifyOtherTabsAuthSessionChanged();
        await fetchWorkspaces(workspace.id);
        if (!current()) return;
        if (listError.value) return showRefreshWarning('Workspace deleted');

        if (wasActive) {
            toast.add({
                title: 'Workspace deleted',
                description: nextWorkspaceId
                    ? 'Switching to the next available workspace…'
                    : 'Workspace removed.',
            });
            reloadNuxtApp({ ttl: 500 });
            return;
        }

        toast.add({ title: 'Workspace deleted', description: 'Workspace removed.' });
    } catch (error) {
        if (!current()) return;
        if (deleted) return showRefreshWarning('Workspace deleted');
        toast.add({
            title: 'Failed to delete workspace',
            description: presentError(error, { source: 'session', fallbackMessage: 'The workspace operation could not be completed.' }).message,
            color: 'error',
        });
    } finally {
        if (current()) action.value = null;
    }
}
</script>
