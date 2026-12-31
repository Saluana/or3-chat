<script setup lang="ts">
import { computed, provide, ref, watch } from 'vue';
import { until } from '@vueuse/core';
import AppModal from '~/components/ui/AppModal.vue';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { inAddAgent } from './AgentProviderLogo.vue';
import AgentConnectList from './AgentConnectList.vue';
import AgentCommand from './AgentCommand.vue';
import AgentListSkeleton from './AgentListSkeleton.vue';
import CloudAgentAdd from './cloud/CloudAgentAdd.vue';
import { useCloudOffered } from '~/composables/agents/cloud/useCloudAgents';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import DesktopAgentList from '~/features/desktop/DesktopAgentList.vue';
import { desktopBridge } from '~/features/desktop/shell';
import { useAgentCardActions } from '~/features/desktop/useAgentCardActions';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ 'update:open': [open: boolean]; 'open-thread': [threadId: string] }>();

provide(inAddAgent, true);
const session = useAgentSession();
const access = useAgentAccess();
/** The Mac app's own rows: they can install, and there is nothing to switch on first. */
const inApp = !!desktopBridge();
const unreachable = computed(() => ['reconnecting', 'idle', 'disabled'].includes(session.state.status));
const userEnabled = computed(() => session.state.host?.userEnabled === true);
const found = computed(() => session.state.detected.length > 0);
const enabling = ref(false);
/** A cloud agent is being set up. */
const cloudSetup = ref(false);
const linked = useLinkedDevice();
const cloudOffered = useCloudOffered();
/** The agents of this computer, which only it can add. */
const showLocal = computed(() => !cloudSetup.value && !linked &&
    (!cloudOffered.value || access.trustedClient || access.visible.value));
const macPicker = inApp || !!linked?.showAgents;
const pickerTitle = ref<HTMLElement>();
function focusPicker(event: Event) {
    if (!pickerTitle.value) return;
    event.preventDefault();
    pickerTitle.value.focus();
}
const cloudList = ref<InstanceType<typeof CloudAgentAdd>>();
const filters = { all: 'All', mac: 'On this Mac', cloud: 'Cloud' } as const;
const filter = ref<keyof typeof filters>('all');
const canFilter = computed(() => macPicker && (showLocal.value || !!linked?.showAgents) && cloudList.value?.hasChoices);
const source = computed(() => canFilter.value ? filter.value : 'all');
const scan = ref<'opening' | 'checking'>();
// A signed-in workspace cannot inspect this Mac's installation list. Keep
// that choice visible beside hosted agents and let the native panel own it.
function openMac() {
    if (!linked?.showAgents) return;
    emit('update:open', false);
    linked.showAgents();
}
const actions = useAgentCardActions(openThread);
const { errors } = actions;

watch(() => props.open, (open) => {
    if (open) {
        cloudSetup.value = false;
        filter.value = 'all';
        errors.value = {};
        actions.closeList();
        if (access.visible.value) void look();
    }
}, { immediate: true });

/** Looks again each time, so an agent made since is offered. What is already known stays on screen meanwhile. */
async function look(mode: 'opening' | 'checking' = 'opening') {
    if (scan.value) return;
    scan.value = mode;
    try {
        if (await session.connect() && !inApp && !linked) await session.rescan();
    } finally {
        scan.value = undefined;
    }
}

function openThread(threadId: string) {
    emit('open-thread', threadId);
    emit('update:open', false);
}

/** One choice turns Agents on here and on the connector, so nobody is asked twice. */
async function enable() {
    if (enabling.value) return;
    enabling.value = true;
    delete errors.value.optin;
    try {
        await access.setUserEnabled(true);
        if (!access.visible.value) return;
        await session.connect();
        await until(() => session.state.status).not.toBe('connecting');
        if (session.state.status !== 'ready' || userEnabled.value) return;
        const result = await session.setUserEnabled(true);
        if (!result.ok) errors.value.optin = result.error || 'Couldn’t enable Agents on the connector. Try again.';
    } catch {
        errors.value.optin = 'Couldn’t save that setting. Try again.';
    } finally {
        enabling.value = false;
    }
}
</script>

<template>
    <AppModal :open="open" title="Add agent"
        :content="macPicker ? { onOpenAutoFocus: focusPicker } : undefined"
        :ui="macPicker ? { content: 'agent-picker-modal' } : undefined" @update:open="emit('update:open', $event)">
        <template v-if="macPicker" #title><span ref="pickerTitle" tabindex="-1" class="outline-none">Add agent</span></template>
        <div v-if="canFilter && !cloudSetup" class="agent-filters" role="group" aria-label="Filter agents">
            <button v-for="(label, key) in filters" :key="key" type="button" :aria-pressed="source === key"
                :data-filter="key" @click="filter = key">{{ label }}</button>
        </div>
        <div :class="{ 'dashboard-list agent-picker': macPicker && !cloudSetup }" :data-source="source">
            <button v-if="!cloudSetup && linked?.showAgents && source !== 'cloud'" type="button" class="mac-agents" data-add-on-mac @click="openMac">
                <UIcon name="i-lucide-laptop" class="size-5" aria-hidden="true" />
                <span>Agents on this Mac</span>
                <UIcon name="i-lucide-chevron-right" class="ms-auto size-4" aria-hidden="true" />
            </button>
            <h3 v-if="!macPicker && showLocal && cloudOffered" class="text-sm font-medium text-muted">On this computer</h3>
            <DesktopAgentList v-if="inApp && showLocal" v-show="source !== 'cloud'" @open-thread="openThread" />
            <div v-else-if="showLocal" class="agent-connect">
                <p v-if="errors.optin" role="alert" class="text-error">{{ errors.optin }}</p>
                <template v-if="!access.visible.value">
                    <p class="agent-connect__lead">Chat with the AI agents on this computer</p>
                    <UButton color="primary" class="self-start" :loading="enabling" @click="enable">Turn on Agents</UButton>
                </template>
                <AgentListSkeleton v-else-if="session.state.status === 'connecting' || (scan === 'opening' && !found)" label="Looking for agents on this computer…" />
                <template v-else-if="session.state.status === 'unavailable'">
                    <p class="agent-connect__muted">To link this browser, run this command on this computer.</p>
                    <AgentCommand command="or3-agent-connector open" />
                </template>
                <template v-else-if="unreachable">
                    <p class="agent-connect__lead">The connector isn’t answering.</p>
                    <p class="agent-connect__muted">Make sure it’s still running on this computer, then try again.</p>
                    <UButton color="primary" class="self-start" @click="session.connect()">Try again</UButton>
                </template>

                <template v-else>
                    <p v-if="session.state.detection === 'unavailable'" role="alert" class="agent-connect__muted">
                        The connector couldn’t check which agents are installed.
                    </p>
                    <p v-else-if="!found" class="agent-connect__muted">
                        No agents here yet. Install one, such as Hermes or Codex.
                    </p>
                    <label v-if="found && !userEnabled" class="agent-connect__optin">
                        <span class="min-w-0 flex-1">
                            <span class="block font-medium">Turn on Agents</span>
                        </span>
                        <USwitch aria-label="Turn on Agents (Experimental)" :model-value="false" :disabled="enabling" :loading="enabling"
                            @update:model-value="enable" />
                    </label>
                    <AgentConnectList v-if="found" :actions="actions" :user-enabled="userEnabled" :busy="enabling" @sign-in="actions.signIn" />
                    <UButton color="neutral" variant="ghost" size="sm" class="self-start -ms-2.5"
                        data-rescan :disabled="!!scan" :loading="scan === 'checking'" @click="look('checking')">Check again</UButton>
                </template>
            </div>
            <CloudAgentAdd ref="cloudList" v-model:active="cloudSetup" :local-mac="inApp && !linked && !cloudOffered"
                :picker="macPicker" :hide-choices="source === 'mac'" @close="emit('update:open', false)" />
        </div>
    </AppModal>
</template>

<style src="./agent-picker.css"></style>

<style scoped>
.mac-agents { display: flex; align-items: center; gap: 0.75rem; width: 100%; min-height: 3rem; padding-inline: 0.5rem; border-radius: var(--md-border-radius); font-weight: 500; }
.mac-agents:hover { background: var(--md-surface-hover); }
.mac-agents:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring); }
.agent-connect { display: flex; flex-direction: column; gap: 0.75rem; color: var(--md-on-surface); }
.agent-connect__lead { margin: 0; font-size: 1rem; font-weight: 600; }
.agent-connect__muted { margin: 0; font-size: 0.875rem; color: var(--md-on-surface-variant); }
.agent-connect__optin { display: flex; align-items: center; gap: 0.75rem; }
</style>
