<script setup lang="ts">
import { computed } from 'vue';
import { useNuxtApp } from '#imports';
import type { ResolvedChatEmptyState } from '~/theme/_shared/chat-empty-state';
import { workspaceHomeAssetPath, type WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';
import ChatEmptyStateColorMedia from '../ChatEmptyStateColorMedia.vue';

const props = defineProps<{
    backdrop: WorkspaceHomeLayout['backdrop'];
    appearance?: ResolvedChatEmptyState | null;
    mediaVariants?: { light: ResolvedChatEmptyState | null; dark: ResolvedChatEmptyState | null };
    mode?: string;
    draftImages?: Readonly<Record<string, string>>;
}>();

const theme = useNuxtApp().$theme;
const currentMode = computed(() => props.mode ?? theme.current.value);

function resolve(appearance: ResolvedChatEmptyState | null | undefined, mode: 'light' | 'dark') {
    const original = appearance?.background || {};
    const override = props.backdrop;
    const asset = override?.[mode];
    const src = asset ? props.draftImages?.[asset.assetId] ?? workspaceHomeAssetPath(asset.assetId)
        : asset === null ? null : original.image;
    return {
        src,
        background: {
            ...original,
            color: override?.color ?? original.color,
            opacity: override?.opacity ?? original.opacity,
        },
    };
}

const light = computed(() => resolve(props.mediaVariants ? props.mediaVariants.light : props.appearance, 'light'));
const dark = computed(() => resolve(props.mediaVariants ? props.mediaVariants.dark : props.appearance, 'dark'));
</script>

<template>
    <div
        v-if="backdrop !== null && (light.src || dark.src || light.background.color || dark.background.color)"
        class="workspace-chat-home-backdrop"
        :class="{ 'has-light-upload': backdrop?.light, 'has-dark-upload': backdrop?.dark }"
        aria-hidden="true"
    >
        <ChatEmptyStateColorMedia
            class="workspace-chat-home-backdrop-image"
            :class="{ 'chat-empty-background': !backdrop?.light && !backdrop?.dark }"
            :fallback="currentMode === 'dark' ? dark : light"
            :light="light"
            :dark="dark"
        />
        <div v-if="backdrop?.light || backdrop?.dark" class="workspace-chat-home-backdrop-tint" />
    </div>
</template>

<style scoped>
/* The media renders several roots, so scoped styles reach it only through :deep. */
.workspace-chat-home-backdrop,
.workspace-chat-home-backdrop-tint,
.workspace-chat-home-backdrop > :deep(.workspace-chat-home-backdrop-image) {
    position: absolute;
    inset: 0;
    pointer-events: none;
}
.workspace-chat-home-backdrop-tint {
    display: none;
    background: color-mix(in srgb, var(--md-surface) 78%, transparent);
}
html:not(.dark) .has-light-upload > .workspace-chat-home-backdrop-tint,
html.dark .has-dark-upload > .workspace-chat-home-backdrop-tint { display: block; }
</style>
