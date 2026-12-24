<script setup lang="ts">
/** One row: who it is, one plain sentence, one action. The rest waits behind Details. */
import { computed, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import AgentAvatar from './AgentAvatar.vue';
import AgentCommand from './AgentCommand.vue';
import type { DetectedAgentCard } from '~~/shared/agents/types';

const props = defineProps<{
    card: DetectedAgentCard;
    presence?: { online: boolean; label: string };
    /** The personal opt-in, offered once above the rows. */
    userEnabled: boolean;
    busy?: boolean;
    /** Its own sign-in page is open. */
    signingIn?: boolean;
    /** OR3 can't start its sign-in here, so only the command helps. */
    manualSignIn?: boolean;
    error?: string;
}>();
const emit = defineEmits<{
    connect: [];
    'check-again': [];
    'sign-in': [];
    'cancel-sign-in': [];
    'open-chat': [bindingId: string];
}>();

const ids = useId();
const confirmed = ref(false);
const iconMore = useIcon('ui.chevron.down');
const detailsOpen = ref(false);
const setupOpen = ref(false);
const connected = computed(() => !!props.card.connectedBindingId);

const practice = computed(() => props.card.agentKey === 'simulated');
const name = computed(() => practice.value ? 'Practice agent' : props.card.displayName);
const fullName = computed(() => props.card.profileId === 'default' ? name.value : `${name.value} · ${props.card.profileLabel}`);
const needsSetup = computed(() => !connected.value && props.card.status === 'missing_prerequisite');
const canSignIn = computed(() => props.card.recoveryAction?.kind === 'sign_in' && !!props.card.recoveryAction.methodId &&
    !props.manualSignIn);
const showSetup = computed(() => needsSetup.value && !canSignIn.value && (setupOpen.value || props.manualSignIn));
const folder = computed(() => props.card.workingDirectory.path);
const existingProject = computed(() => !props.card.workingDirectory.isDefaultSafeDir);
watch(folder, () => { confirmed.value = false; });

const SETUP = { install: 'Not installed yet.', sign_in: 'Sign in to use it.', enable_plugin: 'One step left.', update: 'Needs an update.' };
/** Before connecting, this sentence is what the owner agrees to: whose account, and what it can reach. */
const summary = computed(() => {
    if (connected.value) return props.presence && !props.presence.online ? props.presence.label.split(' · ')[0] : 'Connected';
    if (props.signingIn) return 'Finish signing in on the page that opened.';
    if (needsSetup.value) return SETUP[props.card.recoveryAction?.kind ?? 'enable_plugin'];
    if (practice.value) return 'Try it out. Nothing leaves this computer.';
    return `Uses your ${name.value} account and permissions.`;
});
const facts = computed(() => {
    const account = props.card.billingAccountSummary?.replace(/^Managed by your agent · /, '');
    return [
        ['Computer', props.card.hostName],
        ['Account', account?.replace(/^./, letter => letter.toUpperCase())],
        ['Privacy', props.card.dataDestinationSummary],
        ['Access', props.card.effectiveAccessSummary],
    ].filter(([, value]) => value);
});

const ready = computed(() => props.userEnabled && (!existingProject.value || confirmed.value));

function connect() {
    if (ready.value && !props.busy) emit('connect');
}
</script>

<template>
    <article class="connect-row" :aria-labelledby="`${ids}-title`">
        <header class="connect-row__header">
            <AgentAvatar :agent-key="card.agentKey" :sleeping="presence ? !presence.online : needsSetup" />
            <div class="connect-row__identity">
                <h3 :id="`${ids}-title`" class="connect-row__title" :title="fullName">{{ fullName }}</h3>
                <p class="connect-row__summary" role="status" :title="presence?.label">{{ summary }}</p>
            </div>
            <UButton color="neutral" variant="ghost" size="sm" square :aria-label="`About ${fullName}`" title="Details"
                data-details :aria-expanded="detailsOpen" :aria-controls="detailsOpen ? `${ids}-details` : undefined"
                @click="detailsOpen = !detailsOpen">
                <UIcon :name="iconMore" class="size-4 transition-transform motion-reduce:transition-none" :class="{ 'rotate-180': detailsOpen }" />
            </UButton>
            <UButton v-if="card.connectedBindingId" color="neutral" variant="soft" class="connect-row__action"
                :aria-label="`Open chat with ${fullName}`" @click="emit('open-chat', card.connectedBindingId)">Open chat</UButton>
            <template v-else-if="needsSetup">
                <UButton v-if="canSignIn && signingIn" color="neutral" variant="soft" class="connect-row__action"
                    data-cancel-sign-in aria-label="Cancel sign-in" @click="emit('cancel-sign-in')">Cancel</UButton>
                <UButton v-else-if="canSignIn" color="primary" class="connect-row__action" data-sign-in
                    :aria-label="card.recoveryAction!.label" :disabled="busy" @click="emit('sign-in')">Sign in</UButton>
                <UButton v-else-if="!showSetup" color="neutral" variant="soft" class="connect-row__action" data-setup
                    :aria-label="`Set up ${fullName}`" @click="setupOpen = true">Set up</UButton>
            </template>
            <UButton v-else :color="practice ? 'neutral' : 'primary'" :variant="practice ? 'soft' : 'solid'"
                class="connect-row__action" data-connect :aria-label="`Connect ${fullName}`"
                :disabled="!ready || busy" :loading="busy" @click="connect">Connect</UButton>
        </header>

        <p v-if="error" role="alert" class="connect-row__error">{{ error }}</p>

        <div v-if="showSetup" class="connect-row__setup">
            <p>{{ card.prerequisiteHint }} {{ card.recoveryAction?.instructions }}</p>
            <AgentCommand v-if="card.recoveryAction?.displayCommand" :command="card.recoveryAction.displayCommand" />
            <UButton color="primary" class="self-start" :loading="busy" :disabled="busy"
                @click="emit('check-again')">Check again</UButton>
        </div>

        <label v-if="!connected && !needsSetup && existingProject" class="connect-row__consent">
            <input v-model="confirmed" type="checkbox" data-consent="folder" />
            <span>Let {{ name }} read and change files in <code>{{ folder }}</code></span>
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
    </article>
</template>

<style scoped>
.connect-row { display: flex; flex-direction: column; gap: 0.75rem; padding: 0.875rem 0; color: var(--md-on-surface); }
.connect-row:first-child { padding-top: 0; }
.connect-row + .connect-row { border-top: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent); }
.connect-row__header { display: flex; align-items: center; gap: 0.5rem; }
.connect-row__identity { flex: 1; min-width: 0; margin-inline-start: 0.25rem; }
.connect-row__title { margin: 0; font-size: 1rem; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
.connect-row__summary { margin: 0; font-size: 0.8125rem; line-height: 1.4; color: var(--md-on-surface-variant); overflow-wrap: anywhere; }
.connect-row__action { flex: none; min-width: 6.25rem; min-height: 2.25rem; justify-content: center; }
.connect-row__setup { display: flex; flex-direction: column; gap: 0.625rem; font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.connect-row__setup p { margin: 0; }
.connect-row__consent { display: flex; align-items: flex-start; gap: 0.5rem; font-size: 0.8125rem; overflow-wrap: anywhere; }
.connect-row__consent input { width: 1.125rem; height: 1.125rem; flex: none; margin-top: 0.0625rem; accent-color: var(--md-primary); }
.connect-row__facts { display: grid; grid-template-columns: 5rem 1fr; gap: 0.375rem 0.75rem; margin: 0; font-size: 0.8125rem; }
.connect-row__facts dt { color: var(--md-on-surface-variant); }
.connect-row__facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.connect-row__version-note { display: block; color: var(--md-on-surface-variant); }
.connect-row__error { margin: 0; font-size: 0.8125rem; color: var(--md-error); }
</style>
