<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch, type Directive } from 'vue';
import { useEventListener } from '@vueuse/core';
import { initialWidgetHeight } from './widget-layout';
import {
    homeGridColumns as columns, homeGridMaxHeight, homeGridMinWidth, phoneTileWidth, type HomeTile,
    type WorkspaceHomeBlock, type WorkspaceHomeLayout,
} from '~~/shared/workspace-chat-home/schema';
import {
    blocksOf, bounds, desktopDropY, desktopProjection, gridBands, gridBottom, gridGap, gridStep, measureTiles,
    resizePhoneTile, moveBand, phoneBoxes, phoneDrop, phoneStep, placeTile, screenTiles,
} from '~~/shared/workspace-chat-home/grid';

const props = defineProps<{
    layout: WorkspaceHomeLayout;
    compact: boolean;
    initialLayout?: boolean;
    paneWidth: number;
    editing?: boolean;
    selected?: string;
    visible: (block: WorkspaceHomeBlock) => boolean;
    /** Not for this person. Unlike other hidden blocks, it leaves no gap. */
    closed?: (block: WorkspaceHomeBlock) => boolean;
    hasControl?: (block: WorkspaceHomeBlock) => boolean;
    typing?: (block: WorkspaceHomeBlock) => boolean;
    label?: (block: WorkspaceHomeBlock) => string;
}>();
const emit = defineEmits<{
    arrange: [tiles: HomeTile[], compact: boolean, id: string];
    projection: [tiles: HomeTile[], compact: boolean];
    select: [block: WorkspaceHomeBlock, controls: boolean];
    pick: [id: string];
    add: [x: number, y: number];
    dismiss: [];
    moving: [active: boolean];
}>();
const root = ref<HTMLElement>();
const blocks = computed(() => new Map(blocksOf(props.layout).filter(props.visible).map(b => [b.id, b])));
const closed = computed(() => new Set(blocksOf(props.layout).filter(b => props.closed?.(b)).map(b => b.id)));
const step = computed(() => props.compact ? phoneStep(props.paneWidth) : gridStep);
const pixels = ref(new Map<string, number>());

const projection = computed(() => {
    const tiles = screenTiles(props.layout, props.compact, id => blocks.value.has(id), id => closed.value.has(id));
    if (props.editing || props.compact) return { tiles, stacked: new Set<string>() };
    return desktopProjection(tiles, props.paneWidth, id => blocks.value.get(id)!.kind);
});
function sizeTiles(visible: HomeTile[], compact: boolean, stacked?: Set<string>) {
    // Buttons and artwork fill their cells. Measuring them back into the
    // grid would freeze their old height across rotation or a return to Auto.
    const sizes = new Map<string, number>();
    for (const t of visible) {
        const kind = blocks.value.get(t.id)?.kind;
        // Legacy rows provision four tracks for an unmeasured design. Start
        // live Home at the skeleton's actual track count on SSR and hydration.
        // Saved layouts, phone squares and editor projections keep their sizing.
        const height = pixels.value.get(t.id) ?? (kind === 'generated' && !compact &&
            !props.editing && !props.layout.grid ? initialWidgetHeight : undefined);
        if (stacked?.has(t.id)) {
            sizes.set(t.id, 1);
        } else if (compact && (kind === 'action' || kind === 'artwork')) {
            sizes.set(t.id, kind === 'action' ? 1 : 2);
        } else if (height && kind !== 'artwork') {
            const rows = Math.ceil((height + gridGap) / step.value);
            sizes.set(t.id, Math.min(homeGridMaxHeight, rows));
        }
    }
    return measureTiles(visible, sizes);
}
const tiles = computed(() => sizeTiles(projection.value.tiles, props.compact, projection.value.stacked));
// SSR cannot know the viewport. Send the saved phone positions on the same
// nodes so CSS can select them before hydration, without mounting widgets twice.
const initialPhone = computed(() => {
    if (!props.initialLayout) return;
    const phone = screenTiles(props.layout, true, id => blocks.value.has(id), id => closed.value.has(id));
    return new Map(sizeTiles(phone, true).map(t => [t.id, t]));
});
// Stacked shortcuts occupy a full row on their own. Let CSS fit that row
// exactly, including wrapped labels and fractional borders, without rounding
// up to another whole track. Keep fixed tiles and intentional gaps on-grid.
const desktopRows = computed(() => {
    const { stacked } = projection.value;
    if (!stacked.size) return;
    const rows = Array<string>(gridBottom(tiles.value)).fill((gridStep - gridGap) + 'px');
    for (const tile of tiles.value) {
        if (!tile.fixed && stacked.has(tile.id)) rows[tile.y] = 'max-content';
    }
    return rows.join(' ');
});
const boxes = computed(() => phoneBoxes(tiles.value, step.value));
watch([tiles, () => props.compact, () => props.editing], ([items, compact, editing]) => {
    if (editing) emit('projection', items, compact);
}, { immediate: true });

// A tile can resize the pane and its siblings. Batch all height writes
// outside ResizeObserver delivery, including measurements from nested tiles.
const pending = new Map<string, number>();
let measurementFrame = 0;
const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(entries => {
    for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.measure!;
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        // Keep the wide measurement for when the pane expands again.
        if (height <= 0 || projection.value.stacked.has(id)) continue;
        pending.set(id, height);
    }
    if (!measurementFrame && pending.size) measurementFrame = requestAnimationFrame(() => {
        measurementFrame = 0;
        for (const [id, height] of pending) pixels.value.set(id, height);
        pending.clear();
    });
});
const vMeasure: Directive<HTMLElement> = {
    mounted(el) { observer?.observe(el); },
    unmounted(el) { observer?.unobserve(el); pending.delete(el.dataset.measure!); pixels.value.delete(el.dataset.measure!); },
};
onBeforeUnmount(() => {
    observer?.disconnect();
    cancelAnimationFrame(measurementFrame);
});

type Mode = 'move' | 'left' | 'right' | 'top' | 'bottom' | 'row';
const directions = ['left', 'right', 'top', 'bottom'] as const;
function resizeEdges(tile: HomeTile) {
    if (!props.compact) return directions;
    return directions.filter(edge => {
        if (edge === 'top') return false;
        if (tile.w > phoneTileWidth) return true;
        if (edge === 'left') return tile.x > 0;
        if (edge === 'right') return tile.x + tile.w < columns;
        return true;
    });
}
const minWidth = computed(() => props.compact ? phoneTileWidth : homeGridMinWidth);
const bands = computed(() => gridBands(tiles.value));
const gesture = shallowRef<{
    mode: Mode; pointer: number; from: HomeTile; base: HomeTile[];
    x: number; y: number; top: number; row: number; boxes: HomeTile[];
    pane: HTMLElement | null; scrollTop: number; scrollLimit: number;
}>();
const preview = shallowRef<HomeTile[]>();
const hint = ref('');
const lift = shallowRef<{ left: number; top: number }>();
const current = computed(() => preview.value ?? tiles.value);
const rendered = computed(() => props.compact
    ? phoneBoxes(current.value, step.value) : current.value);
function phoneStyle(box: HomeTile) {
    return {
        top: box.y + 'px', height: box.h + 'px',
        left: 'calc((100% + var(--gap)) * ' + box.x / columns + ')',
        width: 'calc((100% + var(--gap)) * ' + box.w / columns + ' - var(--gap))',
    };
}
function desktopStyle(tile: HomeTile) {
    return { gridColumn: (tile.x + 1) + ' / span ' + tile.w, gridRow: (tile.y + 1) + ' / span ' + tile.h };
}
const dropTarget = computed(() => lift.value && rendered.value.find(t => t.id === gesture.value?.from.id));
const entries = computed(() => {
    const positions = new Map(rendered.value.map(t => [t.id, t]));
    const logical = new Map(current.value.map(t => [t.id, t]));
    // Don't move the captured DOM node during a swap (Safari drops capture).
    return (gesture.value?.base ?? tiles.value).map(tile => {
        const box = positions.get(tile.id)!;
        const cursor = gesture.value?.from.id === tile.id ? lift.value : undefined;
        const style = props.compact
            ? { ...phoneStyle(box), ...(cursor && { top: cursor.top + 'px', left: cursor.left + 'px' }) }
            : { ...desktopStyle(box), ...(cursor && { translate: cursor.left + 'px ' + cursor.top + 'px' }) };
        const phone = initialPhone.value?.get(tile.id);
        if (phone) {
            const { gridRow, gridColumn } = desktopStyle(phone);
            Object.assign(style, { '--phone-row': gridRow, '--phone-column': gridColumn });
        }
        return { tile: logical.get(tile.id)!, block: blocks.value.get(tile.id)!, style, phoneSpan: phone?.w };
    });
});
const bottom = computed(() => Math.max(gridBottom(current.value), gridBottom(tiles.value)));
const bottomPx = computed(() => props.compact
    ? Math.max(gridBottom(rendered.value), gridBottom(boxes.value)) + gridGap
    : bottom.value * gridStep);
let scrollFrame = 0;
let hold: ReturnType<typeof setTimeout> | undefined;
let suppressClick = false;
function swallowDrop(event: MouseEvent) {
    // iOS can retarget a compatibility click to the tile now under the
    // finger (even with detail 0). A new pointerdown always starts fresh.
    if (!suppressClick) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
}
function cancel() {
    clearTimeout(hold); hold = undefined;
    cancelAnimationFrame(scrollFrame);
    if (preview.value) emit('moving', false);
    lift.value = undefined;
    preview.value = undefined;
    gesture.value = undefined;
    hint.value = '';
}
onBeforeUnmount(cancel);
useEventListener('blur', cancel);
// Pointer capture doesn't move keyboard focus to the handle.
useEventListener('keydown', event => {
    if (gesture.value && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
    }
}, { capture: true });
watch([() => props.compact, () => props.layout, () => props.editing], cancel);

function start(event: PointerEvent, tile: HomeTile, mode: Mode, row = -1) {
    if (!props.editing || event.button !== 0 || !event.isPrimary || !root.value) return;
    cancel();
    suppressClick = false;
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    const pane = root.value.closest<HTMLElement>('.home-studio, .home-mobile-scroll, .chat-input-wrapper');
    gesture.value = { mode, from: tile, base: tiles.value, x: event.clientX, y: event.clientY,
        pointer: event.pointerId, top: root.value.getBoundingClientRect().top,
        pane, scrollTop: pane?.scrollTop ?? 0, row, boxes: boxes.value,
        // Don't keep growing the scroll range by dragging into the new space.
        scrollLimit: pane ? pane.scrollHeight - pane.clientHeight : 0 };
    if (event.pointerType !== 'touch' || mode !== 'move' || handle.hasAttribute('data-block-id')) return;
    hold = setTimeout(() => {
        if (gesture.value) pickup();
    }, 360);
}
// Selected shortcuts expose inline text fields instead of the hit overlay.
function dragSelectedShortcut(event: PointerEvent, tile: HomeTile) {
    if (!props.editing || props.compact || props.selected !== tile.id || blocks.value.get(tile.id)?.kind !== 'action') return;
    if (event.target instanceof Element && event.target.closest('[contenteditable], input, textarea, button')) return;
    start(event, tile, 'move');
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
    if (props.compact) dx *= phoneTileWidth;
    if (mode === 'move') {
        next.x += dx;
        next.y += dy;
    } else if (mode === 'right') next.w = Math.max(minWidth.value, Math.min(columns - tile.x, tile.w + dx));
    else if (mode === 'left') {
        next.x = Math.max(0, Math.min(tile.x + tile.w - minWidth.value, tile.x + dx));
        next.w = tile.w + tile.x - next.x;
    } else if (mode === 'top' || mode === 'bottom') {
        if (!dy) return base;
        next.fixed = true;
        if (mode === 'bottom') next.h += dy;
        else {
            next.y = Math.max(0, tile.y + tile.h - homeGridMaxHeight, Math.min(tile.y + tile.h - 1, tile.y + dy));
            next.h = tile.h + tile.y - next.y;
        }
    }
    const target = bounds(next);
    if (props.compact && mode !== 'move') {
        hint.value = target.w / phoneTileWidth + ' × ' + target.h;
        return resizePhoneTile(base, target);
    }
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
        if (distance < (hold ? 10 : 5)) return;
        if (event.pointerType === 'touch' && g.mode === 'move' && hold) return cancel();
        pickup();
    }
    const box = root.value.getBoundingClientRect();
    const zoom = box.width / root.value.offsetWidth || 1;
    const dx = Math.round((event.clientX - g.x) / ((box.width + gridGap * zoom) / (props.compact ? 3 : columns)));
    const pane = g.pane;
    const offset = props.compact ? g.top - box.top : ((pane?.scrollTop ?? 0) - g.scrollTop) * zoom;
    const travel = (event.clientY - g.y + offset) / (step.value * zoom);
    const dy = !props.compact && g.mode === 'move'
        ? desktopDropY(g.base, g.from, travel) - g.from.y : Math.round(travel);
    if (props.compact && g.mode === 'move') {
        const origin = g.boxes.find(t => t.id === g.from.id)!;
        const x = g.from.x + g.from.w / 2 + (event.clientX - g.x) * columns / (box.width + gridGap * zoom);
        const y = origin.y + origin.h / 2 + (event.clientY - g.y + g.top - box.top) / zoom;
        const trackWidth = (box.width / zoom + gridGap) / columns;
        lift.value = {
            left: Math.max(0, Math.min(columns - origin.w, x - origin.w / 2)) * trackWidth,
            top: Math.max(0, Math.min(gridBottom(g.base) * step.value, y - origin.h / 2)),
        };
        const result = phoneDrop(g.base, step.value, g.from, x, y);
        preview.value = result.tiles;
        hint.value = result.swapped ? 'Swap' : 'Move';
    } else if (g.mode === 'row') {
        const y = (event.clientY - box.top) / (gridStep * zoom);
        const groups = gridBands(g.base);
        const gap = groups.filter(b => y > (b.y + b.end) / 2).length;
        const to = gap > g.row ? gap - 1 : gap;
        preview.value = moveBand(g.base, g.row, to);
        hint.value = 'Row ' + (to + 1);
    } else {
        preview.value = propose(g.base, g.from, g.mode, dx, dy);
        if (g.mode === 'move') {
            // The dashed destination snaps. The lifted card tracks the pointer
            // continuously, even when crossing several occupied rows at once.
            const landing = preview.value.find(t => t.id === g.from.id)!;
            const trackWidth = (box.width / zoom + gridGap) / columns;
            const x = g.from.x * trackWidth + (event.clientX - g.x) / zoom;
            lift.value = {
                left: Math.max(0, Math.min((columns - g.from.w) * trackWidth, x)) - landing.x * trackWidth,
                top: (Math.max(0, g.from.y + travel) - landing.y) * gridStep,
            };
        }
    }
    cancelAnimationFrame(scrollFrame);
    if (!pane || event.type !== 'pointermove') return;
    const area = pane.getBoundingClientRect();
    const header = pane.querySelector('.home-edit-controls')?.getBoundingClientRect();
    const top = Math.max(area.top, header?.bottom ?? area.top);
    const edge = Math.min(44, (area.bottom - top) / 3);
    const edgeDistance = event.clientY < top + edge ? event.clientY - top - edge
        : Math.max(0, event.clientY - area.bottom + edge);
    if (!edgeDistance || edge <= 0) return;
    const before = pane.scrollTop;
    const speed = Math.sign(edgeDistance) * Math.min(12, Math.max(2, Math.abs(edgeDistance) / 3));
    pane.scrollTop = Math.max(0, Math.min(g.scrollLimit, before + speed));
    if (before !== pane.scrollTop) scrollFrame = requestAnimationFrame(() => track(event));
}
function finish(event: PointerEvent) {
    const g = gesture.value;
    if (!g || g.pointer !== event.pointerId) return;
    track(event);
    const next = preview.value;
    cancel();
    if (!next) return;
    if (JSON.stringify(next) !== JSON.stringify(g.base)) {
        emit('arrange', next, props.compact, g.mode === 'row' ? '' : g.from.id);
    } else if (props.compact && g.mode === 'move') {
        // Holding without moving reveals resize handles without opening a sheet.
        emit('pick', g.from.id);
    }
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
    if (props.compact) {
        const x = Math.min(2, Math.max(0, Math.floor((event.clientX - box.left) / (zoom * step.value)))) * phoneTileWidth;
        const y = Math.min(bottom.value, Math.max(0, Math.floor((event.clientY - box.top) / (zoom * step.value))));
        if (!tiles.value.some(t => x >= t.x && x < t.x + t.w && y >= t.y && y < t.y + t.h)) emit('add', x, y);
        return;
    }
    emit('add', Math.max(0, Math.min(columns - minWidth.value, Math.floor((event.clientX - box.left) / ((box.width + gridGap * zoom) / columns)))),
        Math.max(0, Math.floor((event.clientY - box.top) / (gridStep * zoom))));
}
</script>

<template>
    <div ref="root" class="home-grid" :class="{ arranging: editing, moving: preview, phone: compact, 'initial-grid': initialLayout }"
        :style="{ '--step': gridStep + 'px', '--gap': gridGap + 'px', '--tracks': columns,
            gridTemplateRows: desktopRows,
            minHeight: Math.max(0, bottomPx + (editing ? gridStep : 0) - gridGap) + 'px' }"
        @pointerdown.capture="suppressClick = false" @keydown.capture="suppressClick = false"
        @click.capture="swallowDrop" @click.self="vacant" @pointermove="track" @pointerup="finish"
        @lostpointercapture="event => { if (gesture?.pointer === event.pointerId) cancel(); }" @pointercancel="cancel"
        @touchmove="event => { if (preview && event.cancelable) event.preventDefault(); }">
        <div v-if="dropTarget" class="tile-destination" :style="compact ? phoneStyle(dropTarget) : desktopStyle(dropTarget)" aria-hidden="true" />
        <div v-for="{ tile, block, style, phoneSpan } in entries" :data-phone-span="phoneSpan" :key="tile.id"
            class="workspace-chat-home-block home-grid-tile" :data-block="tile.id"
            :data-surface="tile.style?.surface" :data-spacing="tile.style?.spacing"
            :data-stacked="projection.stacked.has(tile.id) || undefined"
            :data-align="tile.style?.align" :data-kind="block.kind" :data-span="tile.w" :data-tall="tile.h > 1 || undefined"
            :class="{ selected: editing && selected === tile.id, explicit: tile.fixed, lifted: preview && gesture?.from.id === tile.id }"
            :style="style">
            <div class="tile-scroll" :class="{ 'with-control': editing && hasControl?.(block) }" @pointerdown="dragSelectedShortcut($event, tile)">
                <div v-measure class="tile-content" :data-measure="tile.id">
                    <slot :block="block" :width="tile.w" />
                </div>
            </div>
            <template v-if="editing">
                <div v-if="!typing?.(block)" class="tile-hit" aria-hidden="true" @contextmenu.prevent
                    @pointerdown="start($event, tile, 'move')" @click="emit('select', block, false)" />
                <button type="button" class="tile-grip" :data-block-id="tile.id" :aria-label="label?.(block) || 'Move widget'"
                    title="Drag to move or use the arrow keys" @pointerdown="start($event, tile, 'move')"
                    @keydown="keys($event, tile, 'move')" @click="emit('select', block, true)">
                    <UIcon name="i-lucide-grip" />
                </button>
                <template v-if="selected === tile.id">
                    <button v-for="edge in resizeEdges(tile)" :key="edge" type="button" class="tile-edge"
                        :data-edge="edge" :aria-label="'Resize ' + edge + ' edge of ' + (label?.(block) || 'widget')"
                        @pointerdown.prevent="start($event, tile, edge)" @keydown="keys($event, tile, edge)" />
                </template>
                <span v-if="preview && gesture?.from.id === tile.id" class="tile-hint">{{ hint }}</span>
            </template>
        </div>
        <template v-if="editing">
            <div v-for="(band, i) in compact ? [] : bands" :key="i" class="band-grip" :data-row="i"
                :style="{ top: ((band.y + band.end) * gridStep - gridGap) / 2 + 'px' }">
                <button v-if="bands.length > 1" type="button" data-move="grip" :aria-label="'Reorder row ' + (i + 1)"
                    title="Move row" @pointerdown="start($event, tiles.find(t => t.id === band.ids[0])!, 'row', i)"
                    @keydown.up.prevent="moveRow(i, -1)" @keydown.down.prevent="moveRow(i, 1)">
                    <UIcon name="i-lucide-grip-vertical" />
                </button>
            </div>
            <button type="button" class="grid-add" aria-label="Add widget" :style="compact ? { top: bottomPx + 'px' } : { gridRow: bottom + 1 }"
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
.initial-grid :deep(.square-label) { display: none; }
@media (width < 768px) {
    .home-grid.initial-grid {
        min-height: 0 !important;
        grid-template-rows: none !important;
        grid-auto-rows: calc((100cqw + var(--gap)) / 3 - var(--gap));
    }
    .home-grid-tile[data-phone-span] {
        grid-column: var(--phone-column) !important;
        grid-row: var(--phone-row) !important;
    }
    .home-grid-tile[data-phone-span][data-kind="action"] :is(.tile-scroll, .tile-content),
    .home-grid-tile[data-phone-span][data-kind="action"] :deep(.workspace-chat-home-block-body) { height: 100%; }
    @layer utilities {
        .home-grid-tile[data-phone-span] :deep(.workspace-chat-home-action) {
            height: 100% !important; min-height: 0 !important;
        }
        .home-grid-tile[data-phone-span="4"] :deep(.workspace-chat-home-action) {
            padding: 4px !important; gap: 8px !important;
        }
    }
    .home-grid-tile[data-phone-span="4"] :deep(.wide-label) { display: none; }
    .home-grid-tile[data-phone-span="4"] :deep(.square-label) { display: inline; }
    .home-grid-tile[data-phone-span="4"] :deep(.chat-empty-action-label) {
        font-size: 13px; line-height: 1.2; letter-spacing: -.01em;
    }
}
.home-grid.phone { display: block; }
.home-grid.phone > :is(.home-grid-tile, .grid-add) { position: absolute; }
.home-grid.phone > .grid-add { inset-inline: 0; height: calc(var(--step) - var(--gap)); }
.home-grid.phone.arranging { cursor: copy; }
.home-grid.phone.moving .grid-add { visibility: hidden; }
.home-grid.arranging:not(.phone) {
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
/* Let the picker receive a tap. Everywhere else still hits the drag overlay,
   with move and resize handles above both, including on a phone. */
.tile-scroll.with-control { position: relative; z-index: 1; pointer-events: none; }
.with-control :deep([data-home-control]) { pointer-events: auto; }
.with-control ~ :is(.tile-grip, .tile-edge, .tile-hint) { z-index: 2; }
.tile-content { display: flow-root; min-width: 0; }
/* Auto-sized shortcuts already grow to fit. A nested scroll clip can
   round off their last border pixel at fractional interface scales. */
.home-grid:not(.phone) .home-grid-tile[data-kind="action"]:not(.explicit) .tile-scroll {
    overflow: visible;
}
/* Keep scrolling for manually shortened shortcuts, with space around the
   button for the focus ring. Leave the measured content box unchanged. */
.home-grid:not(.phone) .home-grid-tile[data-kind="action"].explicit .tile-scroll {
    margin: -4px;
    padding: 4px;
    height: calc(100% + 8px);
    max-height: calc(100% + 8px);
}
.home-grid:not(.phone) .home-grid-tile :deep(.workspace-chat-home-action) {
    align-items: center;
}
@container home-tile (width >= 420px) {
    .home-grid:not(.phone) .home-grid-tile :deep(.chat-empty-action-chevron) {
        display: block;
        margin-inline-start: auto;
        flex: none;
        width: 18px;
        height: 18px;
        color: var(--md-on-surface-variant);
    }
}
.phone .home-grid-tile[data-kind="action"] .tile-scroll,
.phone .home-grid-tile[data-kind="action"] .tile-content,
.phone .home-grid-tile[data-kind="action"] :deep(.workspace-chat-home-block-body),
.home-grid-tile:is(.explicit, [data-kind="artwork"]) .tile-scroll,
.home-grid-tile:is(.explicit, [data-kind="artwork"]) .tile-content,
.home-grid-tile:is(.explicit, [data-kind="artwork"]) :deep(.workspace-chat-home-block-body) { height: 100%; }
.home-grid-tile :deep(.chat-empty-artwork) { height: 100%; margin: 0; }
.home-grid.phone .home-grid-tile[data-kind="artwork"] :deep(.chat-empty-artwork) {
    height: 100%; justify-content: center; align-items: center;
}
.home-grid.phone .home-grid-tile[data-kind="artwork"] :deep(.chat-empty-hero) { max-height: 100%; }
.home-grid-tile :deep(.workspace-chat-home-action) { width: 100%; max-width: 100%; margin: 0; }
.home-grid-tile.explicit :deep(.workspace-chat-home-action) { min-height: 100%; }
.home-grid-tile :deep(.chat-empty-description) { margin: 0; }
.home-grid-tile[data-surface="solid"] { background: var(--md-surface); }
.home-grid-tile[data-surface="tinted"] { background: color-mix(in srgb, var(--md-primary) 12%, var(--md-surface)); }
.home-grid-tile[data-surface="frosted"] { background: color-mix(in srgb, var(--md-surface) 68%, transparent); backdrop-filter: blur(12px); }
.home-grid-tile:is([data-surface="solid"],[data-surface="frosted"],[data-surface="tinted"]) .tile-content { padding: 10px; }
.home-grid-tile[data-spacing="compact"] .tile-content { padding: 4px; }
.home-grid-tile[data-spacing="roomy"] .tile-content { padding: 16px; }
.phone .home-grid-tile:is([data-kind="heading"], [data-kind="text"]) .tile-scroll {
    height: 100%; align-content: safe center;
}
.home-grid-tile[data-align="center"] { align-content: center; }
.home-grid-tile[data-align="end"] { align-content: end; }
@container home-tile (width < 216px) {
    .home-grid-tile :deep(.workspace-chat-home-action) { flex-direction: column; padding: 10px; gap: 7px !important; justify-content: center; text-align: center; align-items: center; }
    .home-grid-tile :deep(.chat-empty-action-description), .home-grid-tile :deep(.chat-empty-action-chevron) { display: none !important; }
    .home-grid-tile :deep(.chat-empty-action-icon) { width: 40px !important; height: 40px !important; flex: none !important; }
    .home-grid-tile :deep(.chat-empty-action-copy) { flex: none !important; max-width: 100%; }
    .home-grid-tile :deep(.chat-empty-action-label) { overflow-wrap: anywhere; white-space: normal; }
}
/* Keep two lines of a compact label within the standard two grid units. */
@container home-tile (width < 216px) {
    .home-grid:not(.phone) .home-grid-tile :deep(.chat-empty-action-label) { line-height: 1.25; }
    @layer utilities {
        .home-grid:not(.phone) .home-grid-tile :deep(.workspace-chat-home-action) {
            padding: 7px 8px !important;
        }
    }
}
@container home-tile (216px <= width < 320px) {
    @layer utilities {
        .home-grid:not(.phone) .home-grid-tile :deep(.workspace-chat-home-action) {
            padding: 9px 12px !important; gap: 10px;
        }
    }
}
/* A collapsed desktop band stays a single column of shallow, readable rows. */
.home-grid:not(.phone) .home-grid-tile[data-stacked] :deep(.chat-empty-action-description) { display: none !important; }
.home-grid:not(.phone) .home-grid-tile[data-stacked] :deep(.chat-empty-action-icon) {
    flex: none !important; width: 30px !important; height: 30px !important;
}
@layer utilities {
    .home-grid:not(.phone) .home-grid-tile[data-stacked] :deep(.workspace-chat-home-action) {
        flex-direction: row; justify-content: flex-start; text-align: start;
        min-height: 44px !important; padding: 6px 12px !important;
    }
}
/* Themes normally force action buttons to fit their copy. A phone
   shortcut's entire grid cell is its touch target. */
@layer utilities {
    .home-grid.phone .home-grid-tile[data-kind="action"] :deep(.workspace-chat-home-action) {
        height: 100% !important;
        min-height: 0 !important;
    }
    .home-grid.phone .home-grid-tile[data-span="4"] :deep(.workspace-chat-home-action) {
        padding: 4px !important;
    }
}
.phone .home-grid-tile :deep(.workspace-chat-home-action) {
    align-items: center;
    border-radius: var(--tile-radius);
}
.phone .home-grid-tile[data-span="4"] :deep(.workspace-chat-home-action) {
    gap: 8px !important; justify-content: center;
}
.phone .home-grid-tile[data-span="4"] :deep(.chat-empty-action-label) {
    font-size: 13px; line-height: 1.2; letter-spacing: -.01em;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.phone .home-grid-tile[data-span="8"] :deep(.workspace-chat-home-action) { justify-content: center; }
.phone .home-grid-tile[data-span="8"] :deep(.chat-empty-action-copy) { flex: 0 1 auto !important; }
.phone .home-grid-tile[data-span="8"] :deep(.chat-empty-action-icon) { width: 40px; height: 40px !important; flex: none !important; }
.phone .home-grid-tile[data-span="8"] :deep(.chat-empty-action-description),
.phone .home-grid-tile[data-span="8"] :deep(.chat-empty-action-chevron) { display: none !important; }
.phone .home-grid-tile[data-tall]:not([data-span="4"]) :deep(.workspace-chat-home-action) {
    flex-direction: column; justify-content: center; gap: 12px !important; text-align: center;
}
.phone .home-grid-tile[data-tall]:not([data-span="4"]) :deep(.chat-empty-action-icon) {
    width: 56px !important; height: 56px !important; flex: none !important;
}
.phone .home-grid-tile[data-tall]:not([data-span="4"]) :deep(.chat-empty-action-icon .iconify) { width: 30px; height: 30px; }
.phone .home-grid-tile[data-tall]:not([data-span="4"]) :deep(.chat-empty-action-copy) { flex: none !important; max-width: 100%; }
.phone .home-grid-tile[data-tall]:not([data-span="4"]) :deep(.chat-empty-action-label) { font-size: 16px; }
.phone .home-grid-tile[data-tall]:not([data-span="4"]) :deep(.chat-empty-action-description) {
    display: -webkit-box !important; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    overflow: hidden; line-height: 1.35; text-wrap: balance;
}
.phone .home-grid-tile[data-tall] :deep(.chat-empty-action-chevron) { display: none !important; }
@container home-tile (width < 100px) {
    .phone .home-grid-tile :deep(.chat-empty-action-icon) { width: 32px !important; height: 32px !important; }
    .phone .home-grid-tile[data-span="4"] :deep(.workspace-chat-home-action) { gap: 4px !important; }
}
.arranging:not(.phone) .home-grid-tile, .arranging.phone .home-grid-tile:where(:not([data-kind="action"])) { outline: 1px dashed color-mix(in srgb, var(--md-outline) 45%, transparent); outline-offset: 2px; }
.arranging .home-grid-tile:is(:focus-visible,.selected,.lifted), .arranging:not(.phone) .home-grid-tile:is(:hover,:focus-within) { outline: 2px solid var(--md-primary); z-index: 2; }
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
.phone .tile-grip { width: 34px; height: 34px; top: -9px; left: -5px; }
.phone .home-grid-tile:not(.selected,.lifted) .tile-grip { pointer-events: none; }
.home-grid-tile:is(.selected,.lifted,:focus-within) .tile-grip, .home-grid:not(.phone) .home-grid-tile:hover .tile-grip { opacity: 1; }
.band-grip { position: absolute; translate: 0 -50%; left: -33px; width: 28px; height: 44px; }
.band-grip button { width: 100%; height: 100%; opacity: .55; }
.band-grip button:is(:hover,:focus-visible) { background: var(--md-surface-container-high); opacity: 1; }
.tile-edge { width: 30px; height: 30px; }
.tile-edge::after { content: ''; width: 8px; height: 22px; border: 2px solid var(--md-surface); border-radius: 6px; background: var(--md-primary); }
.tile-edge:is([data-edge="left"], [data-edge="right"]) { top: calc(50% - 15px); cursor: ew-resize; }
.tile-edge:is([data-edge="top"], [data-edge="bottom"]) { left: calc(50% - 15px); cursor: ns-resize; }
.tile-edge:is([data-edge="top"], [data-edge="bottom"])::after { rotate: 90deg; }
.tile-edge[data-edge="left"] { left: -18px; }
.tile-edge[data-edge="right"] { right: -18px; }
/* Keep the entire hit area inside the phone's 12px gutter, including
   when Safari scrolls a focused handle into view. */
.phone .tile-edge[data-edge="left"] { left: -12px; }
.phone .tile-edge[data-edge="right"] { right: -12px; }
.phone .tile-edge[data-edge="left"]::after { translate: -6px 0; }
.phone .tile-edge[data-edge="right"]::after { translate: 6px 0; }
.tile-edge[data-edge="top"] { top: -18px; }
.tile-edge[data-edge="bottom"] { bottom: -18px; }
.home-grid button:focus-visible { outline: 2px solid var(--md-primary); outline-offset: 2px; }
.moving .home-grid-tile:not(.lifted) { outline-color: transparent; opacity: .72; }
.tile-destination {
    position: absolute;
    border-radius: var(--tile-radius);
    background: color-mix(in srgb, var(--md-primary) 10%, transparent);
    border: 2px dashed var(--md-primary);
    pointer-events: none;
}
.home-grid:not(.phone) .tile-destination { position: relative; }
.moving .lifted { z-index: 3; }
.phone.moving .tile-edge { visibility: hidden; }
@media (prefers-reduced-motion: no-preference) {
    .phone.moving .home-grid-tile:not(.lifted) { transition: top .15s ease-out, left .15s ease-out; }
}
.lifted { background: var(--md-surface); box-shadow: var(--app-elevation-medium); cursor: grabbing; }
.tile-hint { position: absolute; top: 6px; left: 50%; translate: -50% 0; padding: 3px 10px; background: var(--md-primary); color: var(--md-on-primary); border-radius: 16px; font-size: 12px; white-space: nowrap; pointer-events: none; }
.grid-add { grid-column: 1 / -1; display: flex; align-items: center; justify-content: center; gap: 6px; color: var(--md-primary); font-size: 14px; font-weight: 600; border: 1px dashed var(--md-outline-variant); border-radius: var(--tile-radius); }
.grid-add:hover { background: var(--md-surface-hover); }
@container chat-pane (width < 560px) { .band-grip { display: none; } }
</style>
