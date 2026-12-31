<script setup lang="ts">
/** The cloud agents inside "Add agent". Choosing one takes the whole dialog until it is done. */
import { computed, nextTick, onMounted, ref } from 'vue';
import { useIcon } from '~/composables/useIcon';
import AgentProviderLogo from '../AgentProviderLogo.vue';
import DesktopAccountItem from '~/features/desktop/DesktopAccountItem.vue';
import { providerName } from '~/composables/agents/cloud/cloudAgents';
import { openCloudChat, useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import type { CloudProvider } from '~~/shared/mcp/cloud-agents';
import CloudAgentSetup from './CloudAgentSetup.vue';

/** A provider is being set up, so the rest of the dialog steps aside. */
const props = defineProps<{ localMac?: boolean; picker?: boolean; hideChoices?: boolean }>();
const active = defineModel<boolean>('active', { required: true });
const emit = defineEmits<{ close: [] }>();
const cloud = useCloudAgents();
const iconBack = useIcon('ui.chevron.left');
const iconNext = useIcon('ui.chevron.right');
const viewOnly = useViewOnlyAccess();
onMounted(() => void cloud.load());

/** Only agents there are instructions for. */
const READY: CloudProvider[] = ['chatgpt', 'grok', 'muse'];
const localChoices = (['chatgpt', 'muse', 'grok'] as const).map(provider => ({
    provider, name: providerName(provider), trial: false, unfinished: undefined,
}));
const choices = computed(() => viewOnly.value ? [] : props.localMac ? localChoices : cloud.state.providers.filter(({ provider, setup }) => READY.includes(provider) && (provider !== 'muse' || !!setup))
    .map(({ provider, trial }) => ({
        provider, trial, name: providerName(provider),
        unfinished: cloud.state.agents.find(a => a.provider === provider && !['active', 'revoked'].includes(a.status))?.id,
    })));
defineExpose({ hasChoices: computed(() => choices.value.length > 0) });
const REASONS = {
    off: '', no_sign_in: 'Cloud agents aren’t set up on this OR3 server yet.',
    no_store: 'This OR3 server can’t keep cloud agent chats yet.',
    no_https: 'Cloud agents need this OR3 server to have a secure public address.',
};
const reason = computed(() => cloud.state.unavailable && REASONS[cloud.state.unavailable]);

const chosen = ref<CloudProvider>();
const rows = ref<HTMLElement>();
const heading = ref<HTMLElement>();
async function back() {
    const provider = chosen.value;
    chosen.value = undefined;
    agentId.value = undefined;
    active.value = false;
    await nextTick();
    rows.value?.querySelector<HTMLButtonElement>(`[data-provider="${provider}"]`)?.focus();
}
const agentId = ref<string>();
function choose(provider: CloudProvider, unfinished?: string) {
    agentId.value = unfinished;
    chosen.value = provider;
    active.value = true;
    void nextTick(() => heading.value?.focus());
}
function openChat(id: string) {
    emit('close');
    void openCloudChat(id, true);
}
</script>

<template>
    <div v-if="active && chosen" class="cloud-flow">
        <UButton color="neutral" variant="ghost" size="sm" :icon="iconBack"
            class="self-start -ms-2.5" data-back-agents @click="back">All agents</UButton>
        <section v-if="localMac" class="cloud-intro" data-cloud-intro>
            <h3 ref="heading" tabindex="-1" class="cloud-intro__title">Connect {{ providerName(chosen) }}</h3>
            <ol class="cloud-intro__steps">
                <li>Sign in to an OR3 server that supports {{ providerName(chosen) }}.</li>
                <li>In <strong>Agents</strong>, choose <strong>Add agent</strong> and select {{ providerName(chosen) }}.</li>
                <li>{{ chosen === 'grok' ? 'Add a custom connector in Grok Bot with the server URL and client ID, then approve the connection.' : chosen === 'chatgpt' ? 'Add the server URL to ChatGPT Plugins and approve the connection.' : 'Paste the setup prompt into Muse and approve the connection.' }}</li>
            </ol>
            <div class="cloud-intro__sign-in">
                <DesktopAccountItem primary @click="emit('close')" />
            </div>
        </section>
        <CloudAgentSetup v-else v-model:agent-id="agentId" :provider="chosen" @open-chat="openChat" @done="emit('close')" />
    </div>
    <div v-else-if="picker && choices.length" v-show="!hideChoices" ref="rows" class="cloud-add">
        <button v-for="{ provider, name, trial, unfinished } in choices" :key="provider" type="button"
            class="dashboard-list-row" :aria-label="unfinished ? 'Continue setting up ' + name : 'Set up ' + name"
            :data-provider="provider" @click="choose(provider, unfinished)">
            <AgentProviderLogo :provider="provider" />
            <span class="dashboard-list-text">
                <span class="dashboard-list-label">{{ name }}</span>
                <span class="dashboard-list-description">
                    <span class="picker-source">Cloud</span><span v-if="trial">Trial</span>
                </span>
            </span>
            <span class="dashboard-list-description">{{ unfinished ? 'Continue' : 'Connect' }}</span>
            <UIcon :name="iconNext" class="dashboard-list-chevron" aria-hidden="true" />
        </button>
    </div>
    <div v-else-if="choices.length" ref="rows" class="cloud-add">
        <h3 class="text-sm font-medium text-muted">Cloud</h3>
        <div v-for="{ provider, name, trial, unfinished } in choices" :key="provider" class="cloud-add__row">
            <AgentProviderLogo :provider="provider" />
            <span class="cloud-add__name">{{ name }}<span v-if="trial" class="cloud-add__summary ms-2">Trial</span></span>
            <UButton color="primary" variant="soft" size="sm" class="cloud-add__action"
                :aria-label="unfinished ? 'Continue setting up ' + name : 'Set up ' + name"
                :data-provider="provider" @click="choose(provider, unfinished)">
                {{ unfinished ? 'Continue' : 'Set up' }}
            </UButton>
        </div>
    </div>
    <p v-else-if="reason" class="cloud-add__reason">{{ reason }}</p>
</template>

<style scoped>
.cloud-flow, .cloud-intro {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    color: var(--md-on-surface);
}
.cloud-intro__title { margin: 0; font-size: 1.0625rem; font-weight: 600; line-height: 1.35; outline: none; }
.cloud-intro__steps {
    display: grid;
    gap: 0.75rem;
    margin: 0;
    padding-inline-start: 1.25rem;
    list-style: decimal;
    font-size: 0.875rem;
    line-height: 1.5;
}
.cloud-intro__sign-in { margin-block-start: 0.5rem; }
.cloud-intro__steps li { padding-inline-start: 0.25rem; }
.cloud-intro__steps li::marker { color: var(--md-on-surface-variant); }
.cloud-intro__steps strong { font-weight: 600; }
.cloud-add { container-type: inline-size; }
.cloud-add:has(> h3):not(:first-child) { margin-block-start: 1.5rem; }
.cloud-add > h3 { margin: 0 0 0.5rem; }
.cloud-add__row {
    position: relative;
    display: flex;
    align-items: center;
    min-height: 4rem;
    gap: 0.75rem;
    color: var(--md-on-surface);
}
.cloud-add__name { flex: 1; min-width: 0; overflow-wrap: anywhere; font-size: 1rem; font-weight: 600; line-height: 1.3; }
.cloud-add__summary, .cloud-add__reason { margin: 0; font-size: 0.8125rem; line-height: 1.4; font-weight: 400; color: var(--md-on-surface-variant); }
.cloud-add__row .cloud-add__action { position: static; scale: none !important; min-width: 6rem; min-height: 2rem; justify-content: center; }
.cloud-add__action::after { content: ''; position: absolute; inset: 0; cursor: pointer; border-radius: var(--md-border-radius-small); }
.cloud-add__row:hover { background: var(--md-surface-hover); border-radius: var(--md-border-radius-small); }
.cloud-add__action:focus-visible::after { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring); }
/* Match the local rows' disclosure column only where it is present. */
@container (min-width: 18.51rem) {
    :is(.desktop-agents, .agent-connect):has(.connect-row__details) + .cloud-add .cloud-add__action { margin-inline-end: 2.5rem; }
}
@container (max-width: 24rem) {
    .cloud-add__row .cloud-add__action { min-width: 5.5rem; }
}
</style>
