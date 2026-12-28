<script setup lang="ts">
/** Cloud agents in the sidebar, with read-only conversations folded away. */
import { computed, ref, useId, watch } from 'vue';
import AgentIdentity from '~/components/agents/AgentIdentity.vue';
import { openCloudChat, useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import AgentMatch from '~/components/sidebar/AgentMatch.vue';
import { deliveryOffline, spokenTurns } from '~/composables/agents/cloud/cloudAgents';
import { backupOnly } from '~/composables/agents/cloud/museDelivery';
import { previewText } from '~/utils/sidebar/agent-history';
import { useIcon } from '~/composables/useIcon';
import type { CloudAgent } from '~~/shared/mcp/cloud-agents';
import CloudAgentDialog from './CloudAgentDialog.vue';
import '../agent-rows.css';

const props = defineProps<{ query?: string }>();
const cloud = useCloudAgents();
const more = useIcon('ui.more');
const dialog = ref<string>();
const unfinished = (agent: CloudAgent) => !['active', 'revoked'].includes(agent.status);

const chevron = useIcon('ui.chevron.down');
const historyId = useId();
const historyOpen = ref(false);
const search = computed(() => props.query?.trim().toLowerCase() ?? '');
watch(search, value => { historyOpen.value = !!value; }, { immediate: true });
const matches = computed(() => cloud.state.agents.filter(agent => agent.name.toLowerCase().includes(search.value)));
const history = computed(() => matches.value.filter(agent => agent.status === 'revoked').reverse());
const groups = computed(() => [
    { id: 'current', agents: matches.value.filter(agent => agent.status !== 'revoked') },
    { id: 'history', agents: historyOpen.value ? history.value : [] },
]);
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

// Their last words. Each chat is read once here, and again when it is opened.
watch(() => groups.value.flatMap(group => group.agents).filter(a => !unfinished(a)).map(a => a.id).join(), ids => {
    for (const id of ids.split(',').filter(Boolean)) if (!cloud.chat(id).loaded) void cloud.refresh(id);
}, { immediate: true });

function lastWords(agent: CloudAgent) {
    if (unfinished(agent)) return 'Finish setting up';
    const chat = cloud.chat(agent.id);
    const { draft, outgoing } = chat;
    const waiting = cloud.waitingTurn(agent.id);
    if (waiting?.tools?.some(t => t.state === 'pending' && t.mode === 'ask')) return 'Needs approval';
    if (draft.trim()) return `Draft: ${previewText(draft)}`;
    if (agent.status !== 'revoked') {
        if (waiting?.state === 'fetched') return 'Replying…';
        if (backupOnly(agent)) return waiting ? 'Queued for the next backup check' : 'Backup only';
        if (deliveryOffline(agent)) return waiting ? 'Offline with a message waiting' : 'Offline';
        if (outgoing || waiting) return 'Waiting for an answer';
    }
    const last = spokenTurns(chat).at(-1);
    if (last) return previewText(last.reply?.text ?? last.text) || 'Attachment';
    return agent.status === 'revoked' ? date.format(agent.createdAt) : 'Connected';
}
const failed = ref(false);
async function open(agent: CloudAgent) {
    if (unfinished(agent)) dialog.value = agent.id;
    else failed.value = !await openCloudChat(agent.id);
}
</script>

<template>
    <div v-if="matches.length || dialog">
        <p v-if="failed" role="alert" class="px-2 text-sm text-error">Couldn’t open this conversation. Try again.</p>
        <template v-for="group in groups" :key="group.id">
            <button v-if="group.id === 'history' && history.length" type="button"
                class="flex min-h-11 w-full items-center gap-2 px-2 text-sm text-muted hover:bg-elevated"
                :aria-expanded="historyOpen" :aria-controls="historyId" @click="historyOpen = !historyOpen">
                <UIcon :name="chevron" class="size-4" :class="{ '-rotate-90': !historyOpen }" aria-hidden="true" />
                Disconnected chats
            </button>
            <div :id="group.id === 'history' ? historyId : undefined">
                <div v-for="agent in group.agents" :key="agent.id" class="cloud-row mb-1" :data-cloud-agent="agent.id">
                    <button type="button" class="cloud-row__open" @click="open(agent)">
                        <AgentIdentity :agent-key="agent.provider" :sleeping="agent.status !== 'active' || deliveryOffline(agent)" :preview="lastWords(agent)">
                            <AgentMatch :text="agent.name" :query="search" />
                        </AgentIdentity>
                        <span v-if="cloud.unread(agent.id)" class="size-2 shrink-0 rounded-full bg-primary" role="img" aria-label="New activity" />
                    </button>
                    <button type="button" class="agent-row-icon" :aria-label="`About ${agent.name}`" title="About" @click="dialog = agent.id">
                        <UIcon :name="more" class="size-4" />
                    </button>
                </div>
            </div>
        </template>
        <CloudAgentDialog v-if="dialog" :key="dialog" :agent-id="dialog" @close="dialog = undefined" />
    </div>
    <slot v-else name="empty" />
</template>

<style scoped>
.cloud-row { display: flex; align-items: center; gap: 6px; padding-inline: 8px 4px; border-radius: var(--md-border-radius); color: var(--md-on-surface); }
.cloud-row:hover { background: var(--md-surface-hover); }
.cloud-row__open { display: flex; min-width: 0; flex: 1; align-items: center; gap: 6px; padding-block: 9px; text-align: start; }
button { cursor: pointer; }
button:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); border-radius: var(--md-border-radius-small); }
</style>
