<script setup lang="ts">
/** The cloud agents inside "Add agent". Choosing one takes the whole dialog until it is done. */
import { computed, nextTick, onMounted, ref } from 'vue';
import AgentAvatar from '~/components/agents/AgentAvatar.vue';
import DesktopAccountItem from '~/features/desktop/DesktopAccountItem.vue';
import { providerName } from '~/composables/agents/cloud/cloudAgents';
import { openCloudChat, useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import type { CloudProvider } from '~~/shared/mcp/cloud-agents';
import CloudAgentSetup from './CloudAgentSetup.vue';

/** A provider is being set up, so the rest of the dialog steps aside. */
const props = defineProps<{ localMac?: boolean }>();
const active = defineModel<boolean>('active', { required: true });
const emit = defineEmits<{ close: [] }>();
const cloud = useCloudAgents();
const viewOnly = useViewOnlyAccess();
onMounted(() => void cloud.load());

/** Only agents there are instructions for. */
const READY: CloudProvider[] = ['chatgpt', 'grok', 'muse'];
const localChoices = (['chatgpt', 'muse'] as const).map(provider => ({
    provider, name: providerName(provider), trial: false, unfinished: undefined,
}));
const choices = computed(() => viewOnly.value ? [] : props.localMac ? localChoices : cloud.state.providers.filter(({ provider, setup }) => READY.includes(provider) && (provider !== 'muse' || !!setup))
    .map(({ provider, trial }) => ({
        provider, trial, name: providerName(provider),
        unfinished: cloud.state.agents.find(a => a.provider === provider && !['active', 'revoked'].includes(a.status))?.id,
    })));
const REASONS = {
    off: '', no_sign_in: 'Cloud agents aren’t set up on this OR3 server yet.',
    no_store: 'This OR3 server can’t keep cloud agent chats yet.',
    no_https: 'Cloud agents need this OR3 server to have a secure public address.',
};
const reason = computed(() => cloud.state.unavailable && REASONS[cloud.state.unavailable]);

const chosen = ref<CloudProvider>();
const rows = ref<HTMLElement>();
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
}
function openChat(id: string) {
    emit('close');
    void openCloudChat(id, true);
}
</script>

<template>
    <template v-if="active && chosen">
        <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-chevron-left" data-back-agents @click="back">All agents</UButton>
        <div v-if="localMac" class="space-y-3" data-cloud-intro>
            <h3 class="font-medium">Connect {{ providerName(chosen) }}</h3>
            <ol class="list-decimal ps-5 space-y-2 text-sm">
                <li>Sign in to an OR3 server that supports {{ providerName(chosen) }}.</li>
                <li>In Agents, choose Add agent and select {{ providerName(chosen) }}.</li>
                <li>{{ chosen === 'chatgpt' ? 'Add the server URL to ChatGPT Plugins and approve the connection.' : 'Paste the setup prompt into Muse and approve the connection.' }}</li>
            </ol>
            <DesktopAccountItem @click="emit('close')" />
        </div>
        <CloudAgentSetup v-else v-model:agent-id="agentId" :provider="chosen" @open-chat="openChat" @done="emit('close')" />
    </template>
    <div v-else-if="choices.length" ref="rows" class="cloud-add">
        <h3 class="text-sm font-medium text-muted">Cloud</h3>
        <button v-for="{ provider, name, trial, unfinished } in choices" :key="provider" type="button" class="cloud-add__row"
            :data-provider="provider" @click="choose(provider, unfinished)">
            <AgentAvatar :agent-key="provider" />
            <span class="cloud-add__copy">
                <span class="cloud-add__name">{{ name }}<span v-if="trial" class="cloud-add__summary ms-2">Trial</span></span>
            </span>
            <span class="cloud-add__action">{{ unfinished ? 'Continue' : 'Set up' }}</span>
        </button>
    </div>
    <p v-else-if="reason" class="cloud-add__reason">{{ reason }}</p>
</template>

<style scoped>
.cloud-add__row {
    display: flex;
    width: 100%;
    min-height: 3.75rem;
    align-items: center;
    gap: 0.75rem;
    padding: 0.625rem 0;
    border: 0;
    background: none;
    color: var(--md-on-surface);
    text-align: start;
    cursor: pointer;
}
.cloud-add__row:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); outline-offset: 2px; border-radius: var(--md-border-radius-small); }
.cloud-add__copy { display: flex; min-width: 0; flex: 1; flex-direction: column; }
.cloud-add__name { font-size: 1rem; font-weight: 600; line-height: 1.3; }
.cloud-add__summary, .cloud-add__reason { margin: 0; font-size: 0.8125rem; line-height: 1.4; color: var(--md-on-surface-variant); }
/* Looks like the buttons of the rows beside it. The whole row is the button. */
.cloud-add__action { display: inline-flex; min-width: 6.25rem; min-height: 2.25rem; flex: none; align-items: center; justify-content: center; border-radius: var(--md-border-radius); background: color-mix(in srgb, var(--md-primary) 12%, transparent); color: var(--md-primary); font-size: 0.875rem; font-weight: 500; }
.cloud-add__row:hover { background: var(--md-surface-hover); border-radius: var(--md-border-radius); }
.cloud-add__row:hover .cloud-add__action { background: color-mix(in srgb, var(--md-primary) 20%, transparent); }
</style>
