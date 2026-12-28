<script setup lang="ts">
/** Cloud agents in the sidebar, always in the order they were added. */
import { computed, ref, watch } from 'vue';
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

// Their last words. Each chat is read once here, and again when it is opened.
watch(() => cloud.state.agents.filter(a => !unfinished(a)).map(a => a.id).join(), ids => {
    for (const id of ids.split(',').filter(Boolean)) if (!cloud.chat(id).loaded) void cloud.refresh(id);
}, { immediate: true });

function lastWords(agent: CloudAgent) {
    if (unfinished(agent)) return 'Finish setting up';
    const chat = cloud.chat(agent.id);
    const { draft, outgoing } = chat;
    if (cloud.waitingTurn(agent.id)?.tools?.some(t => t.state === 'pending' && t.mode === 'ask')) return 'Needs approval';
    if (draft.trim()) return `Draft · ${previewText(draft)}`;
    if (agent.status === 'revoked') return 'Disconnected';
    if (backupOnly(agent)) return 'Backup only';
    if (deliveryOffline(agent)) return cloud.waitingTurn(agent.id) ? 'Offline with a message waiting' : 'Offline';
    if (outgoing || cloud.waitingTurn(agent.id)) return 'Waiting for an answer';
    const last = spokenTurns(chat).at(-1);
    return last ? previewText(last.reply?.text ?? last.text) : 'Connected';
}
const rows = computed(() => cloud.state.agents.filter(({ name }) => name.toLowerCase().includes(props.query ?? ''))
    .map(agent => ({ agent, preview: lastWords(agent), unread: cloud.unread(agent.id) })));

const failed = ref(false);
async function open(agent: CloudAgent) {
    if (unfinished(agent)) dialog.value = agent.id;
    else failed.value = !await openCloudChat(agent.id);
}
</script>

<template>
    <div v-if="rows.length || dialog">
        <p v-if="failed" role="alert" class="px-2 text-sm text-error">Couldn’t open this conversation. Try again.</p>
        <div v-for="{ agent, preview, unread } in rows" :key="agent.id" class="cloud-row mb-1" :data-cloud-agent="agent.id">
            <button type="button" class="cloud-row__open" @click="open(agent)">
                <AgentIdentity :agent-key="agent.provider" :sleeping="agent.status !== 'active' || deliveryOffline(agent)" :preview="preview">
                    <AgentMatch :text="agent.name" :query="query ?? ''" />
                </AgentIdentity>
                <span v-if="unread" class="size-2 shrink-0 rounded-full bg-primary" role="img" aria-label="New activity" />
            </button>
            <button type="button" class="agent-row-icon" :aria-label="`About ${agent.name}`" title="About" @click="dialog = agent.id">
                <UIcon :name="more" class="size-4" />
            </button>
        </div>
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
