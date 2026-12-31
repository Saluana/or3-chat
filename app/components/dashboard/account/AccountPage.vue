<template>
    <div id="dashboard-account" class="dashboard-page-frame text-sm">
        <p v-if="!accountId" class="text-muted" role="status">
            {{ session.pending.value ? 'Checking your account…' : 'Sign in to view your account.' }}
        </p>
        <div v-else-if="step" id="dashboard-account-deletion">
            <AccountDeletion
                :key="accountId"
                ref="deletion"
                :account-id="accountId"
                :disabled="disabled"
                :notify-signed-out="notifyOtherTabsAuthSessionChanged"
                :open-backup="backup ? openBackup : undefined"
                @cancel="cancel"
                @step="step = $event"
            />
        </div>
        <template v-else>
            <div class="flex min-w-0 items-center gap-4 py-2">
                <span class="account-avatar" aria-hidden="true">
                    <bdi v-if="initials">{{ initials }}</bdi>
                    <AppIcon v-else icon-token="sidebar.user" class="size-6" />
                </span>
                <div class="min-w-0 [overflow-wrap:anywhere]">
                    <p class="text-base font-semibold"><bdi>{{ name || email || 'Signed in' }}</bdi></p>
                    <p v-if="name && email && name !== email" class="text-muted"><bdi>{{ email }}</bdi></p>
                </div>
            </div>
            <div v-if="billing || backup || canManageMac" class="dashboard-list">
                <DashboardListRow
                    v-if="canManageMac"
                    icon-token="glyph.laptop"
                    label="Remote access"
                    description="Manage the Mac connected to this account"
                    @click="manageMac"
                />
                <DashboardListRow
                    v-if="billing"
                    id="dashboard-account-billing-row"
                    icon-token="glyph.credit-card"
                    label="Billing"
                    description="Manage your plan and payments"
                    @click="openPage('hosted-billing', 'plan')"
                />
                <DashboardListRow
                    v-if="backup"
                    id="dashboard-account-backup-row"
                    icon-token="dashboard.workspaces.backup"
                    label="Backup &amp; Restore"
                    description="Export or restore workspace data"
                    @click="openBackup"
                />
            </div>
            <div v-if="available" class="dashboard-list">
                <DashboardListRow
                    id="dashboard-account-delete-row"
                    icon-token="ui.trash"
                    label="Delete account"
                    danger
                    :disabled="disabled"
                    @click="step = 'review'"
                />
            </div>
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRuntimeConfig } from 'nuxt/app';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useOfflineWorkspace } from '~/composables/auth/offline-workspace';
import { useWorkspaceManagerSession } from '~/composables/workspace/useWorkspaceManagerSession';
import { listDashboardPluginPages, useDashboardNavigation } from '~/composables/dashboard/useDashboardPlugins';
import { DASHBOARD_SUBPAGE_KEY } from '~/core/dashboard/dashboard-navigation-types';
import { projectProfileItems } from '~/core/workspace-profiles';
import AppIcon from '~/components/ui/AppIcon.vue';
import DashboardListRow from '../DashboardListRow.vue';
import AccountDeletion from './AccountDeletion.vue';

const config = useRuntimeConfig().public;
const canManageMac = !!config.remoteAccessOrigin && config.authProvider !== 'mac-remote';
function manageMac() {
    if (location.origin === config.remoteAccessOrigin) location.assign('/remote-access/manage');
}
const session = useSessionContext();
const offline = useOfflineWorkspace();
const { notifyOtherTabsAuthSessionChanged } = useWorkspaceManagerSession(session);
const { dashboardItems, openPage } = useDashboardNavigation();
const visible = computed(() => projectProfileItems('dashboard', dashboardItems.value));
const hasPage = (id: string, page: string) =>
    visible.value.some(item => item.id === id) && listDashboardPluginPages(id).some(item => item.id === page);
const billing = computed(() => hasPage('hosted-billing', 'plan'));
const backup = computed(() => hasPage('workspaces', 'backup'));
function openBackup() {
    if (backup.value) void openPage('workspaces', 'backup');
}
const user = computed(() => {
    const current = session.data.value?.session;
    return config.ssrAuthEnabled && current?.authenticated ? current.user : undefined;
});
const accountId = computed(() => user.value?.id);
const name = computed(() => user.value?.displayName?.trim());
const email = computed(() => user.value?.email?.trim());
const initials = computed(() => {
    const parts = (name.value || email.value || '').split(/\s+/);
    return [parts[0], parts.length > 1 ? parts.at(-1) : '']
        .map(part => Array.from(part ?? '')[0]).join('').toUpperCase();
});
const disabled = computed(() => !accountId.value || session.pending.value || !!session.error.value || !!offline.value);
const available = ref(false);
const deletion = ref<{ back: () => void }>();
const step = ref<'review' | 'confirm' | null>(null);
const subpage = inject(DASHBOARD_SUBPAGE_KEY, null);
function back() {
    deletion.value?.back();
}
function cancel() {
    step.value = null;
    void nextTick(() => document.getElementById('dashboard-account-delete-row')?.focus({ preventScroll: true }));
}
function clearHeader() {
    if (subpage?.value?.back === back) subpage.value = null;
}
onBeforeUnmount(clearHeader);
watch(step, current => {
    if (!current || !subpage) return clearHeader();
    subpage.value = {
        title: current === 'confirm' ? 'Confirm deletion' : 'Delete account',
        ...(current === 'confirm' ? { backLabel: 'Delete account' } : {}),
        backOnEscape: true,
        back,
    };
}, { flush: 'sync' });

watch(accountId, async (id, _previous, onCleanup) => {
    step.value = null;
    available.value = false;
    if (!id || config.authProvider === 'mac-remote' || typeof window === 'undefined') return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    try {
        const result = await $fetch('/api/account/deletion/availability', { retry: 0, signal: controller.signal });
        if (!controller.signal.aborted && id === accountId.value) {
            available.value = !!result && typeof result === 'object' && 'enabled' in result && result.enabled === true;
        }
    } catch { /* Hosts without self-service deletion omit the action. */ }
}, { immediate: true, flush: 'sync' });
</script>

<style scoped>
.account-avatar {
    display: grid;
    place-items: center;
    flex: none;
    width: 3.25rem;
    aspect-ratio: 1;
    border-radius: 50%;
    background: color-mix(in srgb, var(--md-primary) 12%, var(--md-surface));
    color: var(--md-on-surface);
    font-size: 1.125rem;
    font-weight: 600;
}
#dashboard-account-delete-row {
    min-height: 60px;
    padding-block: 10px;
}
#dashboard-account-delete-row:enabled,
#dashboard-account-delete-row:enabled :deep(.dashboard-list-icon) {
    color: color-mix(in srgb, var(--md-error) 75%, var(--md-on-surface));
}
</style>
