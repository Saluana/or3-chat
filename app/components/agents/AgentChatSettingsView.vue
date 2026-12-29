<script setup lang="ts">
/**
 * Settings for an agent thread, shown inside the existing chat settings
 * popover or mobile sheet. It never reads or writes OR3 model preferences.
 */
import { computed, nextTick, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { useAgentSession, type AgentActionResult } from '~/composables/agents/useAgentSession';
import { useAgentFolder } from '~/composables/agents/useAgentFolder';
import { agentClientKind, isHostClient } from '~/composables/agents/agentTransport';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { agentPresence } from './agent-presence';
import { agentThreadDialog } from '~/composables/agents/useAgentThreadDialog';
import { supportsAgentSettings, supportsNewSession } from '~~/shared/agents/readiness';
import { agentName, harnessName } from '~~/shared/agents/names';
import { safeLocalDashboardUrl } from '~~/shared/agents/safety';
import type { AgentBinding, AgentThread } from '~~/shared/agents/types';
import AgentModelSelector from './AgentModelSelector.vue';
import AgentPermissionSelector from './AgentPermissionSelector.vue';
import AgentAvatar from './AgentAvatar.vue';
import AgentBirdSettings from './AgentBirdSettings.vue';
import AgentCommand from './AgentCommand.vue';
import AgentTrustedDevicesPanel from './AgentTrustedDevicesPanel.vue';
import LinkedUnlink from './link/LinkedUnlink.vue';
import LinkedPasskeyUpgrade from './link/LinkedPasskeyUpgrade.vue';

const props = withDefaults(defineProps<{
    threadId?: string;
    binding?: AgentBinding;
    thread?: AgentThread;
    sheet?: boolean;
    /** True only on the computer that runs this agent. */
    isResponsibleDevice?: boolean;
}>(), { isResponsibleDevice: undefined });
const emit = defineEmits<{ close: []; 'new-thread': [threadId: string] }>();

const session = useAgentSession();
const ids = useId();
const iconBack = useIcon('ui.chevron.left');
const iconNext = useIcon('ui.chevron.right');
const iconClose = useIcon('ui.close');
const iconNewSession = useIcon('sidebar.new_chat');
const iconOpen = useIcon('ui.open_tab');
const iconRename = useIcon('ui.edit');
const iconAbout = useIcon('ui.hint');
const iconMute = useIcon('notification.bell');
const iconSettings = useIcon('ui.settings');
const iconConnection = useIcon('connectors.connector');
const iconFolder = useIcon('sidebar.folder');
const iconShield = useIcon('ui.shield');
const iconDelete = useIcon('ui.trash');

const thread = computed(() => props.thread ?? session.state.threads.find(t => t.id === props.threadId));
const binding = computed(() => props.binding
    ?? (thread.value ? session.state.bindings.find(b => b.id === thread.value!.bindingId) : undefined));
const name = computed(() => binding.value ? agentName(binding.value) : '');
const catalog = computed(() => thread.value && session.state.modelCatalogs[thread.value.id]);
const presence = computed(() => agentPresence(session.state, binding.value));
const online = computed(() => presence.value.online);
const local = computed(() => props.isResponsibleDevice ?? isHostClient());
/** A linked device leaves the computer's own settings to the computer. */
const linked = agentClientKind() === 'linked';
/** Inside the Mac app the computer's own screens are one click away. */
const mac = linked ? useLinkedDevice() : undefined;
const showAgents = mac?.showAgents;
function changeBird() {
    if (!linked) return go('bird');
    if (mac?.showBird && binding.value) {
        mac.showBird(binding.value.id);
        emit('close');
    }
}
const onComputer = computed(() => `Do this on ${binding.value?.hostName.replace(/\.local$/, '')}`);
const onLinkedDevice = linked && !showAgents;
const canOpenApp = computed(() => binding.value?.canOpenApp && online.value && session.state.status === 'ready'
    && (onLinkedDevice ? mac?.lock?.state === 'unlocked' : local.value || !!showAgents));
const dashboardUrl = computed(() => !linked && local.value
    ? safeLocalDashboardUrl(binding.value?.capabilities.localDashboardUrl) : null);
const paused = computed(() => binding.value?.status === 'paused' || binding.value?.pausedAt !== undefined);

type View = 'main' | 'connection' | 'devices' | 'bird';
const birdPicker = ref<InstanceType<typeof AgentBirdSettings>>();
const view = ref<View>('main');
const busy = ref(false);
const error = ref('');
const confirmingDisconnect = ref(false);
const editingName = ref(false);
const nextName = ref('');
const renameError = ref('');
const panel = ref<HTMLElement>();
const nameInput = ref<HTMLInputElement>();

async function focusControl(selector: string) {
    await nextTick();
    panel.value?.querySelector<HTMLElement>(selector)?.focus();
}

function finishRename() {
    if (busy.value) return;
    editingName.value = false;
    renameError.value = '';
    void focusControl('[data-rename]');
}

function confirmDisconnect(confirm: boolean) {
    if (busy.value) return;
    confirmingDisconnect.value = confirm;
    error.value = '';
    void focusControl(confirm ? '[data-keep-connected]' : '[data-disconnect]');
}

/** Tooltips only follow hover and keyboard focus, so a tap opens this one. */
const aboutOpen = ref(false);
const about = computed(() => binding.value
    ? `Chats stay on ${binding.value.hostName} and aren’t synced to OR3. What you send goes to ${agentName(binding.value)} and its model provider. Change its sign-in and default permissions on that computer.`
    : '');

async function startRename() {
    if (linked) {
        if (binding.value) mac?.showRename?.(binding.value.id);
        emit('close');
        return;
    }
    nextName.value = name.value;
    editingName.value = true;
    renameError.value = '';
    await nextTick();
    nameInput.value?.focus();
    nameInput.value?.select();
}

async function saveName() {
    const current = binding.value;
    const next = nextName.value.trim();
    if (!current || !next || busy.value) return;
    if (next === name.value || (await run(() => session.renameAgent(current.id, next), renameError))?.ok) {
        finishRename();
    }
}
const title = computed(() => view.value === 'devices' ? 'Devices'
    : view.value === 'bird' ? 'Change bird'
    : view.value === 'connection' ? 'Connection' : 'Agent settings');

watch(() => props.threadId, () => {
    view.value = 'main';
    editingName.value = false;
    error.value = '';
    busy.value = false;
    confirmingDisconnect.value = false;
});

// Keep the sheet handle and popover in place while navigating shorter views.
const mainHeight = ref<number>();
function go(next: View, focus = '[data-back]') {
    if (view.value === 'main') mainHeight.value = panel.value?.offsetHeight;
    view.value = next;
    editingName.value = false;
    error.value = '';
    confirmingDisconnect.value = false;
    void focusControl(focus);
}

function back() {
    if (view.value === 'devices') go('connection', '[data-devices]');
    else go('main', view.value === 'bird' ? '[data-change-bird]' : '[data-connection]');
}

/** Results for a thread the user has since left are ignored. */
async function run<T>(action: () => Promise<AgentActionResult<T>>, problem = error): Promise<AgentActionResult<T> | null> {
    const threadId = props.threadId;
    busy.value = true;
    problem.value = '';
    const result = await action();
    if (props.threadId !== threadId) return null;
    busy.value = false;
    if (!result.ok) problem.value = result.error;
    return result;
}

async function openApp() {
    const current = binding.value;
    if (!current || !canOpenApp.value || busy.value) return;
    if ((await run(() => session.openApp(current)))?.ok) emit('close');
}

async function startSession() {
    const current = binding.value;
    if (!current) return;
    const result = await run(() => session.newSession(current.id));
    if (result?.ok) {
        emit('new-thread', result.threadId);
        emit('close');
    }
}

const {
    folder, name: folderName, about: folderAbout, canChoose: canChooseFolder, canRemember, remembered, choosing, command: folderCommand, setFolder, showInFinder,
} = useAgentFolder(() => thread.value, () => binding.value, error);
const folderAboutOpen = ref(false);

function openDialog(kind: 'rename' | 'delete') {
    if (!thread.value) return;
    agentThreadDialog.value = { kind, threadId: thread.value.id };
    emit('close');
}

async function fork() {
    if (!thread.value || busy.value) return;
    const source = thread.value.id;
    const result = await run(() => session.forkThread(source));
    if (result?.ok) {
        emit('new-thread', result.threadId);
        emit('close');
    }
}

async function disconnect() {
    const current = binding.value;
    if (!current) return;
    const result = await run(() => session.disconnectAgent(current.id));
    if (result?.ok) emit('close');
}
</script>

<template>
    <div ref="panel" class="agent-settings" :data-view="view"
        :style="view !== 'main' && mainHeight ? { height: mainHeight + 'px' } : undefined">
        <header class="agent-settings__header">
            <template v-if="view === 'main' && binding">
                <AgentAvatar :agent-key="binding.agentKey" :avatar="binding.avatar" :bird="binding.bird" :sleeping="!online" />
                <form v-if="editingName" class="agent-settings__rename" @submit.prevent="saveName"
                    @keydown.esc.stop.prevent="finishRename">
                    <input ref="nameInput" v-model="nextName" aria-label="Agent name" maxlength="60"
                        class="agent-settings__input" :disabled="busy" :aria-invalid="renameError ? true : undefined"
                        :aria-describedby="renameError ? `${ids}-rename-error` : undefined" />
                    <UButton type="submit" size="sm" :loading="busy" :disabled="busy || !nextName.trim()">Save</UButton>
                    <UButton type="button" color="neutral" variant="ghost" size="sm" :disabled="busy"
                        @click="finishRename">Cancel</UButton>
                    <p v-if="renameError" :id="`${ids}-rename-error`" class="agent-settings__error" role="alert">{{ renameError }}</p>
                </form>
                <div v-else class="agent-settings__identity">
                    <div class="agent-settings__line">
                        <h2 class="agent-settings__name" :title="name">{{ name }}</h2>
                        <UButton v-if="!linked || mac?.showRename" color="neutral" variant="ghost" size="xs" square aria-label="Rename agent" title="Rename agent" data-rename
                            :disabled="busy" @click="startRename">
                            <UIcon :name="iconRename" class="size-3.5" />
                        </UButton>
                    </div>
                    <div class="agent-settings__line">
                        <p class="agent-settings__status" :data-online="online" :title="binding.hostName">
                            <span class="agent-settings__dot" aria-hidden="true" />
                            <span role="status" class="truncate shrink-0 max-w-full">{{ presence.label }}</span>
                            <span class="truncate ms-1">{{ binding.hostName.replace(/\.local$/, '') }}</span>
                        </p>
                        <UTooltip v-model:open="aboutOpen" :text="about" :delay-duration="150" disable-closing-trigger
                            :content="{ side: 'top', collisionPadding: 12 }"
                            :ui="{ content: 'h-auto max-w-64 px-3 py-2', text: 'whitespace-normal wrap-anywhere text-pretty leading-relaxed' }">
                            <UButton color="neutral" variant="ghost" size="xs" square data-about
                                :aria-label="`About ${name}`" @click="aboutOpen = true">
                                <UIcon :name="iconAbout" class="size-3.5" />
                            </UButton>
                        </UTooltip>
                    </div>
                </div>
            </template>
            <template v-else>
                <button v-if="view !== 'main'" data-back type="button" class="agent-settings__back"
                    :aria-label="view === 'devices' ? 'Back to connection' : view === 'bird' ? 'Back' : 'Back to agent settings'" @click="birdPicker ? birdPicker.back() : back()">
                    <UIcon :name="iconBack" class="size-4" />
                </button>
                <h2 class="agent-settings__title" :aria-hidden="sheet && view === 'main' ? true : undefined">{{ title }}</h2>
            </template>
            <UButton v-if="!editingName" class="agent-settings__close" color="neutral" variant="ghost" size="sm" square
                aria-label="Close agent settings" @click="emit('close')">
                <UIcon :name="iconClose" class="size-4" />
            </UButton>
        </header>

        <div class="agent-settings__body">
            <p v-if="!binding" class="agent-settings__muted" role="status">
                This agent is disconnected. Open Agents in the sidebar to reconnect.
            </p>

            <div v-else-if="view === 'main'" class="agent-settings__group">
                <button v-if="supportsNewSession(binding)" type="button" class="agent-settings__row" data-new-session
                    :disabled="busy || !online" @click="startSession">
                    <UIcon :name="iconNewSession" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">New chat</span>
                </button>
                <button v-if="thread && catalog?.canFork && session.state.messages[thread.id]?.length"
                    type="button" class="agent-settings__row" data-fork
                    :disabled="busy || !online || session.state.modelBusy[thread.id] || !!session.activeTurn(thread.id)" @click="fork">
                    <UIcon name="i-lucide-git-fork" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">Fork conversation</span>
                </button>
                <div v-if="thread && supportsAgentSettings(binding) && binding.agentKey !== 'simulated' &&
                    (catalog?.models.length || catalog?.effort?.options.length)" class="agent-settings__row">
                    <UIcon name="i-lucide-cpu" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">Model</span>
                    <div class="flex min-w-0 max-w-[68%]">
                        <AgentModelSelector :thread-id="thread.id" :sending="busy" settings />
                    </div>
                </div>
                <div v-if="thread && folder && binding.protocol === 'acp'" class="agent-settings__row" data-folder>
                    <UIcon :name="iconFolder" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">Folder</span>
                    <span class="agent-settings__value" :title="folder.path">{{ folderName }}</span>
                    <UTooltip v-model:open="folderAboutOpen" :text="folderAbout" :delay-duration="150" disable-closing-trigger
                        :content="{ side: 'top', collisionPadding: 12 }"
                        :ui="{ content: 'h-auto max-w-64 px-3 py-2', text: 'whitespace-normal wrap-anywhere text-pretty leading-relaxed' }">
                        <UButton type="button" color="neutral" variant="ghost" size="xs" square aria-label="About this folder"
                            @click="folderAboutOpen = true">
                            <UIcon :name="iconAbout" class="size-3.5" />
                        </UButton>
                    </UTooltip>
                    <div v-if="showInFinder || canChooseFolder" class="agent-settings__folder-actions">
                        <UButton v-if="showInFinder" type="button" color="neutral" variant="ghost" size="xs"
                            :disabled="choosing" @click="showInFinder()">Show in Finder</UButton>
                        <template v-if="canChooseFolder">
                            <UButton v-if="!folder.isDefaultSafeDir && !choosing" type="button" color="neutral" variant="ghost" size="xs"
                                data-folder-default @click="setFolder('default')">Reset</UButton>
                            <UButton type="button" color="neutral" variant="soft" size="xs" data-folder-choose
                                aria-label="Choose folder" :loading="choosing" :disabled="choosing" @click="setFolder('choose')">Change</UButton>
                        </template>
                    </div>
                </div>
                <UCheckbox v-if="canRemember" class="mx-2" label="Use for new chats with this agent" :model-value="remembered"
                    :disabled="choosing" @update:model-value="setFolder($event ? 'remember' : 'forget')" />
                <p v-if="choosing" role="status" class="sr-only">Choose a folder in the window on {{ binding.hostName }}.</p>
                <AgentCommand v-if="folderCommand" :command="folderCommand" class="mx-2" />
                <div v-if="thread && catalog?.permission && !showAgents" class="agent-settings__row">
                    <UIcon :name="iconShield" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">{{ binding.agentKey === 'hermes' ? 'Edit permissions' : 'Permissions' }}</span>
                    <span v-if="linked" class="agent-settings__muted">{{ onComputer }}</span>
                    <AgentPermissionSelector v-else :thread-id="thread.id" settings :disabled="busy" />
                </div>
                <div v-if="thread" class="agent-settings__row agent-settings__toggle">
                    <UIcon :name="iconMute" class="agent-settings__icon" aria-hidden="true" />
                    <label :for="`${ids}-mute`" class="agent-settings__row-title">Mute notifications</label>
                    <USwitch :id="`${ids}-mute`" size="sm" :model-value="thread.muted" :disabled="busy"
                        @update:model-value="run(() => session.setMuted(thread!.id, $event))" />
                </div>
                <button v-if="canOpenApp" type="button" class="agent-settings__row" data-open-app :disabled="busy" @click="openApp">
                    <UIcon :name="iconSettings" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">{{ onLinkedDevice ? 'Open on Mac' : `Open ${harnessName(binding.agentKey)}` }}</span>
                    <UIcon :name="iconOpen" class="agent-settings__icon" aria-hidden="true" />
                </button>
                <a v-else-if="dashboardUrl" class="agent-settings__row" data-open-dashboard :href="dashboardUrl"
                    target="_blank" rel="noopener noreferrer">
                    <UIcon :name="iconSettings" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">Open agent settings</span>
                    <UIcon :name="iconOpen" class="agent-settings__icon" aria-hidden="true" />
                </a>
                <button v-if="thread" type="button" class="agent-settings__row" data-rename-chat @click="openDialog('rename')">
                    <UIcon :name="iconRename" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">Rename chat</span>
                </button>
                <button v-if="linked ? mac?.showBird : session.state.birdIds?.length" type="button"
                    class="agent-settings__row" data-change-bird @click="changeBird">
                    <AgentAvatar :agent-key="binding.agentKey" :avatar="binding.avatar" :bird="binding.bird" size="sm" />
                    <span class="agent-settings__row-title">Change bird</span>
                    <UIcon :name="iconNext" class="agent-settings__icon" aria-hidden="true" />
                </button>
                <button type="button" class="agent-settings__row" data-connection @click="go('connection')">
                    <UIcon :name="iconConnection" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">Connection</span>
                    <UIcon :name="iconNext" class="agent-settings__icon" aria-hidden="true" />
                </button>
                <button v-if="thread" type="button" class="agent-settings__row agent-settings__row--danger" data-delete-chat
                    @click="openDialog('delete')">
                    <UIcon :name="iconDelete" class="agent-settings__icon" aria-hidden="true" />
                    <span class="agent-settings__row-title">Delete chat…</span>
                </button>
            </div>

            <div v-else-if="view === 'connection'" class="agent-settings__group">
                <p v-if="mac?.lockTime" class="agent-settings__muted px-2 py-2">Locks at {{ mac.lockTime }} unless you send again.</p>
                <div v-if="!linked" class="agent-settings__row">
                    <label :for="`${ids}-pause`" class="agent-settings__row-title">Pause new messages</label>
                    <USwitch data-pause :id="`${ids}-pause`" size="sm" :model-value="paused" :disabled="busy || session.state.host?.paused"
                        @update:model-value="run(() => session.setPaused(binding!.id, $event))" />
                </div>
                <button v-if="!linked" type="button" class="agent-settings__row" data-devices @click="go('devices')">
                    <span class="agent-settings__row-title">Devices</span>
                    <UIcon :name="iconNext" class="agent-settings__icon" aria-hidden="true" />
                </button>
                <button v-if="showAgents" type="button" class="agent-settings__row" data-manage-agents @click="showAgents(); emit('close')">
                    <span class="agent-settings__row-title">Manage agents</span>
                    <UIcon :name="iconNext" class="agent-settings__icon" aria-hidden="true" />
                </button>
                <template v-else-if="linked">
                    <p class="agent-settings__muted px-2 py-2">To pause or disconnect this agent, {{ onComputer.replace('Do', 'do') }}.</p>
                    <LinkedPasskeyUpgrade v-if="mac?.unlink && mac.lock && 'method' in mac.lock" />
                    <LinkedUnlink class="px-2 pb-2" />
                </template>
                <div v-else-if="confirmingDisconnect" class="agent-settings__confirm" @keydown.esc.stop.prevent="confirmDisconnect(false)">
                    <p class="agent-settings__muted">{{ name }}, its sign-in and your files stay as they are. Your chats come back when you add it again.</p>
                    <div class="agent-settings__actions">
                        <UButton size="sm" color="neutral" variant="ghost" data-keep-connected :disabled="busy"
                            @click="confirmDisconnect(false)">Keep connected</UButton>
                        <UButton size="sm" color="error" data-confirm-disconnect :loading="busy" :disabled="busy" @click="disconnect">Disconnect</UButton>
                    </div>
                </div>
                <button v-else type="button" class="agent-settings__row agent-settings__row--danger" data-disconnect
                    :disabled="busy" @click="confirmDisconnect(true)">
                    <span class="agent-settings__row-title">Disconnect…</span>
                </button>
            </div>

            <AgentBirdSettings v-else-if="view === 'bird' && !linked" ref="birdPicker" :key="binding.id" :binding="binding" @done="back" />

            <AgentTrustedDevicesPanel v-else standalone :computer-name="binding.hostName" />

            <p v-if="error && view !== 'devices'" role="alert" class="agent-settings__error">{{ error }}</p>
        </div>
    </div>
</template>

<style scoped>
.agent-settings { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; color: var(--md-on-surface); }
.agent-settings__header {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 0.75rem;
    min-height: 3.25rem;
    padding: 0.625rem 1rem 0.5rem;
    border-bottom: var(--md-border-width-subtle) solid color-mix(in srgb, var(--md-border-color, var(--md-outline-variant)) 40%, transparent);
}
.agent-settings__title { flex: 1; min-width: 0; margin: 0; font-size: 1rem; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-settings__close { flex: none; margin-inline-end: -0.25rem; }
.agent-settings__back { display: inline-flex; width: 2rem; height: 2rem; flex: none; align-items: center; justify-content: center; margin-inline-start: -0.25rem; border-radius: var(--md-border-radius-small); }
.agent-settings__back:hover { background: var(--md-surface-hover); }
.agent-settings__identity { flex: 1; min-width: 0; }
.agent-settings__line { display: flex; min-width: 0; align-items: center; gap: 0.125rem; height: 1.5rem; }
.agent-settings__name { min-width: 0; margin: 0; font-size: 1rem; font-weight: 600; line-height: 1.5rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-settings__status { display: flex; min-width: 0; align-items: center; gap: 0.375rem; margin: 0; font-size: 0.75rem; color: var(--md-on-surface-variant); }
.agent-settings__dot { flex: none; width: 0.5rem; height: 0.5rem; border-radius: 50%; background: var(--md-outline); }
.agent-settings__status[data-online='true'] .agent-settings__dot { background: var(--md-success); }
.agent-settings__rename { display: flex; flex-wrap: wrap; flex: 1; min-width: 0; min-height: 3rem; align-items: center; gap: 0.25rem; }
.agent-settings__rename .agent-settings__error { flex-basis: 100%; }
.agent-settings__input { flex: 1 1 6rem; min-width: 0; min-height: 2.25rem; padding: 0.25rem 0.5rem; border: var(--md-border-width) solid var(--md-outline-variant); border-radius: var(--md-border-radius-small); background: var(--md-surface); color: var(--md-on-surface); font-size: 1rem; }
.agent-settings__body { display: flex; flex: 1; min-height: 0; flex-direction: column; gap: 0.75rem; overflow-y: auto; overscroll-behavior-y: contain; scroll-padding-block: 0.625rem var(--chat-settings-scroll-end, 0.625rem); padding: 0.625rem 0.625rem var(--chat-settings-scroll-end, 0.625rem); }
.agent-settings__body > * { flex-shrink: 0; }
.agent-settings__group { display: flex; flex-direction: column; gap: 0.125rem; }
.agent-settings__row { display: flex; width: 100%; min-height: 2.75rem; align-items: center; gap: 0.75rem; padding: 0.375rem 0.5rem; border-radius: var(--md-border-radius-small); text-align: start; color: inherit; text-decoration: none; }
.agent-settings__row[data-folder] { flex-wrap: wrap; row-gap: 0.25rem; }
.agent-settings__folder-actions { display: flex; flex: 0 0 100%; flex-wrap: wrap; justify-content: flex-end; gap: 0.25rem; }
.agent-settings__row:has(> label) { position: relative; }
.agent-settings__row > label::after { content: ''; position: absolute; inset: 0; cursor: pointer; }
.agent-settings__row :deep([role='switch'][data-state='unchecked']) {
    background: color-mix(in srgb, var(--md-on-surface) 16%, var(--md-surface));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--md-on-surface) 48%, var(--md-surface));
}
.agent-settings__row:has(> label):hover:not(:has(:disabled)),
button.agent-settings__row:hover:not(:disabled), a.agent-settings__row:hover { background: var(--md-surface-hover); }
button.agent-settings__row:disabled { opacity: 0.55; }
.agent-settings__row--danger { color: var(--md-error); }
.agent-settings__row:focus-visible, .agent-settings__back:focus-visible, .agent-settings__input:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary)); }
.agent-settings__icon { flex: none; width: 1rem; height: 1rem; color: var(--md-on-surface-variant); }
.agent-settings__row-title { flex: 1; min-width: min-content; font-size: 0.875rem; font-weight: 500; }
.agent-settings__row--danger .agent-settings__icon { color: inherit; }
[data-folder] { gap: 0.375rem; }
[data-folder] .agent-settings__icon { margin-inline-end: 0.375rem; }
.agent-settings__value { min-width: 0; max-width: 9rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.agent-settings__muted { margin: 0; font-size: 0.75rem; color: var(--md-on-surface-variant); overflow-wrap: anywhere; }
.agent-settings__confirm { display: flex; flex-direction: column; gap: 0.5rem; padding: 0.5rem; }
.agent-settings__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.5rem; }
.agent-settings__error { overflow-wrap: anywhere; margin: 0; padding: 0 0.5rem; font-size: 0.8125rem; color: var(--md-error); }
</style>
