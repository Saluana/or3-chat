<template>
    <div
        ref="el"
        data-marquee-host
        class="min-w-0 group flex items-center gap-2.5 px-2.5 py-2.5 group relative transition-colors duration-[var(--app-motion-duration-fast,100ms)] ease-[var(--app-motion-easing-standard,ease)] rounded-[var(--md-border-radius-small,var(--md-border-radius))] cursor-pointer focus-visible:outline-[length:var(--app-focus-ring-width,2px)] focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))] focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)] animate-sidebar-item-enter unified-sb-item theme-btn retro-press"
        :class="{
            'bg-[color:var(--md-primary)]/12 dark:bg-[color:var(--md-primary)]/20 text-[color:var(--md-primary)] unified-sb-item-active transition-none!':
                active,
            'text-[color:var(--md-on-surface)] hover:bg-[var(--md-surface-hover)]':
                !active,
        }"
    >
        <button type="button" class="flex flex-1 min-w-0 -my-2.5 items-center gap-2.5 py-2.5 pr-7 sm:pr-0 text-left rounded-[var(--md-border-radius-small)] focus-visible:outline-2 focus-visible:outline-(--md-focus-ring)"
            :aria-label="item.type === 'agent' ? `Open ${item.title} with ${item.agentName}${item.online ? '' : ' (unavailable)'}` : `Open ${item.title || 'Untitled'}`"
            :title="item.type === 'agent' ? `${item.agentName} · ${item.title}` : undefined"
            @auxclick.middle="openModified" :aria-current="active ? 'true' : undefined"
            :aria-description="item.type === 'agent' && item.unread ? item.request || 'New activity' : description || undefined"
            @click="openModified($event) || emit('select', item.id)">
        <!-- Icon -->
        <span v-if="item.type === 'agent'" class="size-[18px] shrink-0">
            <AgentAvatar :agent-key="item.agentKey" :avatar="item.avatar" :bird="item.bird" :sleeping="!item.online" size="tab" />
        </span>
        <slot v-else name="icon"><UIcon
            :name="item.icon ?? (item.family?.kind === 'group-header' ? iconBranched : item.type === 'thread' ? iconChat : iconNote)"
            class="w-[18px] h-[18px] shrink-0 transition-colors sb-btn-icon"
            :class="{
                'text-[color:var(--md-primary)] sb-btn-icon-active': active,
                'text-[color:var(--md-on-surface-variant)]/70 group-hover:text-[color:var(--md-on-surface)]/80':
                    !active,
            }"
        /></slot>

        <!-- Title -->
        <span class="flex-1 min-w-0">
        <span
            v-title-marquee
            class="block truncate text-sm font-normal leading-tight transition-colors sb-btn-title"
            :class="
                active
                    ? 'text-[color:var(--md-primary)] sb-btn-title-active'
                    : 'text-[color:var(--md-on-surface)]'
            "
        >
            {{ item.title || 'Untitled' }}
        </span>
        <span v-if="item.type === 'agent' && item.request" class="block truncate text-xs text-(--md-on-surface-variant)">{{ item.request }}</span>
        <slot v-else name="subtitle" />
        </span>

        <SidebarActivityMark v-if="item.type === 'agent' && item.unread" status="unread" :description="item.request || 'New activity'" class="transition-opacity sm:group-hover:opacity-0 sm:group-focus-within:opacity-0" />
        <SidebarActivityMark v-else-if="status !== 'idle'"
            :active="active" :status="status" :description="description" class="transition-opacity sm:group-hover:opacity-0 sm:group-focus-within:opacity-0" />
        <!-- Time Label (desktop only - hide on hover, show action button instead) -->
        <span
            v-else class="hidden sm:inline-block min-w-7 shrink-0 text-end text-[10px] opacity-40 font-medium transition-[opacity,color] sb-item-time group-hover:opacity-0! group-focus-within:opacity-0!"
            :class="
                active
                    ? 'text-[color:var(--md-primary)] opacity-80! sb-item-time-active'
                    : 'text-[color:var(--md-on-surface-variant)]'
            "
        >
            {{ timeDisplay }}
        </span>

        </button>
        <!-- Action Button (always visible on mobile, hover-reveal on desktop) -->
        <div
            class="sb-item-action-anchor absolute right-1 top-1/2 -translate-y-1/2 opacity-100 transition-[opacity,translate] sm:translate-x-1 sm:opacity-0 sm:group-hover:translate-x-0 sm:group-hover:opacity-100 sm:group-focus-within:translate-x-0 sm:group-focus-within:opacity-100"
        >
            <AgentThreadMenu v-if="item.type === 'agent'" :thread-id="item.id" :title="item.chatTitle" />
            <UButton
                v-else-if="!actionsMounted"
                v-bind="actionTriggerProps"
                :aria-label="`Actions for ${item.title || 'Untitled'}`"
                aria-haspopup="dialog"
                :aria-expanded="false"
                @click.stop="actionsMounted = true; actionsOpen = true"
                @keydown="handlePopoverTriggerKey"
            />
            <UPopover
                v-else
                v-model:open="actionsOpen"
                :content="{ side: 'right', align: 'start', sideOffset: 6 }"
            >
                <UButton
                    v-bind="actionTriggerProps"
                    :aria-label="`Actions for ${item.title || 'Untitled'}`"
                    @click.stop
                    @keydown="handlePopoverTriggerKey"
                />
                <template #content>
                    <SidebarUnifiedItemActions
                        v-model:open="actionsOpen"
                        :item="item"
                        :can-open-in-new-tab="canOpenInNewTab"
                        :can-open-in-new-pane="canOpenInNewPane"
                        @open-tab="openInNewTab"
                        @open-pane="openInNewPane"
                        @rename="emit('rename', $event)"
                        @delete="emit('delete', $event)"
                        @add-to-project="emit('add-to-project', $event)"
                    >
                        <template v-if="$slots['family-actions']" #family-actions="slotProps">
                            <slot name="family-actions" v-bind="slotProps" />
                        </template>
                    </SidebarUnifiedItemActions>
                </template>
            </UPopover>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import type { UnifiedSidebarItem } from '~/types/sidebar';
import type { HomeHistoryItem } from '~/utils/sidebar/home-history';
import AgentAvatar from '~/components/agents/AgentAvatar.vue';
import AgentThreadMenu from '~/components/agents/AgentThreadMenu.vue';
import { AGENT_PANE } from '~/composables/agents/useAgentNavigation';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { useSidebarActionMenu } from '~/composables/sidebar/useSidebarActionMenu';
import { usePopoverKeyboard } from '~/composables/usePopoverKeyboard';
import SidebarActivityMark from './SidebarActivityMark.vue';
import { useWorkspaceResourceActions } from '~/composables/core/useWorkspaceResourceActions';
import { vTitleMarquee } from '~/utils/title-marquee';
import SidebarUnifiedItemActions from './SidebarUnifiedItemActions.vue';

const props = defineProps<{
    item: HomeHistoryItem;
    // Activation skips the colour fade: opening a chat can block the next
    // frames, so a fade-in would not paint until the destination is ready.
    active: boolean;
    timeDisplay: string;
}>();

const emit = defineEmits<{
    (e: 'select', id: string): void;
    (e: 'rename', item: UnifiedSidebarItem): void;
    (e: 'delete', item: UnifiedSidebarItem): void;
    (e: 'add-to-project', item: UnifiedSidebarItem): void;
}>();

const { handlePopoverTriggerKey } = usePopoverKeyboard();

// Icons
const iconChat = useIcon('sidebar.chat');
const iconBranched = useIcon('sidebar.chat.branched');
const iconNote = useIcon('sidebar.note');
const iconMore = useIcon('ui.more');
const triggerOverrides = useThemeOverrides({
    component: 'button',
    context: 'sidebar',
    identifier: 'sidebar.unified-item.trigger',
    isNuxtUI: true,
});

// Theme overrides for the popover trigger button
const actionTriggerProps = computed(() => ({
    variant: 'ghost' as const,
    color: 'primary' as const,
    size: 'xs' as const,
    icon: iconMore.value,
    ariaLabel: 'Open actions',
    square: true,
    class: 'flex items-center justify-center',
    ...triggerOverrides.value,
}));

const workspaceResource = computed(() =>
    props.item.type === 'agent'
        ? { kind: 'app' as const, appId: AGENT_PANE, recordId: props.item.id }
        : props.item.type === 'thread'
            ? { kind: 'chat' as const, threadId: props.item.id }
            : { kind: 'document' as const, documentId: props.item.id }
);
const {
    status, description, openModified,
    canOpenInNewTab,
    canOpenInNewPane,
    openInNewTab,
    openInNewPane,
} = useWorkspaceResourceActions(workspaceResource);

const actionsOpen = useSidebarActionMenu();
// Virtual rows frequently remount. Create the menu only when it is first used;
// retain it afterward so Reka still owns dismissal, transitions and focus.
const actionsMounted = ref(false);
</script>
