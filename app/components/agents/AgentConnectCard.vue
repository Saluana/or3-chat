<script setup lang="ts">
/** The Mac opens connected chats from the row. Its menu stays a separate target. */
import { computed, inject, nextTick, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import type { AgentActionResult } from '~/composables/agents/useAgentSession';
import AgentAvatar from './AgentAvatar.vue';
import AgentProviderLogo, { inAddAgent } from './AgentProviderLogo.vue';
import AgentCommand from './AgentCommand.vue';
import { askedRename } from './asked-rename';
import './agent-rows.css';
import './connect-row.css';
import { agentName, harnessName } from '~~/shared/agents/names';
import { isInstalling } from '~/features/desktop/useInstalls';
import type { BirdPreference, DetectedAgentCard } from '~~/shared/agents/types';
import type { InstallState } from '../../../packages/agent-link/src/contract';

const showLogos = inject(inAddAgent, false);
const props = defineProps<{
    card: DetectedAgentCard & { bird?: BirdPreference };
    /** What to call it here. */
    name?: string;
    /** Its name by itself, to edit. `name` may add which one it is. */
    givenName?: string;
    /** Given where the agent can be renamed. */
    openApp?: () => Promise<AgentActionResult>;
    rename?: (name: string) => Promise<AgentActionResult>;
    /** Inside an open list of one product's agents: smaller, with only what it still needs. */
    compact?: boolean;
    presence?: { online: boolean; label: string };
    /** The personal opt-in, offered once above the rows. */
    userEnabled: boolean;
    busy?: boolean;
    blocked?: boolean;
    /** Its own sign-in page is open. */
    signingIn?: boolean;
    /** OR3 can't start its sign-in here, so only the command helps. */
    manualSignIn?: boolean;
    error?: string;
    /** In the Mac app, which can install. Elsewhere the person is told what to run. */
    app?: boolean;
    quick?: boolean;
    install?: InstallState;
}>();
const emit = defineEmits<{
    connect: [];
    'check-again': [];
    'sign-in': [];
    'cancel-sign-in': [];
    'open-chat': [bindingId: string];
    /** Install, finish, update or add OR3's part. `thenConnect` when the button said Connect. */
    install: [thenConnect: boolean];
    'cancel-install': [];
    disconnect: [bindingId: string];
}>();

const changeBird = inject<((id: string) => void) | undefined>('or3:agents:change-bird', undefined);
const ids = useId();
const confirmed = ref(false);
const iconMore = useIcon(() => props.app ? 'editor.more' : 'ui.chevron.down');
const iconChat = useIcon('notification.message');
const iconNext = useIcon('ui.chevron.right');
const iconWarning = useIcon('ui.warning');
const picker = computed(() => showLogos && props.app && !props.compact);
const detailsOpen = ref(false);
const menuOpen = ref(false);
const opening = ref(false);
const openError = ref('');
watch(() => props.card.connectedBindingId, () => {
    menuOpen.value = false;
    if (picker.value) detailsOpen.value = false;
    openError.value = '';
});
async function openApp() {
    if (!props.openApp || opening.value) return;
    const id = props.card.connectedBindingId;
    opening.value = true;
    openError.value = '';
    try {
        const result = await props.openApp();
        if (!result.ok && id === props.card.connectedBindingId) openError.value = result.error;
    } finally {
        opening.value = false;
    }
}
const setupOpen = ref<boolean>();
const disconnecting = ref(false);
watch(() => [detailsOpen.value, props.card.connectedBindingId], () => { disconnecting.value = false; });
watch([() => props.manualSignIn, () => props.card.status, () => props.card.recoveryAction?.kind], () => {
    setupOpen.value = undefined;
});
const connected = computed(() => !!props.card.connectedBindingId);

const practice = computed(() => props.card.agentKey === 'simulated');
const product = computed(() => practice.value ? 'Practice agent' : props.card.displayName);
const fullName = computed(() => practice.value ? product.value : props.name ?? agentName(props.card));
const pluginUpdate = computed(() => props.app && props.card.agentKey === 'openclaw' &&
    props.card.status === 'ready' && props.card.recoveryAction?.kind === 'update');
const needsSetup = computed(() => !connected.value && (props.card.status === 'missing_prerequisite' || pluginUpdate.value));
const installing = computed(() => (!connected.value || pluginUpdate.value) && isInstalling(props.install));
const failed = computed(() => (!connected.value || pluginUpdate.value) && props.install?.phase === 'failed');
const rowChat = computed(() => props.app && !props.compact && connected.value && !installing.value && !failed.value);
const finishing = computed(() => props.card.recoveryAction?.label.startsWith('Finish installing') === true);
/** OpenClaw's own setup happens in its app, which the installer waits for. */
const finishInApp = computed(() => props.app && props.card.agentKey === 'openclaw' &&
    props.card.recoveryAction?.kind === 'sign_in' && !props.card.recoveryAction.methodId);
const canSignIn = computed(() => props.card.recoveryAction?.kind === 'sign_in' && !finishInApp.value &&
    !props.manualSignIn && (props.app || !!props.card.recoveryAction.methodId));
/** The one button that gets this agent installed, when the Mac app can do it. */
const installLabel = computed(() => {
    if (!props.app || !needsSetup.value) return undefined;
    if (finishInApp.value || finishing.value) return 'Finish installing';
    switch (props.card.recoveryAction?.kind) {
        case 'install': return 'Install';
        case 'update': return 'Update';
        case 'enable_plugin': return 'Connect';
        default: return undefined;
    }
});
const showSetup = computed(() => needsSetup.value && !installLabel.value && !canSignIn.value &&
    !installing.value && !failed.value && (setupOpen.value ?? !!props.manualSignIn));
const folder = computed(() => props.card.workingDirectory.path);
const existingProject = computed(() => !props.card.workingDirectory.isDefaultSafeDir);
watch(folder, () => { confirmed.value = false; });

const SETUP = { install: 'Not installed', sign_in: 'Signed out', enable_plugin: 'OR3 plugin required', update: 'Update required' };
/** Before connecting, this sentence is what the owner agrees to: whose account, and what it can reach. */
const summary = computed(() => {
    if (installing.value || failed.value) return props.install!.sentence;
    if (pluginUpdate.value && (!connected.value || !props.presence || props.presence.online)) return 'Plugin update available';
    if (connected.value) {
        if (props.presence && !props.presence.online) return props.presence.label.split(' · ')[0];
        const harness = harnessName(props.card.agentKey);
        // Profile and duplicate names can already include the product as a separate part.
        const parts = fullName.value.split(' · ').map(part => part.trim().toLowerCase());
        return harness && !parts.includes(harness.toLowerCase()) ? `${harness} · Connected` : 'Connected';
    }
    if (props.signingIn) return 'Finish signing in on the browser page.';
    if (needsSetup.value) {
        if (props.install?.phase === 'needs_sign_in' || props.install?.phase === 'ready') return props.install.sentence;
        if (finishing.value || finishInApp.value) return 'Installation incomplete';
        const kind = props.card.recoveryAction?.kind;
        return kind ? SETUP[kind] : 'Setup required';
    }
    if (props.install?.phase === 'ready') return props.install.sentence;
    if (practice.value) return 'Nothing leaves this computer.';
    return `Uses your ${product.value} account and permissions.`;
});
// Selecting a new agent reveals the existing permissions and actionable controls.
const pickerAction = computed(() => {
    if (!picker.value || connected.value || detailsOpen.value || installing.value || failed.value ||
        props.signingIn || props.manualSignIn || showSetup.value || props.error) return;
    if (!needsSetup.value) return 'Connect';
    return installLabel.value ?? (canSignIn.value ? 'Sign in' : 'Set up');
});
const pickerConnected = computed(() => picker.value && rowChat.value && summary.value === 'Connected');

const progress = computed(() => props.install?.progress === undefined ? undefined : Math.round(props.install.progress * 100));
const facts = computed(() => {
    const account = props.card.billingAccountSummary?.replace(/^Managed by your agent · /, '');
    return [
        ['Account', account?.replace(/^./, letter => letter.toUpperCase())],
        ['Privacy', props.card.dataDestinationSummary],
        ['Access', props.card.effectiveAccessSummary],
    ].filter(([, value]) => value);
});

const ready = computed(() => props.userEnabled && !props.blocked && (!existingProject.value || confirmed.value));

/** The button is replaced as the row moves on. A keyboard that was on it stays on it. */
const row = ref<HTMLElement>();
watch(() => [installing.value, failed.value, needsSetup.value, connected.value, props.signingIn, canSignIn.value].join(), async () => {
    const held = row.value?.querySelector('.connect-row__action, [data-open-chat]') === document.activeElement;
    if (!held) return;
    await nextTick();
    row.value?.querySelector<HTMLElement>('button.connect-row__action, [data-open-chat]')?.focus();
});

const editing = ref(false);
const nextName = ref('');
const saving = ref(false);
const renameError = ref('');
const canRename = computed(() => connected.value && !!props.rename);
const requested = inject(askedRename, undefined);
let answering = false;
async function startRename() {
    nextName.value = props.givenName ?? fullName.value;
    renameError.value = '';
    editing.value = true;
    await nextTick();
    const input = row.value?.querySelector<HTMLInputElement>('[data-agent-name] input, input[data-agent-name]');
    input?.focus();
    input?.select();
}
async function endRename() {
    if (saving.value) return;
    editing.value = false;
    renameError.value = '';
    if (answering) {
        answering = false;
        return requested?.done();
    }
    await nextTick();
    row.value?.querySelector<HTMLElement>('[data-agent-menu]')?.focus();
}
async function saveName() {
    const next = nextName.value.trim();
    if (!next || saving.value || !props.rename) return;
    if (next !== props.givenName) {
        saving.value = true;
        renameError.value = '';
        const result = await props.rename(next);
        saving.value = false;
        if (!result.ok) {
            renameError.value = result.error;
            return;
        }
    }
    await endRename();
}
watch(() => canRename.value && !!requested && requested.id.value === props.card.connectedBindingId, asked => {
    if (asked) void startRename();
    else if (answering) editing.value = false;
    answering = asked;
}, { immediate: true });
watch(canRename, can => { if (!can) editing.value = false; });
async function confirmDisconnect(confirm: boolean) {
    disconnecting.value = confirm;
    await nextTick();
    row.value?.querySelector<HTMLElement>(confirm ? '[data-keep-connected]' : '[data-agent-menu]')?.focus();
}

// A closing popover normally returns focus to its trigger. Inline forms take it instead.
function afterMenu(event: Event) {
    if (editing.value || disconnecting.value) {
        event.preventDefault();
        row.value?.querySelector<HTMLElement>('[data-agent-name] input, input[data-agent-name], [data-keep-connected]')?.focus();
    }
}

function cancelDisconnect(event: KeyboardEvent) {
    if (!disconnecting.value || props.busy) return;
    event.stopPropagation();
    event.preventDefault();
    void confirmDisconnect(false);
}

function connect() {
    if (ready.value && !props.busy) emit('connect');
}
</script>

<template>
    <article ref="row" class="connect-row" :class="{ 'connect-row--compact': compact }" :aria-labelledby="`${ids}-title`">
        <header class="connect-row__header" :class="{ 'agent-wide-row': !app && !compact && !editing }">
            <AgentProviderLogo v-if="showLogos" class="connect-row__avatar" :provider="card.agentKey" />
            <AgentAvatar v-else class="connect-row__avatar" :agent-key="card.agentKey" :avatar="card.avatar" :bird="card.bird" :hide-harness="compact"
                :sleeping="presence ? !presence.online : needsSetup && !installing" />
            <form v-if="editing" class="connect-row__rename" data-rename-form @submit.prevent="saveName" @keydown.esc.stop.prevent="endRename">
                <UInput v-model="nextName" size="sm" class="connect-row__name-input" data-agent-name aria-label="Agent name" maxlength="60"
                    autocomplete="off" :aria-invalid="!!renameError" :aria-describedby="renameError ? `${ids}-rename-error` : undefined" />
                <UButton type="submit" size="sm" data-save-name :loading="saving" :disabled="saving || !nextName.trim()">Save</UButton>
                <UButton type="button" color="neutral" variant="ghost" size="sm" data-cancel-rename :disabled="saving" @click="endRename">Cancel</UButton>
            </form>
            <h3 v-show="!editing" :id="`${ids}-title`" class="connect-row__title" :class="{ 'dashboard-list-label': app && !compact }" :title="fullName">{{ fullName }}</h3>
            <p v-show="!editing" class="connect-row__summary" :class="{ 'dashboard-list-description': app && !compact }" role="status" :title="presence?.label">
                <UIcon v-if="failed" :name="iconWarning" class="connect-row__warning" aria-hidden="true" />
                <span v-if="pickerConnected || pickerAction" class="picker-source">On this Mac</span>
                <template v-else>{{ summary }}</template>
            </p>
            <UButton v-if="!app && !compact && !editing" color="neutral" variant="ghost" size="sm" square :aria-label="`About ${fullName}`" title="Details"
                class="connect-row__details size-8 justify-center max-md:px-0!" data-details :aria-expanded="detailsOpen"
                :aria-controls="detailsOpen ? `${ids}-details` : undefined" @click="detailsOpen = !detailsOpen">
                <UIcon aria-hidden="true" :name="iconMore" class="size-4 transition-transform motion-reduce:transition-none" :class="{ 'rotate-180': detailsOpen }" />
            </UButton>
            <!-- Keep the disclosure before the action it reveals in keyboard order. -->
            <button v-if="app && !compact && !editing && !connected" type="button" data-details class="connect-row__hit"
                :aria-label="pickerAction ? `${pickerAction} ${fullName}` : `About ${fullName}`" :aria-expanded="detailsOpen"
                :aria-controls="detailsOpen ? `${ids}-details` : undefined" @click="detailsOpen = !detailsOpen" />
            <span v-if="!editing && (pickerConnected || pickerAction)" class="picker-status dashboard-list-description">
                {{ pickerAction || summary }}
            </span>
            <span v-if="rowChat && !picker && !editing && !disconnecting && !blocked && !busy" aria-hidden="true"
                class="connect-row__chat-hint dashboard-list-description">
                <UIcon :name="iconChat" class="size-4" />{{ quick ? 'New chat' : 'Chat' }}
            </span>
            <template v-if="editing || pickerAction" />
            <UButton v-else-if="installing" size="sm" color="neutral" variant="soft" class="connect-row__action"
                :class="{ invisible: !install!.canCancel }" data-cancel-install :aria-label="`Cancel installing ${fullName}`"
                @click="emit('cancel-install')">Cancel</UButton>
            <UButton v-else-if="failed" size="sm" color="primary" variant="soft" class="connect-row__action" data-retry
                :aria-label="`Try again with ${fullName}`" :disabled="busy" @click="emit('install', false)">Try again</UButton>
            <button v-else-if="rowChat && card.connectedBindingId" type="button" data-open-chat
                class="connect-row__hit" :aria-label="`${quick ? 'New' : 'Open'} chat with ${fullName}`"
                :title="`${quick ? 'New' : 'Open'} chat with ${fullName}`" :aria-busy="busy"
                :disabled="busy || blocked || disconnecting" @click="emit('open-chat', card.connectedBindingId)" />
            <UButton v-else-if="card.connectedBindingId" size="sm" color="neutral" variant="soft" class="connect-row__action"
                :aria-label="`${quick ? 'New' : 'Open'} chat with ${fullName}`" :disabled="busy || blocked" :loading="busy"
                @click="emit('open-chat', card.connectedBindingId)">{{ quick ? 'New chat' : 'Open chat' }}</UButton>
            <template v-else-if="needsSetup">
                <UButton v-if="signingIn" size="sm" color="neutral" variant="soft" class="connect-row__action"
                    data-cancel-sign-in aria-label="Cancel sign-in" @click="emit('cancel-sign-in')">Cancel</UButton>
                <UButton size="sm" v-else-if="installLabel" color="primary" variant="soft"
                    class="connect-row__action" data-install :aria-label="`${installLabel} ${fullName}`" :disabled="busy"
                    :loading="busy" @click="emit('install', installLabel === 'Connect')">{{ installLabel }}</UButton>
                <UButton size="sm" v-else-if="canSignIn" color="primary" variant="soft" class="connect-row__action"
                    data-sign-in :aria-label="app ? `Sign in to ${fullName}` : card.recoveryAction!.label" :disabled="busy || blocked"
                    @click="emit('sign-in')">Sign in</UButton>
                <UButton size="sm" v-else color="neutral" variant="soft" class="connect-row__action" data-setup
                    :aria-label="showSetup ? `Hide setup for ${fullName}` : `Set up ${fullName}`"
                    :aria-expanded="showSetup" :aria-controls="showSetup ? `${ids}-setup` : undefined"
                    @click="setupOpen = !showSetup">{{ showSetup ? 'Hide setup' : 'Set up' }}</UButton>
            </template>
            <UButton size="sm" v-else :color="practice ? 'neutral' : 'primary'" variant="soft"
                class="connect-row__action" data-connect :aria-label="`Connect ${fullName}`"
                :disabled="!ready || busy" :loading="busy" @click="connect">Connect</UButton>
            <template v-if="app && !compact && !editing">
                <UIcon v-if="picker && !connected" :name="iconNext" class="picker-chevron dashboard-list-chevron"
                    :class="{ 'rotate-90': detailsOpen }" aria-hidden="true" />
                <UPopover v-else v-model:open="menuOpen" modal :content="{ align: 'end', sideOffset: 4, collisionPadding: 8, onCloseAutoFocus: afterMenu }">
                    <button type="button" class="agent-row-icon connect-row__menu" data-agent-menu
                        :aria-label="`Actions for ${fullName}`" title="Agent actions" :disabled="disconnecting">
                        <UIcon :name="iconMore" aria-hidden="true" class="size-5" />
                    </button>
                    <template #content>
                        <div class="agent-menu min-w-44" @click="menuOpen = false">
                            <button type="button" class="agent-menu__row" data-agent-facts :aria-expanded="detailsOpen"
                                :aria-controls="detailsOpen ? `${ids}-details` : undefined"
                                @click="detailsOpen = !detailsOpen">{{ detailsOpen ? 'Hide details' : 'Agent details' }}</button>
                            <template v-if="card.connectedBindingId">
                                <button v-if="pluginUpdate && !installing && !failed" type="button" class="agent-menu__row"
                                    data-update-plugin :disabled="busy || blocked" @click="emit('install', false)">Update plugin</button>
                                <button v-if="props.openApp" type="button" class="agent-menu__row" data-open-app
                                    :disabled="opening" @click="openApp">Open {{ harnessName(card.agentKey) }}</button>
                                <button v-if="canRename" type="button" class="agent-menu__row" data-rename-agent
                                    :aria-label="`Rename agent ${fullName}`" @click="startRename">Rename agent</button>
                                <button v-if="changeBird" type="button" class="agent-menu__row" data-change-bird
                                    @click="changeBird(card.connectedBindingId)">Change bird</button>
                                <button type="button" class="agent-menu__row text-(--md-error)" data-disconnect
                                    :aria-label="`Disconnect ${fullName}`" :disabled="busy || blocked" @click="confirmDisconnect(true)">Disconnect</button>
                            </template>
                        </div>
                    </template>
                </UPopover>
            </template>
        </header>

        <div v-if="installing" class="connect-row__progress" role="progressbar" :aria-label="`Installing ${fullName}`"
            aria-valuemin="0" aria-valuemax="100" :aria-valuenow="progress">
            <span :class="{ 'connect-row__progress-unknown': progress === undefined }"
                :style="progress === undefined ? undefined : { inlineSize: `${progress}%` }" />
        </div>

        <p v-if="renameError" :id="`${ids}-rename-error`" role="alert" class="connect-row__error">{{ renameError }}</p>
        <p v-if="error" role="alert" class="connect-row__error">{{ error }}</p>
        <p v-if="openError" role="alert" class="connect-row__error">{{ openError }}</p>

        <div v-if="showSetup" :id="`${ids}-setup`" class="connect-row__setup">
            <p>{{ card.prerequisiteHint }} {{ card.recoveryAction?.instructions }}</p>
            <AgentCommand v-if="card.recoveryAction?.displayCommand" :command="card.recoveryAction.displayCommand" />
            <UButton size="sm" color="primary" variant="soft" class="self-start" :loading="busy" :disabled="busy || blocked"
                @click="emit('check-again')">Check again</UButton>
        </div>

        <label v-if="!pickerAction && !connected && !needsSetup && existingProject" class="connect-row__consent">
            <input v-model="confirmed" type="checkbox" data-consent="folder" />
            <span>Let {{ product }} read and change files in <code>{{ folder }}</code></span>
        </label>

        <dl v-if="detailsOpen" :id="`${ids}-details`" class="connect-row__facts">
            <template v-for="[label, value] in facts" :key="label">
                <dt>{{ label }}</dt>
                <dd>{{ value }}</dd>
            </template>
            <dt>Folder</dt>
            <dd><code :title="folder">{{ folder.replace(/^\/(Users|home)\/[^/]+(?=\/)/, '~') }}</code></dd>
            <template v-if="card.installedVersion || card.versionWarning">
                <dt>Version</dt>
                <dd>
                    <span v-if="card.installedVersion" data-version>{{ card.installedVersion }}</span>
                    <span v-if="card.versionWarning" class="connect-row__version-note" role="note">{{ card.versionWarning }}</span>
                </dd>
            </template>
        </dl>
        <div v-if="disconnecting && card.connectedBindingId" class="connect-row__disconnect"
            @keydown.esc="cancelDisconnect">
            <p :id="`${ids}-disconnect`">Disconnect {{ fullName }}? Your files and sign-in won’t change. Reconnect to see your chats again.</p>
            <UButton size="sm" color="error" data-confirm-disconnect :loading="busy" :disabled="busy"
                :aria-describedby="`${ids}-disconnect`"
                @click="emit('disconnect', card.connectedBindingId)">Disconnect</UButton>
            <UButton size="sm" color="neutral" variant="ghost" data-keep-connected :disabled="busy"
                :aria-describedby="`${ids}-disconnect`" @click="confirmDisconnect(false)">Keep connected</UButton>
        </div>
    </article>
</template>

<style scoped>
.connect-row__chat-hint { display: none; }
@container (min-width: 24rem) {
    .connect-row__chat-hint {
        display: inline-flex;
        grid-area: action;
        align-self: center;
        align-items: center;
        gap: 0.375rem;
        pointer-events: none;
        opacity: 0;
    }
    .connect-row__header:has([data-open-chat]:is(:hover, :focus-visible)) .connect-row__chat-hint { opacity: 1; }
}
.connect-row__hit { position: absolute; inset: -12px -14px; cursor: pointer; }
.connect-row__hit:disabled { cursor: default; }
.connect-row__hit[aria-busy=true] { cursor: progress; }
.connect-row__hit:focus-visible { outline: 2px solid var(--md-focus-ring); outline-offset: -2px; }
.connect-row__menu { position: relative; grid-area: details; align-self: center; }
.dashboard-list-row:has(.connect-row__hit:enabled:is(:hover, :focus-visible)) { background: var(--md-surface-hover); }
.connect-row__warning { width: 0.875rem; height: 0.875rem; margin-inline-end: 0.25rem; vertical-align: -0.125rem; color: var(--md-error); }
/* Stretch the disclosure over the header, keeping the separate action above it. */
.connect-row__details { position: static; scale: none !important; grid-area: details; align-self: center; background: transparent !important; color: var(--md-on-surface-variant); }
.connect-row__details::after { content: ''; position: absolute; inset: 0; cursor: pointer; border-radius: var(--md-border-radius-small); }
.connect-row__details:focus-visible::after { outline: 2px solid var(--md-focus-ring); }
.connect-row__rename { position: relative; z-index: 1; display: flex; grid-column: 2 / -1; grid-row: 1 / -1; align-items: center; gap: 0.375rem; min-width: 0; }
.connect-row__name-input { flex: 1; min-width: 0; }
.connect-row__progress {
    position: absolute;
    inset-inline: 3.25rem 0;
    bottom: 0.25rem;
    height: 2px;
    overflow: hidden;
    border-radius: var(--app-radius-pill, 9999px);
    background: color-mix(in srgb, var(--md-primary) 16%, transparent);
}
.connect-row__progress span { display: block; height: 100%; border-radius: inherit; background: var(--md-primary); transition: inline-size var(--app-motion-duration-slow, 400ms) var(--app-motion-easing-standard, ease); }
.connect-row__progress-unknown { width: 35%; }
@media (prefers-reduced-motion: no-preference) {
    .connect-row__progress-unknown { animation: connect-row-working 1.6s ease-in-out infinite; }
}
@keyframes connect-row-working {
    from { transform: translateX(-100%); }
    to { transform: translateX(290%); }
}
.connect-row__setup { display: flex; flex-direction: column; gap: 0.625rem; font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.connect-row__setup p { margin: 0; }
.connect-row__consent { display: flex; align-items: flex-start; gap: 0.5rem; padding-block: 0.375rem; font-size: 0.8125rem; overflow-wrap: anywhere; cursor: pointer; }
.connect-row__consent input { width: 1.125rem; height: 1.125rem; flex: none; margin-top: 0.0625rem; accent-color: var(--md-primary); }
.connect-row__facts { display: grid; grid-template-columns: 5rem 1fr; gap: 0.375rem 0.75rem; margin: 0; font-size: 0.8125rem; }
.connect-row__facts dt { color: var(--md-on-surface-variant); }
.connect-row__facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.connect-row__disconnect { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.connect-row__disconnect p { flex-basis: 100%; margin: 0; font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.connect-row__version-note { display: block; color: var(--md-on-surface-variant); }
.connect-row__error { margin: 0; font-size: 0.8125rem; color: var(--md-error); }
</style>
