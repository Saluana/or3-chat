<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue';
import { useElementSize } from '@vueuse/core';
import { useIcon } from '~/composables/useIcon';
import type { IconToken } from '~/config/icon-tokens';
import {
    EMPTY_CHAT_ACTION_IDS,
    resolveChatEmptyState,
    type EmptyChatActionId,
    type ResolvedChatEmptyState,
} from '~/theme/_shared/chat-empty-state';
import { useChatHomeWidgets } from '~/composables/plugins/useChatHomeWidgets';
import { packWorkspaceHomeRow, workspaceHomeTrackCapacity } from '~~/shared/workspace-chat-home/packing';
import { workspaceHomeAssetPath, type WorkspaceHomeBlock, type WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';
import ChatEmptyStateColorMedia from '../ChatEmptyStateColorMedia.vue';
import ChatEmptyStateMedia from '../ChatEmptyStateMedia.vue';
import WorkspaceChatHomeBackdrop from './WorkspaceChatHomeBackdrop.vue';
const PortableChatHomeWidget = defineAsyncComponent(() => import('~/components/plugins/PortableChatHomeWidget.vue'));

const props = defineProps<{
    layout: WorkspaceHomeLayout;
    appearance?: ResolvedChatEmptyState | null;
    mediaVariants?: { light: ResolvedChatEmptyState | null; dark: ResolvedChatEmptyState | null };
    availableActions?: readonly EmptyChatActionId[];
    preview?: boolean;
    owner?: boolean;
    canEdit?: boolean;
    mode?: string;
    draftImages?: Readonly<Record<string, string>>;
}>();
const emit = defineEmits<{
    action: [id: EmptyChatActionId];
    editWidget: [request: { blockId: string; action: 'replace' | 'remove' }, event: MouseEvent];
}>();
const root = ref<HTMLElement | null>(null);
const { width } = useElementSize(root, { width: 780, height: 0 });
const catalog = useChatHomeWidgets();
const defaults = resolveChatEmptyState({}, 'light')!.actions;
const capacity = computed(() => workspaceHomeTrackCapacity(width.value || 780));

function widgetAvailable(block: Extract<WorkspaceHomeBlock, { kind: 'widget' }>) {
    return catalog.value.some(item => item.pluginId === block.pluginId && item.id === block.widgetId);
}

function isVisible(block: WorkspaceHomeBlock) {
    if (block.kind === 'widget') return props.owner || props.preview || widgetAvailable(block);
    if (block.kind === 'action') return (props.availableActions ?? EMPTY_CHAT_ACTION_IDS).includes(block.actionId);
    if (block.kind === 'artwork') return Boolean(block.image || block.image === undefined && block.themeSlot && props.appearance?.[block.themeSlot]);
    return Boolean(block.text ?? (block.kind === 'heading' ? props.appearance?.heading : props.appearance?.description));
}

const rows = computed(() => props.layout.rows.flatMap(row => {
    const cells = row.cells.flatMap(cell => {
        const blocks = cell.blocks.filter(isVisible);
        return blocks.length || !cell.blocks.length ? [{ ...cell, blocks }] : [];
    });
    if (!cells.some(cell => cell.blocks.length)) return [];
    const columns = Math.min(row.columns, capacity.value) as typeof row.columns;
    const placements = packWorkspaceHomeRow({ ...row, cells }, columns)
        .flatMap((line, rowIndex) => line.map(cell => ({ cell, gridRow: rowIndex + 1 })));
    return [{ id: row.id, columns, placements }];
}));

function action(block: Extract<WorkspaceHomeBlock, { kind: 'action' }>) {
    const inherited = props.appearance?.actions.find(item => item.id === block.actionId)
        ?? defaults.find(item => item.id === block.actionId)!;
    return {
        label: block.label ?? inherited.label,
        description: block.description ?? inherited.description,
        icon: block.icon ?? inherited.icon,
    };
}
const iconByAction = Object.fromEntries(EMPTY_CHAT_ACTION_IDS.map(id => [id, useIcon(
    () => (props.appearance?.actions.find(item => item.id === id)?.icon
        ?? defaults.find(item => item.id === id)!.icon) as IconToken,
)]));

function assetSrc(id: string) {
    return props.draftImages?.[id] ?? workspaceHomeAssetPath(id);
}
function variantArt(block: Extract<WorkspaceHomeBlock, { kind: 'artwork' }>, variant?: ResolvedChatEmptyState | null) {
    const image = block.themeSlot && variant?.[block.themeSlot];
    return image ? { ...image, alt: block.alt ?? image.alt } : undefined;
}

function tileWidth(span: number, columns: number) {
    return (width.value - (columns - 1) * 16) / columns * span + (span - 1) * 16;
}
</script>

<template>
    <section ref="root" class="workspace-chat-home" aria-label="Workspace start screen">
        <WorkspaceChatHomeBackdrop
            v-if="preview"
            :backdrop="layout.backdrop"
            :appearance="appearance"
            :media-variants="mediaVariants"
            :mode="mode"
            :draft-images="draftImages"
        />
        <div
            v-for="row in rows" :key="row.id"
            class="workspace-chat-home-row"
            :style="{ gridTemplateColumns: 'repeat(' + row.columns + ', minmax(0, 1fr))' }"
        >
            <div
                v-for="{ cell, gridRow } in row.placements" :key="cell.id"
                class="workspace-chat-home-cell"
                :style="{ gridColumn: 'span ' + cell.span, gridRow }"
            >
                <slot v-for="block in cell.blocks" :key="block.id" name="block" :block="block">
                    <h1 v-if="block.kind === 'heading'" class="workspace-chat-home-heading" :style="{ color: block.color }">
                        {{ block.text ?? appearance?.heading }}
                    </h1>
                    <p v-else-if="block.kind === 'text'" class="workspace-chat-home-copy" :style="{ color: block.color }">
                        {{ block.text ?? appearance?.description }}
                    </p>
                    <template v-else-if="block.kind === 'artwork'">
                        <ChatEmptyStateMedia
                            v-if="block.image"
                            class="workspace-chat-home-artwork"
                            :src="assetSrc(block.image.assetId)"
                            :alt="block.alt"
                        />
                        <ChatEmptyStateColorMedia
                            v-else-if="variantArt(block, appearance)"
                            class="workspace-chat-home-artwork"
                            :fallback="variantArt(block, appearance)!"
                            :light="variantArt(block, mediaVariants?.light)"
                            :dark="variantArt(block, mediaVariants?.dark)"
                        />
                    </template>
                    <UButton
                        v-else-if="block.kind === 'action'"
                        color="neutral" variant="outline"
                        class="workspace-chat-home-action"
                        :data-empty-chat-action="preview ? undefined : block.actionId"
                        :aria-label="action(block).label"
                        :disabled="preview"
                        @click="emit('action', block.actionId)"
                    >
                        <UIcon :name="block.icon ?? iconByAction[block.actionId]?.value ?? action(block).icon" class="size-5 shrink-0" aria-hidden="true" />
                        <span class="min-w-0">
                            <span class="block font-semibold">{{ action(block).label }}</span>
                            <span v-if="action(block).description" class="block text-sm font-normal text-muted">{{ action(block).description }}</span>
                        </span>
                    </UButton>
                    <div v-else-if="block.kind === 'widget'" class="workspace-chat-home-widget">
                        <NuxtErrorBoundary v-if="widgetAvailable(block)">
                            <PortableChatHomeWidget
                                :plugin-id="block.pluginId" :widget-id="block.widgetId"
                                :placement-id="block.id" :settings="block.settings"
                                :width="tileWidth(cell.span, row.columns) < 360 ? 'compact' : 'regular'"
                                :preview="preview"
                            />
                            <template #error="{ clearError }">
                                <div class="workspace-chat-home-unavailable">
                                    <span role="status">Widget could not load</span>
                                    <UButton v-if="!preview" color="neutral" variant="outline" size="xs" @click="clearError()">
                                        Retry
                                    </UButton>
                                </div>
                            </template>
                        </NuxtErrorBoundary>
                        <div v-else class="workspace-chat-home-unavailable">
                            <span>Widget unavailable</span>
                            <div v-if="canEdit && !preview" class="flex flex-wrap justify-center gap-1">
                                <UButton color="neutral" variant="outline" size="xs" aria-label="Replace unavailable widget"
                                    @click="emit('editWidget', { blockId: block.id, action: 'replace' }, $event)">Replace</UButton>
                                <UButton color="neutral" variant="ghost" size="xs" aria-label="Remove unavailable widget"
                                    @click="emit('editWidget', { blockId: block.id, action: 'remove' }, $event)">Remove</UButton>
                            </div>
                        </div>
                    </div>
                </slot>
            </div>
        </div>
    </section>
</template>

<style scoped>
.workspace-chat-home {
    position: relative;
    width: min(100%, 780px);
    min-width: 0;
    display: grid;
    gap: 20px;
    margin-inline: auto;
    color: var(--md-on-surface);
    overflow-wrap: anywhere;
}
.workspace-chat-home-row,
.workspace-chat-home-cell {
    display: grid;
    gap: 12px;
    min-width: 0;
}
.workspace-chat-home-row {
    gap: 16px;
    position: relative;
    align-items: start;
}
.workspace-chat-home-heading {
    font-size: clamp(24px, 3.4cqw, 38px);
    font-weight: 700;
    line-height: 1.16;
    text-wrap: balance;
}
.workspace-chat-home-copy {
    white-space: pre-wrap;
    color: var(--md-on-surface-variant);
}
.workspace-chat-home-artwork {
    display: block;
    max-width: 100%;
    width: auto;
    height: auto;
    max-height: 240px;
    margin-inline: auto;
    object-fit: contain;
}
.workspace-chat-home-action {
    width: 100%;
    height: auto;
    min-height: 48px;
    white-space: normal;
    text-align: start;
}
.workspace-chat-home-widget {
    min-width: 0;
    min-height: 120px;
}
.workspace-chat-home-widget:has(> section) {
    padding: 12px;
    border: 1px solid var(--md-outline-variant);
    border-radius: var(--md-border-radius-large, 14px);
    background: var(--md-surface);
}
.workspace-chat-home-unavailable {
    border: 1px dashed var(--md-outline-variant);
    border-radius: var(--md-border-radius);
    min-height: 120px;
    display: grid;
    place-items: center;
    align-content: center;
    gap: 0.5rem;
    color: var(--md-on-surface-variant);
    font-size: 0.875rem;
}
</style>
