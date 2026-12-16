<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import { useElementSize, createReusableTemplate } from '@vueuse/core';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { useIcon } from '~/composables/useIcon';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import type { IconToken } from '~/config/icon-tokens';
import {
    EMPTY_CHAT_ACTION_IDS,
    EMPTY_CHAT_ACTIONS,
    type EmptyChatActionId,
    type ResolvedChatEmptyState,
} from '~/theme/_shared/chat-empty-state';
import { chatHomeWidgetSettings, useChatHomeWidgets, useChatHomeWidgetSourcesReady } from '~/composables/plugins/useChatHomeWidgets';
import { packWorkspaceHomeRow, workspaceHomeTrackCapacity } from '~~/shared/workspace-chat-home/packing';
import HomeGrid from './HomeGrid.vue';
import { workspaceHomeAssetPath, type HomeTile, type WorkspaceHomeBlock, type WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';
import { draftWidgetHtml } from './widget-library';
import ChatEmptyStateColorMedia from '../ChatEmptyStateColorMedia.vue';
import ChatEmptyStateMedia from '../ChatEmptyStateMedia.vue';
import GeneratedHomeWidget from './GeneratedHomeWidget.vue';
const PortableChatHomeWidget = defineAsyncComponent(() => import('~/components/plugins/PortableChatHomeWidget.vue'));

const props = defineProps<{
    layout: WorkspaceHomeLayout;
    appearance?: ResolvedChatEmptyState | null;
    mediaVariants?: { light: ResolvedChatEmptyState | null; dark: ResolvedChatEmptyState | null };
    availableActions?: readonly EmptyChatActionId[];
    preview?: boolean;
    owner?: boolean;
    canEdit?: boolean;
    draftImages?: Readonly<Record<string, string>>;
    /** Owner edit mode: keep empty rows and cells and expose editing slots. */
    editing?: boolean;
    selected?: string;
    typing?: (block: WorkspaceHomeBlock) => boolean;
    blockLabel?: (block: WorkspaceHomeBlock) => string;
    previewWorkspaceId?: string;
    /** Blocks the parent renders itself through the `block` slot. */
    overrideBlock?: (block: WorkspaceHomeBlock) => boolean;
    /** Shortcut whose label and description the parent edits through the `action-text` slot. */
    editingAction?: string;
}>();
const emit = defineEmits<{
    prompt: [text: string];
    customize: [id?: string];
    arrange: [tiles: HomeTile[], compact: boolean, id: string];
    projection: [tiles: HomeTile[], compact: boolean];
    select: [block: WorkspaceHomeBlock, controls: boolean];
    pick: [id: string];
    add: [x: number, y: number];
    dismiss: [];
    moving: [active: boolean];
    action: [id: EmptyChatActionId];
    editWidget: [request: { blockId: string; action: 'replace' | 'remove' }, event: MouseEvent];
}>();
const [DefineBlock, ReuseBlock] = createReusableTemplate<{ block: WorkspaceHomeBlock; compact: boolean; square?: boolean }>();
const root = ref<HTMLElement | null>(null);
let hold: ReturnType<typeof setTimeout> | undefined;
let origin: { x: number; y: number } | undefined;
function cancelHold() {
    clearTimeout(hold);
    origin = undefined;
}
function startHold(event: PointerEvent) {
    cancelHold();
    const target = event.target as HTMLElement;
    if (!props.canEdit || props.preview || props.editing || !event.isPrimary || event.button !== 0 ||
        target.closest('a,input,textarea,select,[contenteditable],button:not(.workspace-chat-home-action),.home-design')) return;
    const id = target.closest<HTMLElement>('[data-block]')?.dataset.block;
    origin = { x: event.clientX, y: event.clientY };
    hold = setTimeout(() => {
        if (origin && props.canEdit && root.value?.getClientRects().length) emit('customize', id);
        cancelHold();
    }, 500);
}
function trackHold(event: PointerEvent) {
    if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 8) cancelHold();
}
onBeforeUnmount(cancelHold);
const { width: measuredWidth } = useElementSize(root, { width: 780, height: 0 });
// Switching grids changes this same element's height. Wait for resize
// delivery to finish and ignore hidden panes when Customize opens.
const width = ref(780);
watch(measuredWidth, (next, _, cleanup) => {
    if (!next || next === width.value) return;
    const frame = requestAnimationFrame(() => { width.value = next; });
    cleanup(() => cancelAnimationFrame(frame));
});
const board = computed(() => props.editing || props.layout.grid || width.value < 540);
const active = useCachedViewActivity();
const catalog = useChatHomeWidgets();
const widgetSourcesReady = useChatHomeWidgetSourcesReady();
const capacity = computed(() => workspaceHomeTrackCapacity(width.value));

function widgetEntry(block: Extract<WorkspaceHomeBlock, { kind: 'widget' }>) {
    return catalog.value.find(item => item.pluginId === block.pluginId && item.id === block.widgetId);
}
function widgetAvailable(block: Extract<WorkspaceHomeBlock, { kind: 'widget' }>) {
    return !!widgetEntry(block);
}

function isVisible(block: WorkspaceHomeBlock) {
    if (props.editing || block.kind === 'generated') return true;
    if (block.kind === 'widget') return active.value && (props.owner || props.preview || !widgetSourcesReady.value || widgetAvailable(block));
    if (block.kind === 'action') return (props.availableActions ?? EMPTY_CHAT_ACTION_IDS).includes(block.actionId);
    if (block.kind === 'artwork') return Boolean(block.image || block.image === undefined && block.themeSlot && props.appearance?.[block.themeSlot]);
    return Boolean(block.text ?? (block.kind === 'heading' ? props.appearance?.heading : props.appearance?.description));
}

// The theme's start screen is a column: artwork, heading, copy, then a card grid.
// Rows with that shape dissolve into the same markup (see the styles below), so
// theme CSS lays them out exactly as it does the built-in screen.
// Widgets load after the composer is usable; ChatContainer anchors it for them.
const hasWidgets = computed(() => props.layout.rows.some(row => row.cells.some(cell => cell.blocks.some(block => block.kind === 'widget' || block.kind === 'generated'))));
const themeColumns = computed(() => props.appearance?.layout === 'stacked' ? 1 : 3);
const rows = computed(() => props.layout.rows.flatMap(row => {
    const cells = row.cells.flatMap(cell => {
        const blocks = cell.blocks.filter(isVisible);
        return blocks.length || !cell.blocks.length ? [{ ...cell, blocks }] : [];
    });
    if (!cells.some(cell => cell.blocks.length)) return [];
    const actions = cells.every(cell => cell.blocks.every(block => block.kind === 'action'));
    // A row the owner styled keeps its own box: it never dissolves into the theme's column.
    const surface = row.style?.surface;
    const flow = !surface && !row.style?.align && actions && row.columns === themeColumns.value
            && cells.every(cell => !cell.blocks.length || cell.span === 1 && cell.blocks.length === 1) ? 'native'
        : row.columns === 1 && !actions && !row.style ? 'stack' : 'grid';
    // Leave room for the icon, label and chevron even in mixed or styled rows.
    // Editor gutters must never force an extra column onto a narrow phone.
    const hasShortcut = cells.some(cell => cell.blocks.some(block => block.kind === 'action'));
    const tracks = hasShortcut && width.value < 480 ? 1 : capacity.value;
    const columns = Math.min(row.columns, tracks) as typeof row.columns;
    const lines = !cells.length ? [[]] : packWorkspaceHomeRow({ ...row, cells }, columns);
    const placements = lines.flatMap((line, rowIndex) => line.map(cell => ({ cell, gridRow: rowIndex + 1 })));
    return [{ id: row.id, row, columns, placements, flow, actions: actions && !surface && !row.style?.align }];
}));

function action(block: Extract<WorkspaceHomeBlock, { kind: 'action' }>) {
    const inherited = props.appearance?.actions.find(item => item.id === block.actionId)
        ?? EMPTY_CHAT_ACTIONS.find(item => item.id === block.actionId)!;
    return {
        label: block.label ?? inherited.label,
        description: block.description ?? inherited.description,
        icon: block.icon ?? inherited.icon,
    };
}
function shortcutLabel(block: Extract<WorkspaceHomeBlock, { kind: 'action' }>, square?: boolean) {
    const label = action(block).label;
    if (!square || block.label != null || label !== EMPTY_CHAT_ACTIONS.find(a => a.id === block.actionId)?.label) return label;
    switch (block.actionId) {
        case 'start-chat': return 'New chat';
        case 'start-project': return 'New project';
        case 'create-document': return 'New doc';
        case 'open-image-library': return 'Images';
        case 'open-theme-settings': return 'Themes';
        case 'new-system-prompt': return 'New prompt';
        case 'open-system-prompts': return 'Prompts';
        default: return label;
    }
}
const iconByAction = Object.fromEntries(EMPTY_CHAT_ACTION_IDS.map(id => [id, useIcon(
    () => (props.appearance?.actions.find(item => item.id === id)?.icon
        ?? EMPTY_CHAT_ACTIONS.find(item => item.id === id)!.icon) as IconToken,
)]));

const rootProps = useThemeOverrides({ component: 'section', context: 'chat', identifier: 'chat.empty-state', isNuxtUI: false });
const actionProps = Object.fromEntries(EMPTY_CHAT_ACTION_IDS.map(id => [id, useThemeOverrides({
    component: 'button', context: 'chat', identifier: 'chat.empty.' + id, isNuxtUI: true,
})]));
const chevronIcon = useIcon('ui.chevron.right');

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
    <DefineBlock v-slot="{ block, compact, square }">
        <slot v-if="editing && overrideBlock?.(block)" name="block" :block="block" />
        <div v-else class="workspace-chat-home-block-body" :inert="editing && block.id !== editingAction || (preview && block.kind === 'action') || undefined">
            <h1 v-if="block.kind === 'heading'" class="chat-empty-heading workspace-chat-home-heading" :data-home-custom="block.text !== undefined || undefined" :style="{ color: block.color }">
                {{ block.text ?? appearance?.heading }}
            </h1>
            <p v-else-if="block.kind === 'text'" class="chat-empty-description workspace-chat-home-copy" :data-home-custom="block.text !== undefined || undefined" :style="{ color: block.color }">
                {{ block.text ?? appearance?.description }}
            </p>
            <template v-else-if="block.kind === 'artwork'">
                <div v-if="block.image || block.image === undefined && variantArt(block, appearance)" class="chat-empty-artwork">
                    <ChatEmptyStateMedia
                        v-if="block.image"
                        class="workspace-chat-home-artwork"
                        :src="assetSrc(block.image.assetId)"
                        :alt="block.alt"
                    />
                    <ChatEmptyStateColorMedia
                        v-else
                        :class="block.themeSlot === 'accent' ? 'chat-empty-accent' : 'chat-empty-hero'"
                        :fallback="variantArt(block, appearance)!"
                        :light="variantArt(block, mediaVariants?.light)"
                        :dark="variantArt(block, mediaVariants?.dark)"
                    />
                </div>
                <div v-else-if="editing" class="workspace-chat-home-placeholder">
                    <UIcon name="i-lucide-image" class="size-6" aria-hidden="true" />
                    <span>Image hidden</span>
                </div>
            </template>
            <UButton
                v-else-if="block.kind === 'action'"
                color="neutral" variant="outline"
                v-bind="actionProps[block.actionId]?.value"
                class="chat-empty-action workspace-chat-home-action"
                :as="block.id === editingAction ? 'div' : undefined"
                :data-empty-chat-action="block.actionId"
                :aria-label="block.id === editingAction ? undefined : action(block).label"
                @click="editing || emit('action', block.actionId)"
            >
                <span v-if="block.iconImage" class="chat-empty-action-icon shortcut-image" aria-hidden="true">
                    <img :src="assetSrc(block.iconImage.assetId)" alt="" draggable="false" />
                </span>
                <span v-else class="chat-empty-action-icon" aria-hidden="true">
                    <UIcon :name="block.icon ?? iconByAction[block.actionId]?.value ?? action(block).icon" />
                </span>
                <span class="chat-empty-action-copy">
                    <template v-if="block.id === editingAction">
                        <span class="chat-empty-action-label"><slot name="action-text" :block="block" field="label" :text="action(block).label" /></span>
                        <span class="chat-empty-action-description"><slot name="action-text" :block="block" field="description" :text="action(block).description ?? ''" /></span>
                    </template>
                    <template v-else>
                        <span class="chat-empty-action-label">{{ shortcutLabel(block, square) }}</span>
                        <span v-if="action(block).description" class="chat-empty-action-description">{{ action(block).description }}</span>
                    </template>
                </span>
                <UIcon :name="chevronIcon" class="chat-empty-action-chevron" aria-hidden="true" />
            </UButton>
            <GeneratedHomeWidget v-else-if="block.kind === 'generated'" in-grid :block="block" :html="draftWidgetHtml(draftImages?.[block.assetId])"
                :preview="editing || preview" :preview-workspace-id="previewWorkspaceId" :can-edit="canEdit" @prompt="emit('prompt', $event)" />
            <div v-else-if="block.kind === 'widget'" class="workspace-chat-home-widget">
                <NuxtErrorBoundary v-if="widgetAvailable(block)">
                    <!-- Trusted plugins draw their own Vue widget; portable ones send UI data. -->
                    <component
                        :is="widgetEntry(block)!.component" v-if="widgetEntry(block)?.component"
                        :placement-id="block.id" :settings="chatHomeWidgetSettings(widgetEntry(block)!.settings, block.settings)"
                        :width="compact ? 'compact' : 'regular'"
                        :preview="preview || editing"
                    />
                    <PortableChatHomeWidget
                        v-else
                        :plugin-id="block.pluginId" :widget-id="block.widgetId"
                        :placement-id="block.id" :settings="block.settings"
                        :width="compact ? 'compact' : 'regular'"
                        :preview="preview || editing"
                    />
                    <template #error="{ clearError }">
                        <div class="workspace-chat-home-placeholder" role="status">
                            <UIcon name="i-lucide-circle-alert" class="size-6" aria-hidden="true" />
                            <span>This widget could not load.</span>
                            <UButton v-if="!preview" color="neutral" variant="soft" size="sm" @click="clearError()">
                                Try again
                            </UButton>
                        </div>
                    </template>
                </NuxtErrorBoundary>
                <div v-else-if="!widgetSourcesReady" class="workspace-chat-home-placeholder" role="status">
                    Loading widget…
                </div>
                <div v-else class="workspace-chat-home-placeholder">
                    <UIcon name="i-lucide-puzzle" class="size-6" aria-hidden="true" />
                    <span>This app is no longer available.</span>
                    <div v-if="canEdit && !preview && !editing" class="flex flex-wrap justify-center gap-2">
                        <UButton color="neutral" variant="soft" size="sm" aria-label="Replace unavailable widget"
                            @click="emit('editWidget', { blockId: block.id, action: 'replace' }, $event)">Replace</UButton>
                        <UButton color="neutral" variant="ghost" size="sm" aria-label="Remove unavailable widget"
                            @click="emit('editWidget', { blockId: block.id, action: 'remove' }, $event)">Remove</UButton>
                    </div>
                </div>
            </div>
        </div>
    </DefineBlock>
    <section
        ref="root" v-bind="rootProps" @pointerdown="startHold" @pointermove="trackHold"
        @pointerup="cancelHold" @pointercancel="cancelHold" @pointerleave="cancelHold"
        class="chat-empty-state workspace-chat-home" :class="{ 'workspace-chat-home--editing': editing, 'workspace-chat-home--widgets': hasWidgets, 'workspace-chat-home--columns': !!board || rows.some(row => row.flow === 'grid') }"
        :data-layout="appearance?.layout ?? 'cards'" aria-label="Workspace start screen"
    >
        <HomeGrid v-if="board" :layout="layout" :pane-width="width" :compact="width < 540" :editing="editing" :selected="selected"
            :visible="isVisible" :typing="typing" :label="blockLabel"
            @arrange="(tiles, compact, id) => emit('arrange', tiles, compact, id)"
            @projection="(tiles, compact) => emit('projection', tiles, compact)"
            @select="(block, controls) => emit('select', block, controls)" @pick="emit('pick', $event)"
            @moving="emit('moving', $event)" @add="(x,y) => emit('add', x, y)" @dismiss="emit('dismiss')">
            <template #default="{ block, width: span }">
                <ReuseBlock :block="block" :square="width < 540 && span === 4" :compact="(width + 12) * span / 12 - 12 < 360" />
            </template>
        </HomeGrid>
        <template v-else>
            <template v-for="row in rows" :key="row.id">
                <div
                    class="workspace-chat-home-row"
                    :class="['workspace-chat-home-row--' + row.flow, { 'chat-empty-actions': row.actions }]"
                    :data-surface="row.row.style?.surface" :data-spacing="row.row.style?.spacing" :data-align="row.row.style?.align"
                    :style="row.flow === 'grid' || (row.flow === 'native' && row.columns === 1)
                        ? { gridTemplateColumns: 'repeat(' + row.columns + ', minmax(0, 1fr))' } : undefined"
                >
                    <div
                        v-for="{ cell, gridRow } in row.placements" :key="cell.id"
                        class="workspace-chat-home-cell"
                        :style="row.flow === 'grid' ? { gridColumn: 'span ' + cell.span, gridRow } : undefined"
                    >
                        <div v-for="block in cell.blocks" :key="block.id" :data-block="block.id" class="workspace-chat-home-block">
                            <ReuseBlock :block="block" :compact="tileWidth(cell.span, row.columns) < 360" />
                        </div>
                    </div>
                </div>
            </template>
        </template>
    </section>
</template>

<!-- The theme start screen's base styles. Theme CSS targets these classes, so
     the editable home and the theme screen share one look. Space-saving rules
     hide only the theme's own copy, never text an owner wrote. -->
<style>
.chat-empty-state {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    width: min(100%, 780px);
    color: var(--md-on-surface);
    text-align: center;
}
.chat-empty-artwork {
    position: relative;
    display: flex;
    align-items: flex-end;
    justify-content: center;
    width: 100%;
    height: clamp(120px, 30cqh, 280px);
    margin-bottom: 16px;
}
.chat-empty-hero {
    width: auto;
    max-width: 100%;
    height: 100%;
    object-fit: contain;
}
.chat-empty-accent {
    position: absolute;
    top: 0;
    right: 10%;
    width: 22%;
    height: auto;
}
.chat-empty-heading {
    margin: 0;
    font-size: clamp(24px, 3.4cqw, 38px);
    line-height: 1.16;
    font-weight: 700;
    text-wrap: balance;
}
.chat-empty-description {
    max-width: 650px;
    margin: 12px 0 0;
    font-size: 16px;
    line-height: 1.45;
    color: var(--md-on-surface-variant);
    text-wrap: balance;
}
.chat-empty-actions {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    width: 100%;
    gap: 12px;
    margin-top: 24px;
}
.chat-empty-action {
    display: flex;
    align-items: flex-start;
    justify-content: flex-start;
    gap: 12px;
    padding: 16px;
    min-height: 100px;
    white-space: normal;
    text-align: start;
    border-radius: var(--md-border-radius-large, 14px);
}
/* Cards grow with their copy instead of inheriting a control's fixed height. */
@layer utilities {
    .chat-empty-action {
        height: auto !important;
    }
}
.chat-empty-action:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--md-primary));
    outline-offset: var(--app-focus-ring-offset, 3px);
}
.chat-empty-action-icon {
    display: grid;
    place-items: center;
    flex: 0 0 44px;
    height: 44px;
    border-radius: 50%;
    background: var(--md-surface-variant);
}
.workspace-chat-home-action .chat-empty-action-icon.shortcut-image {
    position: relative;
    aspect-ratio: 1;
    border-radius: 23%;
    overflow: hidden;
    background: transparent !important;
}
.shortcut-image img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.chat-empty-action-icon .iconify {
    width: 24px;
    height: 24px;
}
.chat-empty-action-chevron {
    display: none;
}
.chat-empty-action-copy {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
}
.chat-empty-action-label {
    font-size: 14px;
    line-height: 1.4;
    font-weight: 600;
}
.chat-empty-action-description {
    font-size: 13px;
    line-height: 1.45;
    font-weight: 400;
    color: var(--md-on-surface-variant);
}
.chat-empty-state[data-layout='stacked'] .chat-empty-actions {
    grid-template-columns: 1fr;
}
.chat-empty-state[data-layout='compact'] .chat-empty-action {
    align-items: center;
    min-height: 48px;
    padding: 10px 12px;
}
.chat-empty-state[data-layout='compact'] .chat-empty-action-description {
    display: none;
}
@container chat-pane (width < 900px) and (height > 420px) {
    .chat-empty-state[data-layout='cards'] .chat-empty-actions {
        grid-template-columns: 1fr;
    }
    .chat-empty-state[data-layout='cards'] .chat-empty-action {
        align-items: center;
        min-height: 64px;
    }
}
@container chat-pane (max-width: 620px) {
    .chat-empty-actions {
        gap: 8px;
    }
    .chat-empty-action {
        padding: 12px;
        gap: 8px;
    }
    .chat-empty-action-icon {
        flex-basis: 32px;
        height: 32px;
    }
    .chat-empty-action-icon .iconify {
        width: 20px;
        height: 20px;
    }
    .chat-empty-action-description {
        display: none;
    }
    .chat-empty-description {
        font-size: 14px;
    }
}
@container chat-pane (max-width: 440px) {
    .chat-empty-actions {
        grid-template-columns: 1fr;
        margin-top: 18px;
    }
    .chat-empty-action {
        min-height: 44px;
        align-items: center;
        padding: 8px 12px;
    }
    .chat-empty-artwork {
        max-height: 180px;
        margin-bottom: 12px;
    }
    .chat-empty-heading {
        font-size: 26px;
    }
}
@container chat-pane (max-height: 660px) {
    .chat-empty-artwork {
        height: 120px;
        margin-bottom: 10px;
    }
    .chat-empty-heading {
        font-size: 26px;
    }
    .chat-empty-description:not([data-home-custom]) {
        display: none;
    }
    .chat-empty-action {
        min-height: 44px;
        padding: 8px 12px;
        align-items: center;
    }
    .chat-empty-action-icon {
        flex-basis: 28px;
        height: 28px;
    }
    .chat-empty-action-description {
        display: none;
    }
    .chat-empty-actions {
        margin-top: 16px;
    }
}
@container chat-pane (max-height: 420px) {
    .chat-empty-artwork,
    :is(.chat-empty-heading, .chat-empty-description):not([data-home-custom]) {
        display: none;
    }
    .chat-empty-actions {
        grid-template-columns: repeat(3, minmax(0, 1fr));
        margin-top: 0;
        gap: 6px;
    }
    .chat-empty-action {
        justify-content: center;
        padding: 8px;
    }
    .chat-empty-action-icon {
        display: none;
    }
    .chat-empty-action-label {
        font-size: 12px;
    }
}
/* Typing on a touch screen keeps a compact title and the quick actions above
   the composer; artwork and copy give their space to the keyboard. */
#page-container[data-keyboard-open] .chat-empty-artwork,
#page-container[data-keyboard-open] .chat-empty-description:not([data-home-custom]),
#page-container[data-keyboard-open] .chat-empty-action-icon,
#page-container[data-keyboard-open] .chat-empty-action-description,
#page-container[data-keyboard-open] .chat-empty-action-chevron {
    display: none;
}
#page-container[data-keyboard-open] .chat-empty-heading {
    display: block;
    margin: 0;
    font-size: 20px;
    line-height: 1.25;
}
#page-container[data-keyboard-open] .chat-empty-actions {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
    margin-top: 10px;
}
#page-container[data-keyboard-open] .chat-empty-action {
    min-height: 40px;
    justify-content: center;
    align-items: center;
    padding: 6px 8px;
}
#page-container[data-keyboard-open] .chat-empty-action-label {
    font-size: 13px;
    text-align: center;
}
@container chat-pane (max-height: 260px) {
    #page-container[data-keyboard-open] .chat-empty-heading:not([data-home-custom]) {
        display: none;
    }
    #page-container[data-keyboard-open] .chat-empty-actions {
        margin-top: 0;
    }
}
@container chat-pane (max-height: 180px) {
    #page-container[data-keyboard-open] .chat-empty-actions {
        display: none;
    }
}
</style>

<style>
.workspace-chat-home {
    min-width: 0;
    overflow-wrap: anywhere;
}
.workspace-chat-home--editing {
    display: grid;
    gap: 24px;
    margin-inline: auto;
}
.workspace-chat-home-row--grid {
    position: relative;
    display: grid;
    gap: 16px;
    width: 100%;
    align-items: start;
}
.workspace-chat-home-row--grid[data-align="center"] { align-items: center; }
.workspace-chat-home-row--grid[data-align="end"] { align-items: end; }
.workspace-chat-home:not(.workspace-chat-home--editing) > .workspace-chat-home-row--grid:not(:first-child) {
    margin-top: 24px;
}
.workspace-chat-home-cell {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    min-width: 0;
    align-content: start;
}
/* Row styles an owner picks. Colors come from theme tokens, so every theme and
   mode keeps its own palette. Spacing beats the theme's card grid on purpose. */
.workspace-chat-home-row:is([data-surface='frosted'], [data-surface='solid'], [data-surface='tinted']) {
    padding: 14px;
    border: var(--md-border-width, 1px) solid var(--home-row-border);
    border-radius: calc(var(--md-border-radius-large, 14px) + min(12px, var(--md-border-radius-large, 14px)));
    background: var(--home-row-background);
}
.workspace-chat-home-row[data-surface='frosted'] {
    --home-row-border: color-mix(in srgb, var(--md-outline) 50%, transparent);
    --home-row-background: color-mix(in srgb, var(--md-surface) 72%, transparent);
    box-shadow: var(--app-elevation-low, none);
    -webkit-backdrop-filter: blur(14px);
    backdrop-filter: blur(14px);
}
.workspace-chat-home-row[data-surface='solid'] {
    --home-row-border: var(--md-outline-variant);
    --home-row-background: var(--md-surface-container, var(--md-surface));
}
.workspace-chat-home-row[data-surface='tinted'] {
    --home-row-border: color-mix(in srgb, var(--md-primary) 22%, transparent);
    --home-row-background: color-mix(in srgb, var(--md-primary) 8%, transparent);
}
.workspace-chat-home-row[data-spacing='compact'],
.workspace-chat-home-row[data-spacing='compact'] > .workspace-chat-home-cell { gap: 8px !important; }
.workspace-chat-home-row[data-spacing='roomy'] { gap: 28px !important; }
.workspace-chat-home-row[data-spacing='roomy'] > .workspace-chat-home-cell { gap: 20px !important; }
.workspace-chat-home-block {
    position: relative;
    min-width: 0;
}
/* Theme-shaped rows dissolve so their artwork, copy and cards become direct
   children of the column or card grid, exactly like the theme's own screen. */
.workspace-chat-home-row--stack,
.workspace-chat-home-row:is(.workspace-chat-home-row--stack, .workspace-chat-home-row--native) > .workspace-chat-home-cell,
.workspace-chat-home-row:is(.workspace-chat-home-row--stack, .workspace-chat-home-row--native) .workspace-chat-home-block,
.workspace-chat-home-row:is(.workspace-chat-home-row--stack, .workspace-chat-home-row--native) .workspace-chat-home-block-body {
    display: contents;
}
.workspace-chat-home-row--stack:not(:first-child) > .workspace-chat-home-cell:first-child
    > .workspace-chat-home-block:first-child > .workspace-chat-home-block-body > * {
    margin-top: 24px;
}
.workspace-chat-home-row--stack :is(.workspace-chat-home-block + .workspace-chat-home-block, .workspace-chat-home-cell + .workspace-chat-home-cell > .workspace-chat-home-block:first-child)
    > .workspace-chat-home-block-body > :not(.chat-empty-description, .chat-empty-heading) {
    margin-top: 12px;
}
.workspace-chat-home-row--stack .workspace-chat-home-block:not(:has(.chat-empty-artwork)) + .workspace-chat-home-block
    > .workspace-chat-home-block-body > .chat-empty-heading {
    margin-top: 12px;
}
.workspace-chat-home-row--stack :is(.workspace-chat-home-widget, .workspace-chat-home-action, .workspace-chat-home-placeholder) {
    align-self: stretch;
}
.workspace-chat-home--editing :is(.chat-empty-artwork, .chat-empty-description) {
    margin: 0;
}
.workspace-chat-home-copy {
    white-space: pre-wrap;
}
.workspace-chat-home-artwork {
    display: block;
    width: auto;
    max-width: 100%;
    height: 100%;
    object-fit: contain;
}
.workspace-chat-home-action {
    width: 100%;
}
.workspace-chat-home-widget {
    min-width: 0;
    min-height: 120px;
    padding: 16px;
    border: var(--md-border-width, 1px) solid var(--md-border-color, var(--md-outline-variant));
    border-radius: var(--md-border-radius-large, 14px);
    background: var(--md-surface);
    box-shadow: var(--app-elevation-low, none);
    text-align: start;
}
.workspace-chat-home-placeholder {
    min-height: 120px;
    display: grid;
    place-items: center;
    align-content: center;
    gap: 8px;
    padding: 16px;
    border: var(--md-border-width, 1px) dashed var(--md-outline-variant);
    border-radius: var(--md-border-radius-large, 14px);
    color: var(--md-on-surface-variant);
    font-size: 14px;
    text-align: center;
}
.workspace-chat-home-widget > .workspace-chat-home-placeholder {
    min-height: 88px;
    border: 0;
    padding: 0;
}
</style>
