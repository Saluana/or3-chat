<script setup lang="ts">
/** The actions ordinary chats have, for one agent chat in the sidebar. */
import { computed } from 'vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { useSidebarActionMenu } from '~/composables/sidebar/useSidebarActionMenu';
import { usePopoverKeyboard } from '~/composables/usePopoverKeyboard';
import { agentThreadDialog } from '~/composables/agents/useAgentThreadDialog';

const props = defineProps<{ threadId: string; title: string }>();
const open = useSidebarActionMenu();
const { handlePopoverTriggerKey } = usePopoverKeyboard();
const iconMore = useIcon('ui.more');
const overrides = (action: string) => useThemeOverrides({
    component: 'button', context: 'sidebar', identifier: `sidebar.unified-item.${action}`, isNuxtUI: true,
});
const trigger = overrides('trigger');
const actions = [
    { kind: 'rename', label: 'Rename chat', icon: useIcon('ui.edit'), theme: overrides('rename'), class: '' },
    { kind: 'delete', label: 'Delete chat', icon: useIcon('ui.trash'), theme: overrides('delete'),
        class: 'text-[var(--md-error)] hover:bg-[var(--md-error)]/10' },
] as const;
const triggerProps = computed(() => ({
    variant: 'ghost' as const, color: 'primary' as const, size: 'xs' as const, icon: iconMore.value,
    square: true, class: 'flex items-center justify-center', ...trigger.value,
}));

function run(kind: 'rename' | 'delete') {
    open.value = false;
    agentThreadDialog.value = { kind, threadId: props.threadId };
}
</script>

<template>
    <UPopover v-model:open="open" :content="{ side: 'right', align: 'start', sideOffset: 6 }">
        <UButton v-bind="triggerProps" :aria-label="`Actions for ${title || 'Untitled'}`" data-thread-menu
            @click.stop @keydown="handlePopoverTriggerKey" />
        <template #content>
            <div class="or3-action-menu w-56 max-w-[calc(100vw-2rem)] p-1">
                <UButton v-for="action in actions" :key="action.kind" color="neutral" variant="popover" size="sm"
                    :icon="action.icon.value" v-bind="action.theme.value" class="w-full justify-start" :class="action.class"
                    @click="run(action.kind)">{{ action.label }}</UButton>
            </div>
        </template>
    </UPopover>
</template>
