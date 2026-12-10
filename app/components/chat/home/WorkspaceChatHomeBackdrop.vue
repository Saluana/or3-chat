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
    if (props.backdrop === null) return { background: {} };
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
        :class="{ 'has-light-image': light.src, 'has-dark-image': dark.src }"
        aria-hidden="true"
    >
        <ChatEmptyStateColorMedia
            class="workspace-chat-home-backdrop-image"
            :fallback="currentMode === 'dark' ? dark : light"
            :light="light"
            :dark="dark"
        />
        <div v-if="light.src || dark.src" class="workspace-chat-home-backdrop-tint" />
    </div>
</template>

<style scoped>
.workspace-chat-home-backdrop,
.workspace-chat-home-backdrop-tint,
.workspace-chat-home-backdrop-image {
    position: absolute;
    inset: 0;
    pointer-events: none;
}
.workspace-chat-home-backdrop-tint { display: none; }
:global(html:not(.dark)) .has-light-image .workspace-chat-home-backdrop-tint,
:global(html.dark) .has-dark-image .workspace-chat-home-backdrop-tint {
    display: block;
    background: color-mix(in srgb, var(--md-surface) 78%, transparent);
}
</style>
