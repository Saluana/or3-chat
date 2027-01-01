<script setup lang="ts">
/** The Mac app's own settings. The shell keeps them. A switch moves with the press, and back if the shell says no. */
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { DesktopSettings, DesktopSettingsChange, LocalServerAction } from '../../../packages/agent-link/src/contract';
import { refocus } from '~/components/agents/link/refocus';
import { useIcon } from '~/composables/useIcon';
import { desktopBridge, screenRoute } from './shell';
import { useServer } from './useServer';
import { useRemoteServer } from './useRemoteServer';
import DesktopRemoteAccess from './DesktopRemoteAccess.vue';
import DashboardListRow from '~/components/dashboard/DashboardListRow.vue';

const emit = defineEmits<{ forgotten: [] }>();
const bridge = desktopBridge();
const ids = useId();
const settings = ref<DesktopSettings>();
const error = ref('');
const router = useRouter();
const server = useServer();
const { host, inUse, doing, problem, status } = server;
const managed = computed(() => inUse.value && status.value?.managedLocal && !!bridge?.manageLocalServer);
const running = computed(() => !status.value?.localStopped && !status.value?.problem);
const remote = useRemoteServer(computed(() => !!managed.value && running.value));
const { open: remoteOpen, supported: remoteSupported, summary: remoteSummary, ready: remoteReady,
    pending: remotePending } = remote;
const copyIcon = useIcon('ui.copy');
const checkIcon = useIcon('ui.check');
const externalIcon = useIcon('ui.open-external');
const copied = ref<'local' | 'remote'>();
const copyFailure = ref('');
const remoteCopied = computed(() => copied.value === 'remote');
const localCopied = computed(() => copied.value === 'local');
let copyTimer: ReturnType<typeof setTimeout> | undefined;
function clearCopy() {
    clearTimeout(copyTimer);
    copied.value = undefined;
    copyFailure.value = '';
    remote.clearCopyFailure();
}
function confirmCopy(address: 'local' | 'remote') {
    copied.value = address;
    copyTimer = setTimeout(clearCopy, 2000);
}
async function copyRemote() {
    if (busy.value) return;
    clearCopy();
    const next = await remote.act('copy');
    if (next && !next.problem && remoteReady.value) confirmCopy('remote');
}
onBeforeUnmount(clearCopy);
watch(remoteSupported, clearCopy);
const disclosureIcon = useIcon('ui.chevron.right');
const expanded = ref(false);
function collapse(event: KeyboardEvent) {
    if (!expanded.value || event.defaultPrevented) return;
    event.stopPropagation();
    event.preventDefault();
    expanded.value = false;
    section.value?.querySelector<HTMLElement>('[data-server-actions]')?.focus();
}
const localActions = [
    { action: 'admin', label: 'Admin dashboard', hint: 'Manage users and server settings' },
    { action: 'credentials', label: 'Account credentials', hint: 'View original owner and admin logins' },
    { action: 'backup', label: 'Back up', hint: 'Briefly pauses for an encrypted backup' },
    { action: 'restore', label: 'Restore', hint: 'Requires this installation and its Keychain' },
    { action: 'restart', label: 'Restart', hint: 'Reopens this workspace automatically' },
    { action: 'stop', label: 'Stop server', hint: 'Start again here or reopen OR3' },
] as const;
const visibleActions = computed(() => running.value ? localActions
    : localActions.filter(item => item.action === 'backup' || item.action === 'restore'));
const pending = ref<LocalServerAction>();
const busy = computed(() => !!pending.value || !!doing.value || !!remotePending.value);
const notice = ref('');
const failure = ref('');
async function manage(action: LocalServerAction) {
    if (!managed.value || !bridge?.manageLocalServer || busy.value) return;
    clearCopy();
    pending.value = action;
    const report = action === 'copy' ? copyFailure : failure;
    if (action !== 'copy') notice.value = failure.value = '';
    try {
        const result = await bridge.manageLocalServer(action);
        if (result === 'cancelled') return;
        if (result === 'rolled-back') report.value = 'Restore failed. Your previous server data is back in place.';
        else if (result === 'restore-restart') report.value = 'Backup restored. Restart OR3 to finish opening your workspace.';
        else if (result !== 'ok') report.value = action === 'backup' ? 'Couldn’t save the backup. Choose a new filename and try again.'
            : action === 'restore' ? 'Couldn’t restore this backup. Check that it belongs to this installation.'
            : action === 'copy' ? 'Couldn’t copy the local URL. Try again.'
            : 'Couldn’t complete that action. Try again.';
        else if (action === 'copy') confirmCopy('local');
        else if (action === 'backup') notice.value = 'Backup saved.';
        else if (action === 'restore') notice.value = 'Backup restored.';
    } catch {
        report.value = 'Couldn’t reach the Mac app. Try again.';
    } finally {
        if (action !== 'copy') await server.refresh();
        pending.value = undefined;
    }
}
async function forget() {
    await server.forget();
    if (!inUse.value) emit('forgotten');
}
const section = ref<HTMLElement>();
function backToActions() {
    remote.close();
    void refocus(section.value, '[data-remote-access]');
}
watch(remoteOpen, open => { if (open) void refocus(section.value, '[data-remote-back]'); });
/** Sign in turns into Cancel, and then into what can be done with the server. */
watch(doing, now => {
    if (now === 'signing-in') void refocus(section.value, '[data-cancel-sign-in]');
    else if (!now) void refocus(section.value, inUse.value ? '[data-switch-server]' : '[data-sign-in]');
});
const switchServer = () => router.push(screenRoute('server'));

const requestingNotifications = ref(false);
const shortcutProblem = ref(false);
const shortcuts = [
    { key: 'option-space', label: '⌥ Space' },
    { key: 'control-shift-space', label: '⌃ ⇧ Space' },
    { key: 'command-option-shift-a', label: '⌘ ⌥ ⇧ A' },
] as const;
function chooseShortcut(event: Event) {
    const value = (event.target as HTMLSelectElement).value;
    const next = shortcuts.find(item => item.key === value);
    if (next) void apply({ quickChatKey: next.key });
}
let asked = 0;
async function apply(change?: DesktopSettingsChange) {
    if (!bridge || requestingNotifications.value) return false;
    requestingNotifications.value = change?.agentNotifications === true;
    if (change?.quickChat !== undefined || change?.quickChatKey) shortcutProblem.value = false;
    error.value = '';
    const mine = ++asked;
    const before = settings.value;
    if (before && change) settings.value = { ...before, ...change };
    try {
        const saved = await bridge.settings(change);
        if (mine === asked) settings.value = saved;
        return true;
    } catch {
        if (asked !== mine) return false;
        const restored = change && await bridge.settings().catch(() => before);
        if (asked === mine) {
            settings.value = restored;
            if (change?.quickChat || change?.quickChatKey) shortcutProblem.value = true;
            else error.value = change?.agentNotifications ? 'Allow OR3 in System Settings → Notifications, then try again.'
                : change ? 'Couldn’t change that. Try again.' : 'Couldn’t read the settings.';
        }
        return false;
    } finally {
        if (asked === mine) requestingNotifications.value = false;
    }
}
onMounted(() => void apply());

function chooseNotifications(event: Event) {
    const value = (event.target as HTMLSelectElement).value;
    if (value === 'never' || value === 'long' || value === 'always') void apply({ replyNotifications: value });
}
const switches = computed(() => [
    { key: 'startAtLogin' as const, icon: 'ui.login' as const, label: 'Start OR3 when you log in' },
    ...(settings.value && settings.value.quickChat === undefined ? [] : [
        { key: 'quickChat' as const, icon: 'sidebar.new_chat' as const, label: 'New agent chat from anywhere',
            hint: settings.value?.quickChatKey ? undefined : 'Press ⌘⌥⇧A in any app' },
    ]),
    { key: 'keepAwake' as const, icon: 'shell.theme.light' as const, label: 'Stay awake while an agent works' },
    {
        key: 'automaticUpdates' as const, icon: 'ui.refresh' as const, label: 'Update automatically',
        hint: settings.value?.updateReady && `Version ${settings.value.updateReady} installs when you restart OR3.`,
    },
    ...(settings.value && settings.value.agentNotifications === undefined ? [] : [
        { key: 'agentNotifications' as const, icon: 'notification.bell' as const, label: 'Agent notifications', hint: 'Get alerts for questions and approval requests.' },
    ]),
    ...(settings.value?.agentNotifications === false || settings.value?.notificationDetails === undefined ? [] : [
        { key: 'notificationDetails' as const, icon: 'notification.message' as const, label: 'Include agent and chat names in notifications' },
    ]),
]);
</script>

<template>
    <div class="flex min-w-0 flex-col gap-5">
        <p v-if="error" role="alert" class="dashboard-list-footnote text-error">
            {{ error }}
            <UButton v-if="!settings" color="neutral" variant="link" class="px-1" @click="apply()">Try again</UButton>
        </p>
        <template v-if="settings || !error">
            <section ref="section" class="dashboard-list-group" :aria-label="remoteOpen ? 'Remote access' : 'Server'" :aria-busy="busy">
                <DesktopRemoteAccess v-if="remoteOpen && remoteSupported" :remote="remote" :busy="busy"
                    :local-copying="pending === 'copy'" :local-copied="localCopied" :remote-copied="remoteCopied"
                    :local-copy-error="copyFailure"
                    @back="backToActions" @copy-local="manage('copy')" @copy-remote="copyRemote" />
                <div v-else class="dashboard-list">
                    <DashboardListRow static class="desktop-settings__server"
                        :icon-token="managed ? 'glyph.laptop' : inUse ? 'external-agent.server' : 'sidebar.user'"
                        :label="managed ? 'Local server' : inUse ? host : 'No account'"
                        :description="managed ? (running ? 'Running' : 'Stopped') + ' · ' + host : undefined">
                        <template #trailing>
                            <div class="desktop-settings__actions">
                                <UButton v-if="doing === 'signing-in'" color="neutral" variant="ghost" data-cancel-sign-in @click="server.cancel()">Cancel</UButton>
                                <template v-else-if="inUse">
                                    <UButton v-if="managed && remoteReady" color="neutral" variant="ghost" :icon="remoteCopied ? checkIcon : copyIcon"
                                        data-copy-remote :loading="remotePending === 'copy'" :disabled="busy" aria-label="Copy remote link" @click="copyRemote">
                                        {{ remotePending === 'copy' ? 'Copying…' : remoteCopied ? 'Copied' : 'Copy remote link' }}
                                    </UButton>
                                    <UButton v-else-if="managed" color="neutral" variant="ghost" :icon="localCopied ? checkIcon : copyIcon"
                                        data-local="copy" :loading="pending === 'copy'" :disabled="busy" aria-label="Copy URL" @click="manage('copy')">
                                        {{ pending === 'copy' ? 'Copying…' : localCopied ? 'Copied' : 'Copy URL' }}
                                    </UButton>
                                    <UButton v-else color="neutral" variant="ghost" data-forget-server :disabled="busy" @click="forget">Remove</UButton>
                                    <UButton color="neutral" variant="outline" data-switch-server :disabled="busy" @click="switchServer">Switch server</UButton>
                                </template>
                                <template v-else>
                                    <UButton color="neutral" variant="ghost" data-switch-server :disabled="busy" @click="switchServer">Use your own server</UButton>
                                    <UButton color="primary" variant="soft" data-sign-in :loading="doing === 'checking'" :disabled="busy" @click="server.signIn()">Sign in</UButton>
                                </template>
                            </div>
                        </template>
                    </DashboardListRow>
                    <DashboardListRow v-if="managed && !running" icon-token="glyph.power" label="Start server" description="Start the server and reopen your workspace." data-local="start" :disabled="busy" @click="manage('start')">
                        <template #trailing><span v-if="pending === 'start'" class="dashboard-list-value" role="status">Starting…</span></template>
                    </DashboardListRow>
                    <DashboardListRow v-if="remoteSupported" data-remote-access icon-token="glyph.smartphone"
                        label="Remote access" :description="remoteSummary" :disabled="busy" @click="remote.show" />
                    <DashboardListRow v-if="managed" icon-token="external-agent.server" label="Server and backups"
                        :description="expanded ? undefined : running ? 'Dashboard, credentials and maintenance' : 'Back up, restore or remove this server'"
                        @keydown.esc="collapse"
                        data-server-actions :aria-expanded="expanded" :aria-controls="`${ids}-actions`" @click="expanded = !expanded">
                        <template #trailing>
                            <UIcon :name="disclosureIcon" class="dashboard-list-chevron transition-transform motion-reduce:transition-none"
                                :class="{ 'rotate-90': expanded }" aria-hidden="true" />
                        </template>
                    </DashboardListRow>
                    <div v-if="managed" v-show="expanded" :id="`${ids}-actions`" class="desktop-settings__controls"
                        role="group" aria-label="Local server controls" @keydown.esc="collapse">
                        <DashboardListRow v-for="item in visibleActions" :key="item.action"
                            :label="item.label" :description="item.hint"
                            :data-local="item.action" :disabled="busy" @click="manage(item.action)">
                            <template #trailing>
                                <span v-if="pending === item.action" class="dashboard-list-value" role="status">Working…</span>
                                <UIcon v-else-if="item.action === 'admin'" :name="externalIcon" class="dashboard-list-chevron" aria-hidden="true" />
                                <UIcon v-else-if="item.action === 'credentials'" :name="disclosureIcon" class="dashboard-list-chevron" aria-hidden="true" />
                                <span v-else aria-hidden="true" />
                            </template>
                        </DashboardListRow>
                        <DashboardListRow danger label="Remove" description="Sign out and keep local files"
                            data-forget-server :disabled="busy" @click="forget">
                            <template #trailing><span /></template>
                        </DashboardListRow>
                    </div>
                </div>
                <span class="sr-only" role="status">{{ remoteCopied ? 'Remote link copied.' : localCopied ? 'Server address copied.' : '' }}</span>
                <p v-if="doing === 'signing-in'" class="dashboard-list-footnote" role="status">Continue in your browser.</p>
                <p v-if="!remoteOpen && (problem || copyFailure || failure)" role="alert" class="dashboard-list-footnote text-error">{{ problem || copyFailure || failure }}</p>
                <p v-else-if="!remoteOpen && notice" class="dashboard-list-footnote" role="status">{{ notice }}</p>
            </section>

            <section v-if="!remoteOpen" class="dashboard-list-group" :aria-labelledby="`${ids}-preferences`">
                <h3 class="dashboard-list-heading" :id="`${ids}-preferences`">Preferences</h3>
                <div class="dashboard-list">
                    <DashboardListRow v-for="item in switches" :key="item.key" static :icon-token="item.icon"
                        :label="item.label" :description="'hint' in item ? item.hint : undefined">
                        <template v-if="item.key === 'quickChat'">
                            <select v-if="settings?.quickChatKey" aria-label="New agent chat shortcut"
                                class="relative z-10 w-fit max-w-full cursor-pointer self-start bg-transparent text-sm text-muted"
                                :value="settings.quickChatKey" :disabled="requestingNotifications" @change="chooseShortcut">
                                <option v-for="itemKey in shortcuts" :key="itemKey.key" :value="itemKey.key">{{ itemKey.label }}</option>
                            </select>
                            <span v-if="shortcutProblem || settings?.quickChatUnavailable" class="text-sm text-error" role="alert">
                                That shortcut is unavailable. Choose another or free it in the other app.
                            </span>
                        </template>
                        <template #trailing>
                            <label :for="`${ids}-${item.key}-switch`" class="absolute inset-0 cursor-pointer">
                                <span class="sr-only">{{ item.label }}</span>
                            </label>
                            <USwitch :id="`${ids}-${item.key}-switch`" :class="{ invisible: !settings }"
                                :disabled="!settings || requestingNotifications" :data-setting="item.key" :aria-label="item.label"
                                :aria-description="'hint' in item ? item.hint : undefined" :model-value="settings?.[item.key] === true"
                                @update:model-value="apply({ [item.key]: $event })" />
                        </template>
                    </DashboardListRow>
                    <DashboardListRow v-if="settings?.agentNotifications !== false && settings?.replyNotifications !== undefined"
                        static icon-token="ui.clock" label="Notify me about replies">
                        <template #trailing>
                            <select aria-label="Notify me about replies" class="min-h-9 max-w-[45%] bg-transparent text-sm"
                                data-setting="replyNotifications" :disabled="requestingNotifications" :value="settings.replyNotifications"
                                @change="chooseNotifications">
                                <option value="always">Every reply</option>
                                <option value="long">Replies taking 2+ minutes</option>
                                <option value="never">Never</option>
                            </select>
                        </template>
                    </DashboardListRow>
                </div>
                <p class="dashboard-list-footnote">{{ settings ? `OR3 ${settings.appVersion}` : '\u00a0' }}</p>
            </section>
        </template>
    </div>
</template>

<style scoped>
.desktop-settings__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.desktop-settings__server { container-type: inline-size; flex-wrap: wrap; }
/* Align the inline actions with the disclosure label, leaving the icon gutter clear. */
.dashboard-list-row[data-server-actions][aria-expanded="true"] { min-height: 56px; padding-block: 8px; }
.desktop-settings__controls { --action-indent: 56px; container-type: inline-size; }
.desktop-settings__controls .dashboard-list-row {
    padding-block: 16px;
}
.desktop-settings__controls :deep(.dashboard-list-text) {
    margin-inline-start: var(--action-indent);
    gap: 1px;
}
.desktop-settings__controls :deep(.dashboard-list-label) { line-height: 20px; }
.desktop-settings__controls :deep(.dashboard-list-description) {
    font-size: 12px;
    line-height: 1.35;
}
.desktop-settings__controls .dashboard-list-row + .dashboard-list-row::before {
    margin-inline-start: var(--action-indent);
    opacity: 0.65;
}
:global(html[data-theme="liquid-glass"] .desktop-settings__controls .dashboard-list-row) {
    --dashboard-row-inset: 12px;
}
:global(html[data-theme="liquid-glass"] .desktop-settings__controls .dashboard-list-description) {
    color: color-mix(in srgb, var(--md-on-surface-variant) 88%, transparent);
}
.desktop-settings__controls .dashboard-list-row--danger :deep(.dashboard-list-label) { color: var(--md-error); }
@media (max-width: 639px) {
    .desktop-settings__controls { --action-indent: min(52px, 12vw); }
}
@container (max-width: 365px) {
    .desktop-settings__controls .dashboard-list-row { --action-indent: 6px; }
}
:global(html[data-theme="carbon"] .desktop-settings__controls) {
    --action-indent: 36px;
    display: flex;
    flex-direction: column;
    gap: 1px;
}
@container (max-width: 29rem) {
    .desktop-settings__actions { flex-basis: 100%; }
}
</style>
