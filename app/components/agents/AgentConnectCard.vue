<script setup lang="ts">
/** One card, one Connect action. Nothing to configure, nothing hidden. */
import { computed, ref, useId, watch } from 'vue';
import AgentAvatar from './AgentAvatar.vue';
import AgentCommand from './AgentCommand.vue';
import type { DetectedAgentCard } from '~~/shared/agents/types';

const props = defineProps<{
    card: DetectedAgentCard;
    presence?: { online: boolean; label: string };
    /** The personal opt-in. Offered inline so setup stays on this card. */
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
    'enable-agents': [];
    'check-again': [];
    'sign-in': [];
    'cancel-sign-in': [];
    'open-chat': [bindingId: string];
}>();

const ids = useId();
const confirmed = ref(false);

const name = computed(() => props.card.displayName);
const needsSetup = computed(() => props.card.status === 'missing_prerequisite');
const canSignIn = computed(() => props.card.recoveryAction?.kind === 'sign_in' && !!props.card.recoveryAction.methodId &&
    !props.manualSignIn);
const profile = computed(() => (props.card.profileId === 'default' ? '' : props.card.profileLabel));
const folder = computed(() => props.card.workingDirectory.path);
const existingProject = computed(() => !props.card.workingDirectory.isDefaultSafeDir);
watch(folder, () => { confirmed.value = false; });

const ready = computed(() =>
    props.userEnabled && !needsSetup.value && (!existingProject.value || confirmed.value));

function connect() {
    if (ready.value && !props.busy) emit('connect');
}
</script>

<template>
    <article class="connect-card" :aria-labelledby="`${ids}-title`">
        <header class="connect-card__header">
            <AgentAvatar :agent-key="card.agentKey" :sleeping="presence ? !presence.online : needsSetup" />
            <div class="min-w-0">
                <h3 :id="`${ids}-title`" class="connect-card__title">{{ name }}</h3>
                <p class="connect-card__host">On {{ card.hostName }}</p>
            </div>
            <span v-if="profile" class="connect-card__badge">Profile: {{ profile }}</span>
            <span v-if="card.agentKey === 'simulated'" class="connect-card__badge">Practice</span>
        </header>

        <dl class="connect-card__facts">
            <dt>Works in</dt>
            <dd>
                <code>{{ folder }}</code>
                <span v-if="!existingProject" class="connect-card__safe">Separate OR3 folder</span>
            </dd>
            <dt>Account</dt>
            <dd><strong class="connect-card__managed">Managed by your agent.</strong> {{ card.billingAccountSummary }}</dd>
            <dt>Data goes to</dt>
            <dd>{{ card.dataDestinationSummary }}</dd>
            <dt>Can do</dt>
            <dd>{{ card.effectiveAccessSummary }}</dd>
            <template v-if="card.installedVersion">
                <dt>Version</dt>
                <dd data-version>{{ card.installedVersion }}</dd>
            </template>
        </dl>

        <p v-if="card.versionWarning" class="connect-card__warning" role="note">{{ card.versionWarning }}</p>

        <div v-if="card.connectedBindingId" class="connect-card__footer">
            <p class="connect-card__note" role="status">{{ presence && !presence.online ? presence.label : 'Already connected.' }}</p>
            <UButton color="neutral" variant="soft" class="connect-card__cta"
                @click="emit('open-chat', card.connectedBindingId)">Open chat</UButton>
        </div>

        <div v-else-if="needsSetup" class="connect-card__setup" role="status">
            <p class="connect-card__setup-title">{{ card.prerequisiteHint || 'One step is left.' }}</p>
            <template v-if="canSignIn">
                <p v-if="signingIn" class="connect-card__note">Finish on the browser page it opened on {{ card.hostName }}.</p>
                <p v-if="error" role="alert" class="connect-card__error">{{ error }}</p>
                <UButton v-if="signingIn" color="neutral" variant="soft" class="connect-card__cta" data-cancel-sign-in
                    @click="emit('cancel-sign-in')">Cancel sign-in</UButton>
                <UButton v-else color="primary" class="connect-card__cta" data-sign-in :disabled="busy"
                    @click="emit('sign-in')">{{ card.recoveryAction!.label }}</UButton>
            </template>
            <template v-else>
                <p v-if="card.recoveryAction" class="connect-card__note">
                    <strong>{{ card.recoveryAction.label }}.</strong> {{ card.recoveryAction.instructions }}
                </p>
                <AgentCommand v-if="card.recoveryAction?.displayCommand" :command="card.recoveryAction.displayCommand" />
                <p class="connect-card__note">Your existing {{ name }} setup is left as it is.</p>
                <UButton color="primary" class="connect-card__cta" :loading="busy" :disabled="busy"
                    @click="emit('check-again')">Check again</UButton>
            </template>
        </div>

        <template v-else>
            <label v-if="existingProject" class="connect-card__consent">
                <input v-model="confirmed" type="checkbox" data-consent="folder" />
                <span>Let {{ name }} work in <code>{{ folder }}</code>. It can read and change files there.</span>
            </label>
            <p class="connect-card__note">{{ card.workingDirectory.accessScopeLabel }}</p>

            <div v-if="!userEnabled" class="connect-card__optin">
                <div class="min-w-0">
                    <p class="connect-card__setup-title">Turn on Agents (Experimental)</p>
                    <p class="connect-card__note">Your choice for this experiment. It doesn’t connect anything yet.</p>
                </div>
                <USwitch aria-label="Turn on Agents (Experimental)" :model-value="false" :disabled="busy"
                    @update:model-value="emit('enable-agents')" />
            </div>

            <p v-if="error" role="alert" class="connect-card__error">{{ error }}</p>

            <UButton color="primary" size="lg" class="connect-card__cta" data-connect
                :disabled="!ready || busy" :loading="busy" @click="connect">
                {{ card.connectButtonLabel || `Connect ${name} on ${card.hostName}` }}
            </UButton>
        </template>
    </article>
</template>

<style scoped>
.connect-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
    border: var(--md-border-width, 1px) solid var(--md-outline-variant);
    border-radius: var(--md-border-radius-large, 0.875rem);
    background: var(--md-surface);
    color: var(--md-on-surface);
}
.connect-card__header { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }
.connect-card__title { margin: 0; font-size: 1rem; font-weight: 600; }
.connect-card__host { margin: 0; font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.connect-card__badge {
    border: var(--md-border-width, 1px) solid var(--md-outline-variant);
    border-radius: 999px;
    padding: 0.125rem 0.5rem;
    font-size: 0.75rem;
    color: var(--md-on-surface-variant);
}
.connect-card__facts { display: grid; grid-template-columns: 6.5rem 1fr; gap: 0.375rem 0.75rem; margin: 0; font-size: 0.8125rem; }
.connect-card__facts dt { color: var(--md-on-surface-variant); }
.connect-card__facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.connect-card__safe { margin-inline-start: 0.5rem; font-size: 0.75rem; color: var(--md-success, #15803d); }
.connect-card__managed { font-weight: 600; }
.connect-card__warning {
    margin: 0;
    padding: 0.5rem 0.75rem;
    border: var(--md-border-width, 1px) solid color-mix(in srgb, var(--md-warning, #b45309) 65%, transparent);
    border-radius: var(--md-border-radius, 0.625rem);
    background: color-mix(in srgb, var(--md-warning, #b45309) 7%, var(--md-surface));
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
}
.connect-card__footer { display: flex; flex-direction: column; gap: 0.5rem; }
.connect-card__setup {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.75rem;
    border-radius: var(--md-border-radius, 0.625rem);
    background: var(--md-surface-container-low, var(--md-surface));
}
.connect-card__setup-title { margin: 0; font-size: 0.875rem; font-weight: 600; }
.connect-card__note { margin: 0; font-size: 0.75rem; color: var(--md-on-surface-variant); }
.connect-card__consent { display: flex; align-items: flex-start; gap: 0.5rem; font-size: 0.8125rem; overflow-wrap: anywhere; }
.connect-card__consent input { width: 1.125rem; height: 1.125rem; flex: none; margin-top: 0.0625rem; accent-color: var(--md-primary); }
.connect-card__optin { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; padding: 0.75rem; border-radius: var(--md-border-radius, 0.625rem); background: var(--md-surface-container-low, var(--md-surface)); }
.connect-card__cta { width: 100%; min-height: 2.75rem; justify-content: center; }
.connect-card__error { margin: 0; font-size: 0.8125rem; color: var(--md-error); }
@media (max-width: 420px) {
    .connect-card__facts { grid-template-columns: 1fr; gap: 0.125rem; }
    .connect-card__facts dd { margin-bottom: 0.375rem; }
}
</style>
