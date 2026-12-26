<script setup lang="ts" generic="T">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, useTemplateRef } from 'vue';

defineOptions({ inheritAttrs: false });

/**
 * A list people reorder by dragging a handle, with the arrow keys while it has focus, or with an optional menu.
 * A dragged row hides its `data-sort-body` element, so an expanded row moves as a compact one.
 */
const items = defineModel<T[]>({ required: true });
const props = defineProps<{ keyOf: (item: T) => string; labelOf: (item: T) => string; itemClass?: string; disabled?: boolean; moveButtons?: boolean }>();
const emit = defineEmits<{ moved: [id: string] }>();
const root = useTemplateRef<HTMLElement>('root');
const list = useTemplateRef<HTMLElement>('list');
const helpId = useId();
const announcement = ref('');

/** The pointer that holds a handle. `grab` is its distance from the top of the row. */
let press: { key: string; pointerId: number; startY: number; y: number; grab: number } | null = null;
let frame = 0;
/**
 * `to` is where the item lands when it is dropped. The order does not change before that.
 * `offset` moves the dragged row, `shift` moves the rows that make the opening, and `line` is the height of the marker.
 */
const drag = shallowRef<{ key: string; to: number; offset: number; shift: number; line: number; edge: 'start' | 'end'; minHeight: number } | null>(null);
const dragFrom = computed(() => drag.value ? indexOf(drag.value.key) : -1);

function indexOf(key: string) {
    return items.value.findIndex((item) => props.keyOf(item) === key);
}

async function move(from: number, to: number, focusHandle = true) {
    if (props.disabled || from < 0 || to < 0 || to >= items.value.length || from === to) return;
    const next = [...items.value];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item!);
    items.value = next;
    announcement.value = `${props.labelOf(item!)}, position ${to + 1} of ${next.length}`;
    await nextTick();
    // Moving an element drops its focus. The menu returns focus to its own button when it closes.
    if (focusHandle) list.value?.children[to]?.querySelector<HTMLElement>('[data-sort-handle]')?.focus();
    emit('moved', props.keyOf(item!));
}

function menuItems(index: number) {
    return [
        { label: 'Move up', icon: 'i-lucide-arrow-up', disabled: index === 0, onSelect: () => void move(index, index - 1, false) },
        { label: 'Move down', icon: 'i-lucide-arrow-down', disabled: index === items.value.length - 1, onSelect: () => void move(index, index + 1, false) },
    ];
}

function onKey(event: KeyboardEvent, index: number) {
    const to = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: items.value.length - 1 }[event.key];
    if (to === undefined || props.disabled || press) return;
    event.preventDefault();
    void move(index, to);
}

function rowStyle(index: number) {
    if (!drag.value) return undefined;
    const { to, offset, shift } = drag.value;
    const from = dragFrom.value;
    const y = index === from ? offset : index > from && index <= to ? -shift : index < from && index >= to ? shift : 0;
    return y ? { transform: `translateY(${y}px)` } : undefined;
}

/** Puts the row under the pointer and finds where it would land. Runs again when the page scrolls. */
let restingRows: Array<{ top: number; height: number; bottom: number }> | undefined;
let observer: ResizeObserver | undefined;
let dirty = false;
function invalidate() {
    restingRows = undefined;
    dirty = true;
}
function onScroll() { dirty = true; }
function place() {
    if (!press || !drag.value || !root.value || !list.value) return;
    const from = dragFrom.value;
    if (from < 0) return stop();
    // Offsets ignore transforms, so these are the resting positions.
    dirty = false;
    if (restingRows?.length !== list.value.children.length) restingRows = undefined;
    const rows = restingRows ??= ([...list.value.children] as HTMLElement[]).map(({ offsetTop: top, offsetHeight: height }) => ({ top, height, bottom: top + height }));
    const row = rows[from];
    if (!row) return stop();
    const gap = rows[from + 1] ? rows[from + 1]!.top - row.bottom : from ? row.top - rows[from - 1]!.bottom : 0;
    const top = press.y - press.grab - root.value.getBoundingClientRect().top;
    const center = top + row.height / 2;
    // A tall neighbor gives way at its far end, which keeps the opening next to the dragged row.
    const to = rows.filter((other, index) => {
        const reach = Math.min(other.height, row.height) / 2;
        return index !== from && center > (index > from ? other.bottom - reach : other.top + reach);
    }).length;
    const slot = to > from ? rows[to]!.bottom - row.height : rows[to]!.top;
    // Mark the edge of the opening that the dragged row leaves free. The margin stops flicker when it is centered.
    const past = top - slot;
    const edge = to === drag.value.to && Math.abs(past) <= 4 ? drag.value.edge : past < 0 ? 'end' : 'start';
    const line = edge === 'start' ? slot - gap / 2 : slot + row.height + gap / 2;
    drag.value = { ...drag.value, to, offset: top - row.top, shift: row.height + gap, line, edge };
}

function scrollParent() {
    let element = root.value?.parentElement;
    while (element && !(/auto|scroll/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight)) element = element.parentElement;
    return element ?? document.documentElement;
}
/** Scrolls while the pointer is near an edge and the list continues past it. */
function autoScroll(scroller: HTMLElement) {
    if (!press || !drag.value || !list.value) return;
    const isPage = scroller === document.documentElement;
    const box = scroller.getBoundingClientRect();
    // The admin layout pads its scroller by the height of the fixed mobile header.
    const start = (isPage ? 0 : box.top) + parseFloat(getComputedStyle(scroller).paddingTop);
    const end = isPage ? window.innerHeight : Math.min(box.bottom, window.innerHeight);
    const bounds = list.value.getBoundingClientRect();
    const zone = 64;
    const up = bounds.top - 16 < start ? Math.max(0, start + zone - press.y) : 0;
    const down = bounds.bottom + 16 > end ? Math.max(0, press.y - end + zone) : 0;
    const speed = Math.min(down, zone) - Math.min(up, zone);
    if (dirty) place();
    if (!press) return;
    if (speed) scroller.scrollBy({ top: speed / 5, behavior: 'instant' });
    frame = requestAnimationFrame(() => autoScroll(scroller));
}

// Pointer events cover mouse, pen and touch.
function onPointerMove(event: PointerEvent) {
    if (!press || event.pointerId !== press.pointerId || !root.value) return;
    press.y = event.clientY;
    dirty = true;
    if (drag.value) return;
    // A press that does not move is not a drag.
    if (Math.abs(press.y - press.startY) < 4) return;
    const from = indexOf(press.key);
    if (from < 0) return stop();
    // The height stays, so a row that becomes compact does not move the page.
    drag.value = { key: press.key, to: from, offset: press.y - press.startY, shift: 0, line: 0, edge: 'end', minHeight: root.value.offsetHeight };
    const scroller = scrollParent();
    if (list.value && typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(invalidate);
        for (const row of list.value.children) observer.observe(row);
    }
    frame = requestAnimationFrame(() => autoScroll(scroller));
}
function onPointerUp(event: PointerEvent) {
    if (!press || event.pointerId !== press.pointerId) return;
    press.y = event.clientY;
    place();
    void finish(true);
}
function onPointerCancel(event: PointerEvent) {
    if (event.pointerId === press?.pointerId) void finish(false);
}
function onEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    void finish(false);
}
async function finish(drop: boolean) {
    const from = dragFrom.value;
    const to = drag.value?.to ?? from;
    const row = list.value?.children[from];
    const before = row?.getBoundingClientRect().top ?? 0;
    stop();
    if (!row) return;
    if (drop) await move(from, to);
    await nextTick();
    // The row settles from where it was let go.
    if (!row.isConnected || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const y = before - row.getBoundingClientRect().top;
    row.animate([{ transform: `translateY(${y}px)`, zIndex: 1 }, { transform: 'none', zIndex: 1 }], { duration: 160, easing: 'ease-out' });
}
function stop() {
    press = null;
    observer?.disconnect();
    observer = undefined;
    restingRows = undefined;
    drag.value = null;
    cancelAnimationFrame(frame);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerCancel);
    window.removeEventListener('keydown', onEscape, true);
    window.removeEventListener('scroll', onScroll, true);
}
function start(event: PointerEvent, item: T) {
    const handle = event.currentTarget as HTMLElement;
    if (event.button !== 0 || props.disabled || press) return;
    press = { key: props.keyOf(item), pointerId: event.pointerId, startY: event.clientY, y: event.clientY, grab: event.clientY - handle.closest('li')!.getBoundingClientRect().top };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onEscape, true);
    window.addEventListener('scroll', onScroll, true);
    // Keeps the grabbing cursor, and the drag, when the pointer leaves the handle.
    handle.setPointerCapture(event.pointerId);
}
onBeforeUnmount(() => { if (press) stop(); });
</script>

<template>
    <div ref="root" class="sortable" :class="{ 'sortable-active': drag }" :style="drag ? { minHeight: `${drag.minHeight}px` } : undefined">
        <p :id="helpId" class="sr-only">Drag, or press the up and down arrow keys, to change the order.</p>
        <ul ref="list" class="sortable-list" :class="$attrs.class">
            <li
                v-for="(item, index) in items"
                :key="keyOf(item)"
                class="sortable-row flex min-w-0"
                :class="[itemClass, { 'sortable-dragging': index === dragFrom }]"
                :style="rowStyle(index)"
                :data-sort-lifted="index === dragFrom ? '' : undefined"
            >
                <button
                    type="button"
                    class="sortable-handle"
                    data-sort-handle
                    :disabled="disabled"
                    :aria-label="`Move ${labelOf(item)}`"
                    :aria-describedby="helpId"
                    @keydown="onKey($event, index)"
                    @pointerdown="start($event, item)"
                >
                    <UIcon name="i-lucide-grip-vertical" class="size-5" aria-hidden="true" />
                </button>
                <!-- Sits over the end of the row's first line, so an expanded row keeps its full width. The row leaves room for it. -->
                <div v-if="moveButtons" class="sortable-menu">
                    <UDropdownMenu :items="menuItems(index)" :content="{ align: 'end', sideOffset: 4 }">
                        <UButton class="size-11 justify-center" icon="i-lucide-ellipsis" color="neutral" variant="ghost" :disabled="disabled" :aria-label="`Reorder ${labelOf(item)}`" />
                    </UDropdownMenu>
                </div>
                <div class="min-w-0 flex-1"><slot :item="item" :index="index" /></div>
            </li>
        </ul>
        <div
            v-if="drag && drag.to !== dragFrom"
            class="sortable-drop"
            :class="drag.to < dragFrom ? 'sortable-drop-before' : 'sortable-drop-after'"
            data-sort-drop
            aria-hidden="true"
            :style="{ top: `${drag.line}px` }"
        />
        <p class="sr-only" aria-live="polite">{{ announcement }}</p>
    </div>
</template>

<style scoped>
.sortable,
.sortable-row {
    position: relative;
}

.sortable-handle {
    transition: background-color var(--app-motion-duration-fast, 100ms), color var(--app-motion-duration-fast, 100ms);
    display: grid;
    flex-shrink: 0;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: var(--md-border-radius-small, 0.375rem);
    color: var(--md-on-surface-variant);
    cursor: grab;
    touch-action: none;
    user-select: none;
}

.sortable-handle:hover:not(:disabled),
.sortable-handle:focus-visible {
    background: color-mix(in srgb, var(--md-on-surface) 6%, transparent);
    color: var(--md-on-surface);
}

.sortable-handle:focus-visible {
    outline: 2px solid var(--ui-primary);
    outline-offset: -2px;
}

.sortable-handle:disabled {
    opacity: 0.35;
    cursor: default;
}

.sortable-menu {
    position: absolute;
    top: 0.25rem;
    inset-inline-end: 0.25rem;
}

.sortable-active {
    z-index: 10;
}

/* A list that clips its corners must not clip the lifted row. */
.sortable-active > .sortable-list {
    overflow: visible;
}

.sortable-dragging {
    z-index: 1;
    border-radius: var(--md-border-radius);
    background: color-mix(in srgb, var(--md-on-surface) 3%, var(--md-surface));
    box-shadow:
        0 0 0 1px color-mix(in srgb, var(--md-outline-variant) 50%, transparent),
        0 2px 6px -2px rgb(0 0 0 / 0.12),
        0 10px 24px -8px rgb(0 0 0 / 0.22);
}

.sortable-dragging > .sortable-handle {
    cursor: grabbing;
}

.sortable-dragging :deep([data-sort-body]) {
    display: none;
}

/* Borders stay visible in forced colors. */
.sortable-drop {
    position: absolute;
    z-index: 2;
    inset-inline: 0.75rem;
    margin-top: -1px;
    border-top: 2px solid var(--ui-primary);
    pointer-events: none;
}

.sortable-drop::before {
    position: absolute;
    top: -5px;
    inset-inline-start: -4px;
    border: 4px solid var(--ui-primary);
    border-radius: 50%;
    content: '';
}

</style>
