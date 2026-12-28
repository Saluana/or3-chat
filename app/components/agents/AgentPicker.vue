<script setup lang="ts">
/** Choose who to start a chat with: a sheet on phones, an ordinary menu elsewhere. */
import { computed, watch } from 'vue';
import ResponsiveSettingsSurface from '~/components/ui/ResponsiveSettingsSurface.vue';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentPreviews } from '~/composables/agents/useAgentPreviews';
import { useIcon } from '~/composables/useIcon';
import { agentNames } from '~~/shared/agents/names';
import AgentIdentity from './AgentIdentity.vue';

const props = defineProps<{
    mobile?: boolean;
    /** What the menu opens beside. */
    reference?: HTMLElement;
}>();
const emit = defineEmits<{ select: [bindingId: string] }>();
const open = defineModel<boolean>('open', { required: true });

const { connected } = useAgentNavigation();
const closeIcon = useIcon('ui.close');
const { groups, previewLine } = useAgentPreviews(() => open.value);
const agents = computed(() => {
    const online = groups.value.filter(({ agent }) => connected.value.some(({ id }) => id === agent.id));
    const names = agentNames(online.map(group => group.agent));
    return online.map((group, index) => ({ ...group.agent, name: names[index]!, preview: previewLine({ ...group, request: undefined }) }));
});
// One group, so the heading also names the choices for a screen reader.
const items = computed(() => [[{ type: 'label' as const, label: agents.value.length ? 'New chat with' : 'No agents online' }, ...agents.value.map(agent => ({
    label: agent.name, agent, slot: 'agent' as const, onSelect: () => pick(agent.id),
}))]]);

const menuContent = computed(() => ({
    reference: props.reference, side: 'right' as const, align: 'start' as const, sideOffset: 8,
    // The row that opened this is gone, so a keyboard user goes back to "+". A new chat takes the cursor itself.
    onCloseAutoFocus: (event: Event) => {
        event.preventDefault();
        if (!picked) props.reference?.querySelector('button')?.focus();
    },
}));

let picked = false;
watch(open, (now) => { if (now) picked = false; });
function pick(id: string) {
    picked = true;
    open.value = false;
    emit('select', id);
}
</script>

<template>
    <ResponsiveSettingsSurface v-if="mobile" v-model:open="open" mobile fit-content
        title="New chat with" description="Choose an agent to start a chat with">
        <template #content>
            <div class="flex min-h-0 flex-col px-3 pb-4">
                <div class="flex shrink-0 items-center justify-between ps-3">
                    <h2 class="text-base font-semibold" aria-hidden="true">New chat with</h2>
                    <UButton square variant="ghost" color="neutral" :icon="closeIcon" class="size-11 justify-center" aria-label="Close" @click="open = false" />
                </div>
                <p v-if="!agents.length" role="status" class="p-3 text-sm text-(--md-on-surface-variant)">No agents online</p>
                <ul v-else class="scrollbars min-h-0 overflow-y-auto overscroll-contain">
                    <li v-for="agent in agents" :key="agent.id">
                        <button type="button" class="agent-pick" :title="agent.name" :data-create-agent="agent.id" @click="pick(agent.id)">
                            <AgentIdentity :agent-key="agent.agentKey" :avatar="agent.avatar" :bird="agent.bird" :preview="agent.preview">{{ agent.name }}</AgentIdentity>
                        </button>
                    </li>
                </ul>
            </div>
        </template>
    </ResponsiveSettingsSurface>
    <UDropdownMenu v-else v-model:open="open" :items="items" :ui="{ content: 'w-72 max-w-[calc(100vw-2rem)]' }"
        :content="menuContent">
        <template #agent="{ item }">
            <AgentIdentity :title="item.label" :agent-key="item.agent.agentKey" :avatar="item.agent.avatar" :bird="item.agent.bird" :preview="item.agent.preview">{{ item.label }}</AgentIdentity>
        </template>
    </UDropdownMenu>
</template>

<style scoped>
.agent-pick {
    display: flex;
    width: 100%;
    align-items: center;
    padding: 9px 12px;
    border-radius: var(--md-border-radius);
}
.agent-pick:active { background: var(--md-surface-active); }
.agent-pick:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); outline-offset: -2px; }
@media (hover: hover) { .agent-pick:hover { background: var(--md-surface-hover); } }
</style>
