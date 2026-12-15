<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch, type Directive } from 'vue';
import { useEventListener } from '@vueuse/core';
import {
    homeGridColumns as columns, homeGridMaxHeight, homeGridMinWidth, type HomeTile,
    type WorkspaceHomeBlock, type WorkspaceHomeLayout,
} from '~~/shared/workspace-chat-home/schema';
import {
    blocksOf, bounds, gridBands, gridBottom, gridGap, gridStep, measureTiles,
    moveBand, placeTile, screenTiles,
} from '~~/shared/workspace-chat-home/grid';

const props = defineProps<{
    layout: WorkspaceHomeLayout;
    compact: boolean;
    editing?: boolean;
    selected?: string;
    visible: (block: WorkspaceHomeBlock) => boolean;
    typing?: (block: WorkspaceHomeBlock) => boolean;
    label?: (block: WorkspaceHomeBlock) => string;
}>();
const emit = defineEmits<{
    arrange: [tiles: HomeTile[], compact: boolean, id: string];
    projection: [tiles: HomeTile[], compact: boolean];
    select: [block: WorkspaceHomeBlock, controls: boolean];
    add: [x: number, y: number];
    dismiss: [];
    moving: [active: boolean];
}>();
const root = ref<HTMLElement>();
const blocks = computed(() => new Map(blocksOf(props.layout).filter(props.visible).map(b => [b.id, b])));
const heights = ref(new Map<string, number>());
const tiles = computed(() => measureTiles(screenTiles(props.layout, props.compact)
    .filter(t => blocks.value.has(t.id)), heights.value));
watch([tiles, () => props.compact, () => props.editing], ([items, compact, editing]) => {
    if (editing) emit('projection', items, compact);
}, { immediate: true });

const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(entries => {
    for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.measure!;
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        if (height > 0) heights.value.set(id, Math.min(homeGridMaxHeight, Math.ceil((height + gridGap) / gridStep)));
    }
});
const vMeasure: Directive<HTMLElement> = {
    mounted(el) { observer?.observe(el); },
    unmounted(el) { observer?.unobserve(el); heights.value.delete(el.dataset.measure!); },
};
onBeforeUnmount(() => observer?.disconnect());

type Mode = 'move' | 'left' | 'right' | 'top' | 'bottom' | 'row';
const directions = ['left', 'right', 'top', 'bottom'] as const;
const minWidth = computed(() => props.compact ? 6 : homeGridMinWidth);
const bands = computed(() => gridBands(tiles.value));
const gesture = shallowRef<{
    mode: Mode; pointer: number; from: HomeTile; base: HomeTile[];
    x: number; y: number; top: number; row: number;
}>();
const preview = shallowRef<HomeTile[]>();
const hint = ref('');
const current = computed(() => preview.value ?? tiles.value);
const entries = computed(() => current.value.map(tile => ({ tile, block: blocks.value.get(tile.id)! })));
const bottom = computed(() => Math.max(gridBottom(current.value), gridBottom(tiles.value)));
let scrollFrame = 0;
let hold: ReturnType<typeof setTimeout> | undefined;
let suppressClick = false;
function cancel() {
    clearTimeout(hold); hold = undefined;
    cancelAnimationFrame(scrollFrame);
    if (preview.value) emit('moving', false);
    preview.value = undefined;
    gesture.value = undefined;
    hint.value = '';
}
onBeforeUnmount(cancel);
useEventListener('blur', cancel);
watch([() => props.compact, () => props.layout, () => props.editing], cancel);

function start(event: PointerEvent, tile: HomeTile, mode: Mode, row = -1) {
    if (event.button !== 0 || !event.isPrimary || !root.value) return;
    cancel();
    suppressClick = false;
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    gesture.value = { mode, from: tile, base: tiles.value, x: event.clientX, y: event.clientY,
        pointer: event.pointerId, top: root.value.getBoundingClientRect().top, row };
    if (event.pointerType !== 'touch' || mode !== 'move' || handle.hasAttribute('data-block-id')) return;
    hold = setTimeout(() => {
        if (gesture.value) pickup();
    }, 360);
}
function pickup() {
    if (!gesture.value || preview.value) return;
    preview.value = gesture.value.base;
    suppressClick = true;
    hint.value = 'Move';
    emit('moving', true);
}
function propose(base: HomeTile[], tile: HomeTile, mode: Mode, dx: number, dy: number) {
    const next = { ...tile };
    if (mode === 'move') {
        next.x += dx;
        next.y += dy;
    } else if (mode === 'right') next.w = Math.max(minWidth.value, Math.min(columns - tile.x, tile.w + dx));
    else if (mode === 'left') {
        next.x = Math.max(0, Math.min(tile.x + tile.w - minWidth.value, tile.x + dx));
        next.w = tile.w + tile.x - next.x;
    } else if (mode === 'top' || mode === 'bottom') {
        next.fixed = true;
        if (mode === 'bottom') next.h += dy;
        else {
            next.y = Math.max(0, tile.y + tile.h - homeGridMaxHeight, Math.min(tile.y + tile.h - 1, tile.y + dy));
            next.h = tile.h + tile.y - next.y;
        }
    }
    const target = bounds(next);
    const result = placeTile(base, target, mode === 'move');
    const shifted = result.tiles.some((t, i) => t.id !== tile.id && t.y !== base[i]?.y);
    hint.value = mode !== 'move' ? target.w + ' × ' + target.h :
        result.swapped ? 'Swap' : shifted ? 'Make room' : 'Move';
    return result.tiles;
}
function track(event: PointerEvent) {
    const g = gesture.value;
    if (!g || g.pointer !== event.pointerId || !root.value) return;
    const distance = Math.hypot(event.clientX - g.x, event.clientY - g.y);
    if (!preview.value) {
        if (distance < 5) return;
        if (event.pointerType === 'touch' && g.mode === 'move' && hold) return cancel();
        pickup();
    }
    const box = root.value.getBoundingClientRect();
    const zoom = box.width / root.value.offsetWidth || 1;
    const dx = Math.round((event.clientX - g.x) / ((box.width + gridGap * zoom) / columns));
    const dy = Math.round((event.clientY - g.y + g.top - box.top) / (gridStep * zoom));
    if (g.mode === 'row') {
        const y = (event.clientY - box.top) / (gridStep * zoom);
        const groups = gridBands(g.base);
        const gap = groups.filter(b => y > (b.y + b.end) / 2).length;
        const to = gap > g.row ? gap - 1 : gap;
        preview.value = moveBand(g.base, g.row, to);
        hint.value = 'Row ' + (to + 1);
    } else preview.value = propose(g.base, g.from, g.mode, dx, dy);
    cancelAnimationFrame(scrollFrame);
    const pane = root.value.closest('.chat-input-wrapper');
    if (!pane || event.type !== 'pointermove') return;
    const area = pane.getBoundingClientRect();
    const step = event.clientY < area.top + 85 ? -8 : event.clientY > area.bottom - 44 ? 8 : 0;
    const before = pane.scrollTop;
    pane.scrollTop += step;
    if (before !== pane.scrollTop) scrollFrame = requestAnimationFrame(() => track(event));
}
function finish(event: PointerEvent) {
    const g = gesture.value;
    if (!g || g.pointer !== event.pointerId) return;
    track(event);
    const next = preview.value;
    cancel();
    if (!next) return;
    if (JSON.stringify(next) !== JSON.stringify(g.base)) emit('arrange', next, props.compact, g.mode === 'row' ? '' : g.from.id);
    else if (g.mode === 'move') emit('select', blocks.value.get(g.from.id)!, true);
}
function choose(event: MouseEvent, block: WorkspaceHomeBlock, controls = false) {
    if (suppressClick && event.detail) { suppressClick = false; return; }
    emit('select', block, controls);
}
function keys(event: KeyboardEvent, tile: HomeTile, mode: Mode) {
    const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft');
    const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp');
    if (!dx && !dy) return;
    event.preventDefault();
    const next = propose(tiles.value, tile, mode, dx, dy);
    if (JSON.stringify(next) !== JSON.stringify(tiles.value)) emit('arrange', next, props.compact, tile.id);
}
function moveRow(index: number, step: number) {
    const next = moveBand(tiles.value, index, index + step);
    if (next !== tiles.value) emit('arrange', next, props.compact, '');
}
function vacant(event: MouseEvent) {
    if (!props.editing || !root.value) return;
    if (props.selected) return emit('dismiss');
    const box = root.value.getBoundingClientRect();
    const zoom = box.width / root.value.offsetWidth || 1;
    emit('add', Math.max(0, Math.min(columns - minWidth.value, Math.floor((event.clientX - box.left) / ((box.width + gridGap * zoom) / columns)))),
        Math.max(0, Math.floor((event.clientY - box.top) / (gridStep * zoom))));
}
</script>

<template>
    <div ref="root" class="home-grid" :class="{ arranging: editing, moving: preview }"
        :style="{ '--step': gridStep + 'px', '--gap': gridGap + 'px', '--tracks': columns,
            minHeight: Math.max(0, (bottom + (editing ? 1 : 0)) * gridStep - gridGap) + 'px' }"
        @click.self="vacant" @pointermove="track" @pointerup="finish"
        @lostpointercapture="cancel" @pointercancel="cancel"
        @keydown.esc="event => { if (gesture) { event.stopPropagation(); cancel(); } }"
        @touchmove="event => { if (preview && event.cancelable) event.preventDefault(); }">
        <div v-for="{ tile, block } in entries" :key="tile.id"
            class="workspace-chat-home-block home-grid-tile" :data-block="tile.id"
            :data-surface="tile.style?.surface" :data-spacing="tile.style?.spacing"
            :data-align="tile.style?.align" :data-kind="block.kind"
            :class="{ selected: editing && selected === tile.id, explicit: tile.fixed, lifted: preview && gesture?.from.id === tile.id }"
            :style="{ gridColumn: (tile.x + 1) + ' / span ' + tile.w, gridRow: (tile.y + 1) + ' / span ' + tile.h }">
            <div class="tile-scroll">
                <div v-measure class="tile-content" :data-measure="tile.id">
                    <slot :block="block" :width="tile.w" />
                </div>
            </div>
            <template v-if="editing">
                <div v-if="!typing?.(block)" class="tile-hit" aria-hidden="true" @contextmenu.prevent
                    @pointerdown="start($event, tile, 'move')" @click="choose($event, block)" />
                <button type="button" class="tile-grip" :data-block-id="tile.id" :aria-label="label?.(block) || 'Move widget'"
                    title="Drag to move or use the arrow keys" @pointerdown="start($event, tile, 'move')"
                    @keydown="keys($event, tile, 'move')" @click="choose($event, block, true)">
                    <UIcon name="i-lucide-grip" />
                </button>
                <template v-if="selected === tile.id">
                    <button v-for="edge in directions" :key="edge" type="button" class="tile-edge"
                        :data-edge="edge" :aria-label="'Resize ' + edge + ' edge of ' + (label?.(block) || 'widget')"
                        @pointerdown.prevent="start($event, tile, edge)" @keydown="keys($event, tile, edge)" />
                </template>
                <span v-if="preview && gesture?.from.id === tile.id" class="tile-hint">{{ hint }}</span>
            </template>
        </div>
        <template v-if="editing">
            <div v-for="(band, i) in bands" :key="i" class="band-grip" :data-row="i"
                :style="{ top: band.y * gridStep + 'px' }">
                <button v-if="bands.length > 1" type="button" data-move="grip" :aria-label="'Reorder row ' + (i + 1)"
                    title="Move row" @pointerdown="start($event, tiles.find(t => t.id === band.ids[0])!, 'row', i)"
                    @keydown.up.prevent="moveRow(i, -1)" @keydown.down.prevent="moveRow(i, 1)">
                    <UIcon name="i-lucide-grip-vertical" />
                </button>
            </div>
            <button type="button" class="grid-add" aria-label="Add widget" :style="{ gridRow: bottom + 1 }"
                @click="emit('add', 0, bottom)"><UIcon name="i-lucide-plus" />Add widget</button>
        </template>
    </div>
</template>

<style scoped>
.home-grid {
    position: relative;
    display: grid;
    grid-template-columns: repeat(var(--tracks), minmax(0, 1fr));
    grid-auto-rows: calc(var(--step) - var(--gap));
    gap: var(--gap);
    width: 100%;
    min-width: 0;
    isolation: isolate;
    --tile-radius: var(--md-border-radius-large, 16px);
}
.home-grid.arranging {
    cursor: copy;
    background: radial-gradient(circle at 1px 1px, color-mix(in srgb, var(--md-on-surface) 18%, transparent) 1px, transparent 1.5px)
        calc(-.5 * var(--gap)) calc(-.5 * var(--gap)) / calc((100% + var(--gap)) / var(--tracks)) var(--step);
}
.home-grid-tile {
    position: relative;
    min-height: 0;
    min-width: 0;
    border-radius: var(--tile-radius);
    cursor: auto;
    container: home-tile / inline-size;
}
.tile-scroll { max-height: 100%; overflow: auto; border-radius: inherit; scrollbar-width: thin; }
.tile-content { display: flow-root; min-width: 0; }
.home-grid-tile:is(.explicit, [data-kind="artwork"]) .tile-scroll,
.home-grid-tile:is(.explicit, [data-kind="artwork"]) .tile-content,
.home-grid-tile:is(.explicit, [data-kind="artwork"]) :deep(.workspace-chat-home-block-body) { height: 100%; }
.home-grid-tile :deep(.chat-empty-artwork) { height: 100%; margin: 0; }
.home-grid-tile :deep(.workspace-chat-home-action) { width: 100%; max-width: 100%; margin: 0; }
.home-grid-tile.explicit :deep(.workspace-chat-home-action) { min-height: 100%; }
.home-grid-tile :deep(.chat-empty-description) { margin: 0; }
.home-grid-tile[data-surface="solid"] { background: var(--md-surface); }
.home-grid-tile[data-surface="tinted"] { background: color-mix(in srgb, var(--md-primary) 12%, var(--md-surface)); }
.home-grid-tile[data-surface="frosted"] { background: color-mix(in srgb, var(--md-surface) 68%, transparent); backdrop-filter: blur(12px); }
.home-grid-tile:is([data-surface="solid"],[data-surface="frosted"],[data-surface="tinted"]) .tile-content { padding: 10px; }
.home-grid-tile[data-spacing="compact"] .tile-content { padding: 4px; }
.home-grid-tile[data-spacing="roomy"] .tile-content { padding: 16px; }
.home-grid-tile[data-align="center"] { align-content: center; }
.home-grid-tile[data-align="end"] { align-content: end; }
@container home-tile (width < 210px) {
    .home-grid-tile :deep(.workspace-chat-home-action) { flex-direction: column; padding: 10px; gap: 5px; text-align: center; align-items: center; }
    .home-grid-tile :deep(.chat-empty-action-description), .home-grid-tile :deep(.chat-empty-action-chevron) { display: none; }
    .home-grid-tile :deep(.chat-empty-action-label) { overflow-wrap: anywhere; white-space: normal; }
}
.arranging .home-grid-tile { outline: 1px dashed color-mix(in srgb, var(--md-outline) 45%, transparent); outline-offset: 2px; }
.arranging .home-grid-tile:is(:hover,:focus-within,.selected,.lifted) { outline: 2px solid var(--md-primary); z-index: 2; }
.tile-hit { position: absolute; inset: 0; border-radius: inherit; cursor: grab; touch-action: pan-y; user-select: none; -webkit-touch-callout: none; }
.tile-grip, .band-grip button, .tile-edge {
    position: absolute;
    display: grid;
    place-items: center;
    cursor: grab;
    touch-action: none;
    user-select: none;
    color: var(--md-on-surface-variant);
    border-radius: 24px;
}
.tile-grip {
    top: -10px; left: -8px; width: 26px; height: 26px;
    opacity: 0; background: var(--md-primary); color: var(--md-on-primary); box-shadow: var(--app-elevation-low);
}
.home-grid-tile:is(.selected,:hover,:focus-within) .tile-grip { opacity: 1; }
.band-grip { position: absolute; left: -33px; width: 28px; height: 44px; }
.band-grip button { width: 100%; height: 100%; opacity: .55; }
.band-grip button:is(:hover,:focus-visible) { background: var(--md-surface-container-high); opacity: 1; }
.tile-edge { width: 30px; height: 30px; }
.tile-edge::after { content: ''; width: 8px; height: 22px; border: 2px solid var(--md-surface); border-radius: 6px; background: var(--md-primary); }
.tile-edge:is([data-edge="left"], [data-edge="right"]) { top: calc(50% - 15px); cursor: ew-resize; }
.tile-edge:is([data-edge="top"], [data-edge="bottom"]) { left: calc(50% - 15px); cursor: ns-resize; }
.tile-edge:is([data-edge="top"], [data-edge="bottom"])::after { rotate: 90deg; }
.tile-edge[data-edge="left"] { left: -18px; }
.tile-edge[data-edge="right"] { right: -18px; }
.tile-edge[data-edge="top"] { top: -18px; }
.tile-edge[data-edge="bottom"] { bottom: -18px; }
.home-grid button:focus-visible { outline: 2px solid var(--md-primary); outline-offset: 2px; }
.moving .home-grid-tile { outline-color: var(--md-primary); }
.moving .home-grid-tile:not(.lifted) { opacity: .72; }
.lifted { background: var(--md-surface); box-shadow: var(--app-elevation-medium); cursor: grabbing; }
.tile-hint { position: absolute; top: 6px; left: 50%; translate: -50% 0; padding: 3px 10px; background: var(--md-primary); color: var(--md-on-primary); border-radius: 16px; font-size: 12px; white-space: nowrap; pointer-events: none; }
.grid-add { grid-column: 1 / -1; display: flex; align-items: center; justify-content: center; gap: 6px; color: var(--md-primary); font-size: 14px; font-weight: 600; border: 1px dashed var(--md-outline-variant); border-radius: var(--tile-radius); }
.grid-add:hover { background: var(--md-surface-hover); }
@container chat-pane (width < 560px) { .band-grip { display: none; } }
</style>
