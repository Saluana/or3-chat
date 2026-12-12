<script setup lang="ts">
import { computed } from 'vue';
import type {
    EmptyChatAction,
    EmptyChatActionId,
    ResolvedChatEmptyState,
} from '~/theme/_shared/chat-empty-state';
import { EMPTY_CHAT_ACTION_IDS } from '~/theme/_shared/chat-empty-state';
import type { IconToken } from '~/config/icon-tokens';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import ChatEmptyStateColorMedia from './ChatEmptyStateColorMedia.vue';
const props = defineProps<{
    appearance: ResolvedChatEmptyState;
    mediaVariants?: { light: ResolvedChatEmptyState | null; dark: ResolvedChatEmptyState | null };
    actions: readonly EmptyChatAction[];
}>();
const emit = defineEmits<{ action: [id: EmptyChatActionId] }>();
const rootProps = useThemeOverrides({
    component: 'section',
    context: 'chat',
    identifier: 'chat.empty-state',
    isNuxtUI: false,
});
const actionProps = Object.fromEntries(
    EMPTY_CHAT_ACTION_IDS.map((id) => [
        id,
        useThemeOverrides({
            component: 'button',
            context: 'chat',
            identifier: 'chat.empty.' + id,
            isNuxtUI: true,
        }),
    ]),
);
const icons = Object.fromEntries(
    EMPTY_CHAT_ACTION_IDS.map((id) => [
        id,
        useIcon(
            () =>
                (props.actions.find((action) => action.id === id)?.icon ??
                    'sidebar.chat') as IconToken,
        ),
    ]),
);
const chevronIcon = useIcon('ui.chevron.right');
const hasArtwork = computed(() =>
    Boolean(props.appearance.hero || props.appearance.accent),
);
</script>

<template>
    <section
        aria-label="New chat"
        v-bind="rootProps"
        class="chat-empty-state"
        :data-layout="appearance.layout"
    >
        <div v-if="hasArtwork" class="chat-empty-artwork">
            <ChatEmptyStateColorMedia
                v-if="appearance.hero"
                :fallback="appearance.hero"
                :light="mediaVariants?.light?.hero"
                :dark="mediaVariants?.dark?.hero"
                class="chat-empty-hero"
            />
            <ChatEmptyStateColorMedia
                v-if="appearance.accent"
                :fallback="appearance.accent"
                :light="mediaVariants?.light?.accent"
                :dark="mediaVariants?.dark?.accent"
                class="chat-empty-accent"
            />
        </div>
        <h1 v-if="appearance.heading" class="chat-empty-heading">
            {{ appearance.heading }}
        </h1>
        <p v-if="appearance.description" class="chat-empty-description">
            {{ appearance.description }}
        </p>
        <div v-if="actions.length" class="chat-empty-actions">
            <UButton
                v-for="action in actions"
                :key="action.id"
                color="neutral"
                variant="outline"
                v-bind="actionProps[action.id]?.value"
                class="chat-empty-action"
                :data-empty-chat-action="action.id"
                :aria-label="action.label"
                @click="emit('action', action.id)"
            >
                <span class="chat-empty-action-icon" aria-hidden="true"
                    ><UIcon :name="icons[action.id]?.value"
                /></span>
                <span class="chat-empty-action-copy">
                    <span class="chat-empty-action-label">{{
                        action.label
                    }}</span>
                    <span
                        v-if="action.description"
                        class="chat-empty-action-description"
                        >{{ action.description }}</span
                    >
                </span>
                <UIcon
                    :name="chevronIcon"
                    class="chat-empty-action-chevron"
                    aria-hidden="true"
                />
            </UButton>
        </div>
    </section>
</template>

<!-- Styles live in home/WorkspaceChatHome.vue, which now renders every
     built-in start screen with this markup. -->
