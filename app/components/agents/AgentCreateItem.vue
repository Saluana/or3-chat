<script setup lang="ts">
/** The agent row of the "+" create menu. One agent starts directly. Several open AgentPicker. */
import { computed } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { agentName } from '~~/shared/agents/names';
import AgentAvatar from './AgentAvatar.vue';

defineProps<{
    /** Theme props and classes of the menu's other rows. */
    itemProps: Record<string, unknown>;
    /** The phone menu has plain icons. */
    compact?: boolean;
}>();
const emit = defineEmits<{ select: [bindingId: string]; choose: [] }>();

const { connected } = useAgentNavigation();
const viewOnly = useViewOnlyAccess();
const chevron = useIcon('ui.chevron.right');
const only = computed(() => connected.value.length === 1 ? connected.value[0] : undefined);
</script>

<template>
    <button v-if="connected.length && !viewOnly" v-bind="itemProps" type="button"
        :aria-label="only ? `New chat with ${agentName(only)}` : 'New chat with an agent'" :title="only && agentName(only)"
        :aria-haspopup="only ? undefined : compact ? 'dialog' : 'menu'"
        @click="only ? emit('select', only.id) : emit('choose')">
        <span v-if="!compact" class="page-link-icon-container shrink-0 w-9 h-9 rounded-full flex items-center justify-center"
            :class="{ 'bg-[color:var(--md-warning)]/10 text-[color:var(--md-warning)]': !only }">
            <AgentAvatar v-if="only" :agent-key="only.agentKey" :avatar="only.avatar" :bird="only.bird" size="tab" />
            <UIcon v-else name="i-lucide-bot" class="w-[18px] h-[18px]" />
        </span>
        <AgentAvatar v-else-if="only" :agent-key="only.agentKey" :avatar="only.avatar" :bird="only.bird" size="sm" class="-mx-[1.5px]" />
        <UIcon v-else name="i-lucide-bot" class="mobile-nav-menu-icon" />
        <span class="min-w-0 truncate">{{ only ? agentName(only) : 'Agents' }}</span>
        <UIcon v-if="!only" :name="chevron" aria-hidden="true" class="ms-auto size-4 shrink-0 text-(--md-on-surface-variant)" />
    </button>
</template>
