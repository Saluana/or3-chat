<template>
    <div
        ref="shell"
        :class="[
            'workspace-tab-bar-shell',
            {
                'workspace-tab-bar-shell--mobile': mobile,
                'has-hidden-start': hiddenStart,
                'has-hidden-end': hiddenEnd,
            },
        ]"
    >
        <div
            class="sr-only"
            role="tablist"
            aria-label="Open workspace tabs"
            :aria-owns="tabs.map(tab => `workspace-tab-${tab.id}`).join(' ')"
            @keydown="onKeydown"
        />
        <div
            v-theme="'shell.tab-overflow'"
            v-bind="barProps"
            ref="strip"
            :class="['workspace-tab-bar', barProps?.class ?? '']"
            @keydown="onKeydown"
            @scroll.passive="onStripScroll"
        >
            <TransitionGroup
                name="or3-reveal"
                move-class="workspace-tab-no-move"
                @before-leave="beginTabLeave"
                @after-enter="onTabAfterEnter"
                @after-leave="scheduleStripFrame"
            >
            <div
                v-for="tab in tabs"
                :key="tab.id"
                :ref="(element) => setTabElement(tab.id, element)"
                class="workspace-tab-wrap"
                :class="{
                    'is-active': tab.id === activeTabId,
                    'is-visible': visibleTabIds.has(tab.id),
                }"
                :data-tab-id="tab.id"
                @pointerdown="onPointerDown($event, tab.id)"
            >
                <button
                    v-theme="tab.id === activeTabId ? 'shell.tab-active' : 'shell.tab'"
                    :id="`workspace-tab-${tab.id}`"
                    type="button"
                    role="tab"
                    :aria-selected="tab.id === activeTabId"
                    :aria-controls="
                        visibleTabIds.has(tab.id)
                            ? `workspace-pane-${tab.id}`
                            : undefined
                    "
                    :aria-describedby="visibleDescriptionId(tab)"
                    :tabindex="tab.id === activeTabId ? 0 : -1"
                    class="workspace-tab"
                    :title="tabTitlesById.get(tab.id)"
                    @click="onTabClick($event, tab.id)"
                    @auxclick="onAuxClick($event, tab.id)"
                    @contextmenu.prevent="openContextMenu($event, tab.id)"
                >
                    <AppIcon
                        :image="props.imageByTabId?.get(tab.id)"
                        :icon="resourceIcon(tab)"
                        class="workspace-tab-icon"
                    />
                    <span v-title-marquee class="workspace-tab-title">{{ tabTitlesById.get(tab.id) }}</span>
                    <span
                        v-if="shownStatusFor(tab.id) !== 'idle'"
                        class="workspace-tab-status"
                        :title="statusDescription(tab.id)"
                        :class="`is-${shownStatusFor(tab.id)}`"
                        aria-hidden="true"
                    />
                    <span class="sr-only">{{ statusDescription(tab.id) }}</span>
                </button>
                <span
                    v-if="tab.id !== activeTabId && visibleTabIds.has(tab.id)"
                    :id="visibleDescriptionId(tab)"
                    class="sr-only"
                >
                    Open in another split
                </span>
                <button
                    v-theme="'shell.tab-close'"
                    type="button"
                    data-tab-close
                    class="workspace-tab-close"
                    :aria-label="`Close ${tabTitlesById.get(tab.id)}`"
                    :title="`Close ${tabTitlesById.get(tab.id)}`"
                    @click.stop="requestClose(tab.id)"
                    @pointerdown.stop
                >
                    <UIcon :name="closeIcon" />
                </button>
            </div>
            </TransitionGroup>
            <div ref="dropIndicator" class="workspace-tab-drop-indicator" aria-hidden="true" />
        </div>
        <UPopover
            v-if="hiddenStart || hiddenEnd"
            v-model:open="overflowOpen"
            :content="{ side: 'bottom', align: 'end', sideOffset: 6 }"
        >
            <button
                type="button"
                ref="overflowTrigger"
                class="workspace-tab-overflow-button"
                :aria-label="`All tabs (${tabs.length})`"
                :title="`All tabs (${tabs.length})`"
            >
                <span class="workspace-tab-overflow-count">{{ tabs.length }}</span>
                <UIcon name="i-lucide-chevron-down" class="size-3.5" />
            </button>
            <template #content>
                <div
                    class="or3-action-menu flex flex-col gap-0.5 p-1.5 w-[300px] max-h-[60vh] overflow-y-auto"
                    role="menu"
                    ref="overflowMenu"
                    aria-label="All tabs"
                    @keydown.esc.stop.prevent="closeOverflowMenu"
                    @keydown="onMenuKeydown"
                >
                    <button
                        v-for="tab in tabs"
                        :key="`overflow-${tab.id}`"
                        type="button"
                        role="menuitem"
                        class="workspace-tab-overflow-item"
                        :class="{ 'is-active': tab.id === activeTabId }"
                        :aria-current="tab.id === activeTabId ? 'page' : undefined"
                        @click="selectOverflowTab(tab.id)"
                    >
                        <AppIcon
                            :image="props.imageByTabId?.get(tab.id)"
                            :icon="resourceIcon(tab)"
                            class="size-4 shrink-0"
                        />
                        <span class="truncate flex-1">{{ tabTitlesById.get(tab.id) }}</span>
                    </button>
                </div>
            </template>
        </UPopover>
        <WorkspaceNewTabControl
            :can-create-document="canCreateDocument"
            :plugin-items="pluginItems"
            @new-tab="emit('new-tab')"
            @create="emit('create-tab', $event)"
        />
        <!--
          Teleport out of .workspace-chrome: blank theme backdrop-filter creates a
          fixed containing block, so viewport client coords overshoot by sidebar width.
        -->
        <Teleport to="body">
            <div
                v-if="contextMenu"
                ref="contextMenuElement"
                class="or3-action-menu workspace-tab-context"
                :style="contextMenuStyle"
                role="menu"
                :aria-label="`Actions for ${contextMenuTitle}`"
                @keydown="onMenuKeydown"
            >
                <button role="menuitem" type="button" @click="runContext('close')">Close tab</button>
                <button role="menuitem" type="button" @click="runContext('close-other')">Close other tabs</button>
                <button role="menuitem" type="button" @click="runContext('close-right')">Close tabs to the right</button>
                <button role="menuitem" type="button" :disabled="!canReopenClosed" @click="runContext('reopen')">Reopen closed tab</button>
                <button role="menuitem" type="button" :disabled="!canOpenSplit" @click="runContext('split')">Open in split</button>
                <button
                    v-if="copyableTabIds.has(contextMenu.tabId)"
                    role="menuitem"
                    type="button"
                    @click="runContext('copy-link')"
                >Copy resource link</button>
                <button
                    v-if="pinnableTabIds.has(contextMenu.tabId)"
                    role="menuitem"
                    type="button"
                    @click="runContext('pin')"
                >{{ pinnedTabIds.has(contextMenu.tabId) ? 'Unpin from sidebar' : 'Pin to sidebar' }}</button>
                <button role="menuitem" type="button" @click="runContext('left')">Move left</button>
                <button role="menuitem" type="button" @click="runContext('right')">Move right</button>
            </div>
        </Teleport>
    </div>
</template>

<script setup lang="ts">
import { disclosureMotionDuration, makeLeavingInert, motionScrollBehavior } from '~/utils/motion';
import { computed, nextTick, onBeforeUnmount, onUpdated, ref, shallowRef, watch, type ComponentPublicInstance } from 'vue';
import type { WorkspaceTab, WorkspaceTabStatus } from '~/core/workspace-tabs/types';
import {
    workspaceTabStatusDescription,
    workspaceTabTitles,
} from '~/core/workspace-tabs/display';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { useWorkspaceTabIcon } from '~/composables/core/useWorkspaceTabIcon';
import WorkspaceNewTabControl, {
    type WorkspaceNewTabCreateKind,
    type WorkspaceNewTabItem,
} from './WorkspaceNewTabControl.vue';
import AppIcon from '~/components/ui/AppIcon.vue';
import { vTitleMarquee } from '~/utils/title-marquee';

const props = withDefaults(
    defineProps<{
        tabs: readonly WorkspaceTab[];
        activeTabId: string;
        visibleTabIds: ReadonlySet<string>;
        statusByTabId?: ReadonlyMap<string, WorkspaceTabStatus>;
        iconByTabId?: ReadonlyMap<string, string | undefined>;
        imageByTabId?: ReadonlyMap<string, string | undefined>;
        mobile?: boolean;
        canOpenSplit?: boolean;
        canReopenClosed?: boolean;
        copyableTabIds?: ReadonlySet<string>;
        pinnableTabIds?: ReadonlySet<string>;
        pinnedTabIds?: ReadonlySet<string>;
        canCreateDocument?: boolean;
        pluginItems?: readonly WorkspaceNewTabItem[];
    }>(),
    {
        mobile: false,
        statusByTabId: undefined,
        iconByTabId: undefined,
        imageByTabId: undefined,
        canOpenSplit: true,
        canReopenClosed: false,
        copyableTabIds: () => new Set<string>(),
        pinnableTabIds: () => new Set<string>(),
        pinnedTabIds: () => new Set<string>(),
        canCreateDocument: false,
        pluginItems: () => [],
    }
);

const emit = defineEmits<{
    activate: [tabId: string, reason: 'pointer' | 'keyboard'];
    close: [tabId: string];
    'new-tab': [];
    'create-tab': [kind: WorkspaceNewTabCreateKind];
    reorder: [tabId: string, destinationIndex: number];
    'open-in-split': [tabId: string];
    'close-other': [tabId: string];
    'close-right': [tabId: string];
    'reopen-closed': [];
    'copy-link': [tabId: string];
    'toggle-pin': [tabId: string];
}>();

const tabTitlesById = computed(() => workspaceTabTitles(props.tabs));
const tabIcon = useWorkspaceTabIcon();
const closeIcon = useIcon('shell.tab.close');
const shell = ref<HTMLElement | null>(null);
const strip = ref<HTMLElement | null>(null);
const dropIndicator = ref<HTMLElement | null>(null);
const tabElements = new Map<string, HTMLElement>();
type TabRect = {
    id: string;
    index: number;
    element: HTMLElement;
    left: number;
    right: number;
};
type DragGeometry = {
    stripRect: DOMRect;
    tabs: TabRect[];
    slot: number;
    gap: number;
    borderLeft: number;
    minTranslateX: number;
    maxTranslateX: number;
    maxScrollLeft: number;
};
type DragState = {
    dragging: boolean;
    pointerId: number;
    tabId: string;
    startClientX: number;
    startClientY: number;
    startScrollLeft: number;
    scrollLeft: number;
    startIndex: number;
    pointerClientX: number;
    destinationIndex: number;
    indicatorX: number | null;
    translateX: number;
    owner: HTMLElement;
    geometry: DragGeometry;
};

// Pointer input and preview state stay outside Vue's render cycle.
let drag: DragState | null = null;
let stripFrame: number | null = null;
let stripResized = false;
let suppressActivation: string | null = null;
// x/y start as viewport (pointer) coordinates and become CSS left/top once
// placed; see the placement watcher below.
const contextMenu = ref<{ tabId: string; x: number; y: number; placed?: boolean } | null>(null);
const contextMenuElement = ref<HTMLElement | null>(null);
const pendingCloseFocus = ref<{ tabId: string; index: number } | null>(null);
const contextMenuTitle = computed(() => {
    const tabId = contextMenu.value?.tabId;
    return (tabId && tabTitlesById.value.get(tabId)) || 'workspace tab';
});
const contextMenuStyle = computed(() =>
    contextMenu.value
        ? { left: `${contextMenu.value.x}px`, top: `${contextMenu.value.y}px` }
        : undefined
);
const barProps = useThemeOverrides({
    component: 'div',
    context: 'shell',
    identifier: 'shell.tab-overflow',
    isNuxtUI: false,
});

function setTabElement(
    id: string,
    element: Element | ComponentPublicInstance | null
): void {
    const root =
        element instanceof HTMLElement
            ? element
            : (element as ComponentPublicInstance | null)?.$el;
    if (root instanceof HTMLElement) tabElements.set(id, root);
    else tabElements.delete(id);
}

function resourceIcon(tab: WorkspaceTab): string {
    return tabIcon(tab, props.iconByTabId?.get(tab.id));
}

// The tab list re-renders (and TransitionGroup re-measures every tab) when a
// collection it reads changes identity. Hosts may rebuild these on unrelated
// runtime writes, so keep the previous collection while its contents match.
const statusByTabId = computed<ReadonlyMap<string, WorkspaceTabStatus> | undefined>((previous) => {
    const next = props.statusByTabId;
    return previous && next && sameEntries(previous, next) ? previous : next;
});
const visibleTabIds = computed<ReadonlySet<string>>((previous) => {
    const next = props.visibleTabIds;
    return previous && previous.size === next.size && [...next].every(tabId => previous.has(tabId))
        ? previous : next;
});
function sameEntries<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) if (!b.has(key) || !Object.is(b.get(key), value)) return false;
    return true;
}

function statusFor(tabId: string): WorkspaceTabStatus {
    return statusByTabId.value?.get(tabId) ?? 'idle';
}

function statusDescription(tabId: string): string {
    return workspaceTabStatusDescription(statusFor(tabId));
}

// Quick tab switches and saves finish before this delay. Mount the dot (and
// the wider title padding its :has() rule adds) together once it has elapsed,
// so a brief loading/saving state never re-truncates the title. Screen-reader
// status text stays immediate; streaming, attention and error show at once.
const SLOW_STATUS_REVEAL_MS = 180;
const slowStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();
const statusDotTabIds = shallowRef<ReadonlySet<string>>(new Set());
function isSlowStatus(status: WorkspaceTabStatus | undefined): boolean {
    return status === 'loading' || status === 'saving';
}
function syncStatusDots(): void {
    const shown = new Set<string>();
    const pending = new Set<string>();
    for (const [tabId, status] of statusByTabId.value ?? []) {
        if (status === 'idle') continue;
        // A dot already on screen keeps showing through status changes.
        if (!isSlowStatus(status) || statusDotTabIds.value.has(tabId)) shown.add(tabId);
        else pending.add(tabId);
    }
    for (const [tabId, timer] of slowStatusTimers) {
        if (pending.has(tabId)) continue;
        clearTimeout(timer);
        slowStatusTimers.delete(tabId);
    }
    for (const tabId of pending) {
        if (slowStatusTimers.has(tabId)) continue;
        slowStatusTimers.set(tabId, setTimeout(() => {
            slowStatusTimers.delete(tabId);
            if (!isSlowStatus(statusByTabId.value?.get(tabId))) return;
            statusDotTabIds.value = new Set([...statusDotTabIds.value, tabId]);
        }, SLOW_STATUS_REVEAL_MS));
    }
    const current = statusDotTabIds.value;
    if (shown.size !== current.size || [...shown].some(tabId => !current.has(tabId))) {
        statusDotTabIds.value = shown;
    }
}
watch(statusByTabId, syncStatusDots, { immediate: true });
function shownStatusFor(tabId: string): WorkspaceTabStatus {
    return statusDotTabIds.value.has(tabId) ? statusFor(tabId) : 'idle';
}

function visibleDescriptionId(tab: WorkspaceTab): string | undefined {
    return tab.id !== props.activeTabId && visibleTabIds.value.has(tab.id)
        ? `workspace-tab-visible-${tab.id}`
        : undefined;
}

function focusTab(tabId: string): void {
    nextTick(() => tabElements.get(tabId)?.querySelector<HTMLElement>('[role="tab"]')?.focus());
}

function onKeydown(event: KeyboardEvent): void {
    const from = props.tabs.findIndex((tab) => tab.id === props.activeTabId);
    if (from < 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowLeft') nextIndex = Math.max(0, from - 1);
    if (event.key === 'ArrowRight') nextIndex = Math.min(props.tabs.length - 1, from + 1);
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = props.tabs.length - 1;
    if (event.key === 'Delete') {
        event.preventDefault();
        const tab = props.tabs[from];
        if (tab) requestClose(tab.id);
        return;
    }
    if (event.key === 'Escape') {
        contextMenu.value = null;
        finishDrag();
        return;
    }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        const tab = props.tabs[from];
        const element = tab ? tabElements.get(tab.id) : undefined;
        const rect = element?.getBoundingClientRect();
        if (tab && rect) {
            contextMenu.value = { tabId: tab.id, x: rect.left, y: rect.bottom };
        }
        return;
    }
    if (nextIndex === null || nextIndex === from) return;
    event.preventDefault();
    const tab = props.tabs[nextIndex];
    if (!tab) return;
    emit('activate', tab.id, 'keyboard');
    focusTab(tab.id);
}

function onAuxClick(event: MouseEvent, tabId: string): void {
    if (event.button !== 1 || props.mobile) return;
    event.preventDefault();
    requestClose(tabId);
}

function requestClose(tabId: string): void {
    const index = props.tabs.findIndex((tab) => tab.id === tabId);
    if (index >= 0) pendingCloseFocus.value = { tabId, index };
    emit('close', tabId);
}

function onTabClick(event: MouseEvent, tabId: string): void {
    if (suppressActivation !== tabId) {
        emit('activate', tabId, 'pointer');
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    suppressActivation = null;
}

function onPointerDown(event: PointerEvent, tabId: string): void {
    if (
        drag ||
        props.mobile ||
        event.pointerType === 'touch' ||
        event.button !== 0 ||
        event.isPrimary === false ||
        !(event.currentTarget instanceof HTMLElement) ||
        (event.target instanceof Element && event.target.closest('[data-tab-close]'))
    ) {
        return;
    }
    const stripElement = strip.value;
    if (!stripElement) return;
    for (const animation of settlingTabs) animation.cancel();
    const startScrollLeft = stripElement.scrollLeft;
    const geometry = measureDragGeometry(stripElement, tabId, startScrollLeft);
    const startTab = geometry?.tabs.find((tab) => tab.id === tabId);
    if (!geometry || !startTab) return;
    drag = {
        dragging: false,
        pointerId: event.pointerId,
        tabId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startScrollLeft,
        scrollLeft: startScrollLeft,
        startIndex: startTab.index,
        pointerClientX: event.clientX,
        destinationIndex: startTab.index,
        indicatorX: null,
        translateX: 0,
        owner: event.currentTarget,
        geometry,
    };
    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerCancel);
    contextMenu.value = null;
}

function onWindowPointerMove(event: PointerEvent): void {
    const current = drag;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!current.dragging) {
        if (
            Math.hypot(
                event.clientX - current.startClientX,
                event.clientY - current.startClientY
            ) < 7
        ) return;
        current.owner.setPointerCapture?.(event.pointerId);
        current.dragging = true;
        const stripElement = strip.value;
        if (stripElement?.querySelector('.or3-reveal-enter-active, .or3-reveal-leave-active')) {
            // Finish width transitions before remeasuring the drag slots.
            stripResized = true;
        }
        stripElement?.classList.add('is-drag-active');
        current.owner.classList.add('is-dragging');
    }
    event.preventDefault();
    current.pointerClientX = event.clientX;
    scheduleStripFrame();
}

function onWindowPointerUp(event: PointerEvent): void {
    const current = drag;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!current.dragging) {
        finishDrag();
        return;
    }

    // A pointerup can arrive before the frame scheduled by the last pointermove.
    current.pointerClientX = event.clientX;
    updateStrip(false);
    suppressActivation = current.tabId;
    window.setTimeout(() => {
        if (suppressActivation === current.tabId) suppressActivation = null;
    }, 0);
    finishDrag('drop');
}

function onWindowPointerCancel(event: PointerEvent): void {
    if (drag?.pointerId === event.pointerId) finishDrag();
}

function finishDrag(reason: 'drop' | 'cancel' | 'unmount' = 'cancel'): void {
    const current = drag;
    if (!current) return;
    drag = null;
    window.removeEventListener('pointermove', onWindowPointerMove);
    window.removeEventListener('pointerup', onWindowPointerUp);
    window.removeEventListener('pointercancel', onWindowPointerCancel);
    if (!current.dragging) return;

    current.owner.releasePointerCapture?.(current.pointerId);
    const settle = reason === 'unmount' ? undefined : captureTabSettle();
    strip.value?.classList.remove('is-drag-active');
    current.owner.classList.remove('is-dragging');
    current.owner.style.transform = '';
    const indicator = dropIndicator.value;
    if (indicator && current.indicatorX !== null) {
        indicator.style.opacity = '';
        indicator.style.transform = '';
    }
    for (const { index, element } of current.geometry.tabs) {
        if (neighborShift(index, current.startIndex, current.destinationIndex)) {
            element.style.transform = '';
        }
    }
    if (reason === 'drop') emit('reorder', current.tabId, current.destinationIndex);
    if (settle) void nextTick(settle);
    if (reason !== 'unmount') scheduleStripFrame();
}

/** A closing tab shrinks from its real width, so neighbours slide without overshooting. */
function beginTabLeave(element: Element) {
    makeLeavingInert(element);
    if (element instanceof HTMLElement) element.style.maxWidth = `${element.offsetWidth}px`;
}

const settlingTabs = new Set<Animation>();

function captureTabSettle() {
    const element = strip.value;
    const duration = disclosureMotionDuration();
    if (!duration || !element || typeof element.animate !== 'function') return;
    const easing = getComputedStyle(element).getPropertyValue('--app-motion-easing-standard').trim() || 'cubic-bezier(0, 0, 0.2, 1)';
    const tabs = [...tabElements].map(([id, tabElement]) => ({
        id,
        element: tabElement,
        left: tabElement.getBoundingClientRect().left,
        transition: tabElement.style.transition,
    }));
    for (const tab of tabs) tab.element.style.transition = 'none';
    return () => {
        const offsets = tabs.map(tab => {
            if (tabElements.get(tab.id) !== tab.element) return 0;
            const width = tab.element.offsetWidth;
            if (!width) return 0;
            const rect = tab.element.getBoundingClientRect();
            return (tab.left - rect.left) / (rect.width / width || 1);
        });
        for (const tab of tabs) tab.element.style.transition = tab.transition;
        if (drag) return;
        tabs.forEach((tab, index) => {
            const offset = offsets[index] ?? 0;
            if (Math.abs(offset) < 0.5) return;
            const animation = tab.element.animate(
                [{ translate: `${offset}px 0` }, { translate: '0 0' }],
                { duration, easing }
            );
            settlingTabs.add(animation);
            void animation.finished.then(
                () => settlingTabs.delete(animation),
                () => settlingTabs.delete(animation)
            );
        });
    };
}

function measureDragGeometry(
    stripElement: HTMLElement,
    tabId: string,
    scrollLeft: number,
    hasPreview = false
): DragGeometry | null {
    const stripRect = stripElement.getBoundingClientRect();
    const borderLeft = stripElement.clientLeft;
    const tabs = props.tabs.flatMap((tab, index) => {
        const element = tabElements.get(tab.id);
        if (!element) return [];
        const rect = element.getBoundingClientRect();
        // On resize, offsetLeft gives the layout position even with a live transform.
        const left = hasPreview
            ? element.offsetLeft + borderLeft
            : rect.left - stripRect.left + scrollLeft;
        return [{ id: tab.id, index, element, left, right: left + rect.width }];
    });
    const active = tabs.find((tab) => tab.id === tabId);
    if (!active) return null;
    const style = getComputedStyle(stripElement);
    const gap = Number.parseFloat(style.gap) || 0;
    const firstLeft = tabs[0]!.left;
    const lastRight = tabs.at(-1)!.right;
    const contentWidth = hasPreview
        ? Math.round(lastRight - borderLeft + (Number.parseFloat(style.paddingRight) || 0))
        : stripElement.scrollWidth;
    return {
        stripRect,
        tabs,
        slot: active.right - active.left + gap,
        gap,
        borderLeft,
        minTranslateX: firstLeft - active.left,
        maxTranslateX: lastRight - active.right,
        maxScrollLeft: Math.max(0, contentWidth - stripElement.clientWidth),
    };
}

function neighborShift(index: number, start: number, destination: number): number {
    if (index > start && index <= destination) return -1;
    if (index < start && index >= destination) return 1;
    return 0;
}

function updateDragPreview(current: DragState, previousSlot: number): void {
    const { stripRect, tabs, slot, gap, borderLeft, minTranslateX, maxTranslateX } = current.geometry;
    const { scrollLeft } = current;
    const contentX = current.pointerClientX - stripRect.left + scrollLeft;
    let target: TabRect | undefined;
    let nearestDistance = Infinity;
    let afterTarget = false;
    for (const tab of tabs) {
        if (tab.id === current.tabId) continue;
        const left = Math.abs(contentX - tab.left);
        const right = Math.abs(contentX - tab.right);
        const distance = Math.min(left, right);
        if (distance >= nearestDistance) continue;
        target = tab;
        nearestDistance = distance;
        afterTarget = right < left;
    }
    const start = current.startIndex;
    let destination = start;
    if (target) {
        destination = target.index + Number(afterTarget) - Number(target.index > start);
    }

    if (destination !== current.destinationIndex || slot !== previousSlot) {
        for (const { index, element } of tabs) {
            const previous = neighborShift(index, start, current.destinationIndex) * previousSlot;
            const next = neighborShift(index, start, destination) * slot;
            if (previous !== next) element.style.transform = next ? `translate3d(${next}px, 0, 0)` : '';
        }
        current.destinationIndex = destination;
    }
    const indicator = dropIndicator.value;
    if (target && indicator) {
        const edge = afterTarget ? target.right + gap / 2 : target.left - gap / 2;
        const shiftedEdge = edge + neighborShift(target.index, start, destination) * slot;
        const x = Math.max(tabs[0]!.left, Math.min(tabs.at(-1)!.right, shiftedEdge)) - borderLeft;
        if (x !== current.indicatorX) {
            indicator.style.transform = `translate3d(${x}px, 0, 0)`;
            if (current.indicatorX === null) indicator.style.opacity = '1';
            current.indicatorX = x;
        }
    }

    const pointerDelta = current.pointerClientX - current.startClientX;
    const scrollDelta = scrollLeft - current.startScrollLeft;
    const translateX = Math.max(minTranslateX, Math.min(maxTranslateX, pointerDelta + scrollDelta));
    if (translateX !== current.translateX) {
        current.translateX = translateX;
        current.owner.style.transform = `translate3d(${translateX}px, 0, 0)`;
    }
}

function updateOverflow(scrollLeft: number, maxScrollLeft: number): void {
    hiddenStart.value = scrollLeft > 1;
    hiddenEnd.value = scrollLeft < maxScrollLeft - 1;
}

function onStripScroll(): void {
    const current = drag;
    const element = strip.value;
    if (!element) return;
    if (current) {
        if (current.geometry.maxScrollLeft === 0) return;
        const scrollLeft = element.scrollLeft;
        if (scrollLeft === current.scrollLeft) return;
        current.scrollLeft = scrollLeft;
        updateOverflow(scrollLeft, current.geometry.maxScrollLeft);
    }
    scheduleStripFrame();
}

function scheduleStripFrame(): void {
    if (stripFrame !== null) return;
    stripFrame = requestAnimationFrame(() => {
        stripFrame = null;
        updateStrip(true);
    });
}

function updateStrip(autoScroll: boolean): void {
    const element = strip.value;
    if (!element) return;
    const current = drag;
    const resized = stripResized;
    stripResized = false;
    if (resized && !current?.dragging) {
        // A narrower strip must not hide the tab the user is looking at.
        tabElements.get(props.activeTabId)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }

    if (!current) {
        updateOverflow(element.scrollLeft, element.scrollWidth - element.clientWidth);
        return;
    }

    const previousGeometry = current.geometry;
    if (resized) {
        current.geometry = measureDragGeometry(element, current.tabId, current.scrollLeft, current.dragging) ?? previousGeometry;
    }
    const { maxScrollLeft, stripRect } = current.geometry;
    let scrollLeft = Math.max(0, Math.min(current.scrollLeft, maxScrollLeft));
    if (autoScroll && current.dragging && maxScrollLeft > 0) {
        const edge = 40;
        const leftDepth = stripRect.left + edge - current.pointerClientX;
        const rightDepth = current.pointerClientX - (stripRect.right - edge);
        const velocity =
            leftDepth > 0
                ? -18 * Math.min(1, leftDepth / edge) ** 2
                : rightDepth > 0
                  ? 18 * Math.min(1, rightDepth / edge) ** 2
                  : 0;
        const nextScroll = Math.max(0, Math.min(maxScrollLeft, scrollLeft + velocity));
        if (nextScroll !== scrollLeft) {
            element.scrollLeft = nextScroll;
            const actualScroll = element.scrollLeft;
            if (actualScroll !== scrollLeft) scheduleStripFrame();
            scrollLeft = actualScroll;
        }
    }

    if (scrollLeft !== current.scrollLeft || maxScrollLeft !== previousGeometry.maxScrollLeft) {
        current.scrollLeft = scrollLeft;
        updateOverflow(scrollLeft, maxScrollLeft);
    }
    if (current.dragging) updateDragPreview(current, previousGeometry.slot);
}

function onWindowBlur(): void {
    finishDrag();
}

function dismissContextMenuOnOutsidePointer(event: PointerEvent): void {
    if (!contextMenu.value) return;
    const target = event.target;
    if (target instanceof Node && contextMenuElement.value?.contains(target)) return;
    contextMenu.value = null;
}

function dismissContextMenuOnEscape(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !contextMenu.value) return;
    const tabId = contextMenu.value.tabId;
    event.preventDefault();
    contextMenu.value = null;
    focusTab(tabId);
}

if (typeof window !== 'undefined') window.addEventListener('blur', onWindowBlur);
if (typeof window !== 'undefined') {
    window.addEventListener('pointerdown', dismissContextMenuOnOutsidePointer, true);
    window.addEventListener('keydown', dismissContextMenuOnEscape, true);
}
// Show which edges hide tabs, and offer a full list once any tab is out of view.
const hiddenStart = ref(false);
const hiddenEnd = ref(false);
const overflowOpen = ref(false);
const overflowMenu = ref<HTMLElement | null>(null);
const overflowTrigger = ref<HTMLButtonElement | null>(null);
function closeOverflowMenu() {
    overflowOpen.value = false;
    overflowTrigger.value?.focus();
}
// Reopening during the exit transition reuses the menu, skipping mount autofocus.
watch([overflowOpen, overflowMenu], ([open, menu]) => {
    if (open && menu) contextMenuItems(menu)[0]?.focus();
}, { flush: 'post' });
function selectOverflowTab(tabId: string): void {
    overflowOpen.value = false;
    emit('activate', tabId, 'pointer');
}
let overflowObserver: ResizeObserver | undefined;
watch([strip, shell], ([element, shellElement]) => {
    overflowObserver?.disconnect();
    if (!element) return;
    scheduleStripFrame();
    if (typeof ResizeObserver === 'undefined') return;
    overflowObserver = new ResizeObserver((entries) => {
        stripResized = true;
        // Observations are delivered after layout and before paint. When the
        // bar itself resized (window, sidebar, split), update the edge mask and
        // overflow button now so neither trails the new width by a frame. The
        // strip's follow-up resize (the button taking room) is one level
        // deeper, so it is still delivered this frame without a loop error;
        // it and content-driven resizes keep the frame-scheduled path.
        if (!drag && shellElement && entries.some(entry => entry.target === shellElement)) {
            updateStrip(false);
            return;
        }
        scheduleStripFrame();
    });
    overflowObserver.observe(element);
    if (shellElement) overflowObserver.observe(shellElement);
}, { immediate: true });
watch(() => props.tabs.length, scheduleStripFrame, { flush: 'post' });

onUpdated(() => {
    if (!drag?.dragging) return;
    // Reactive classes on either element can be patched during a drag.
    strip.value?.classList.add('is-drag-active');
    drag.owner.classList.add('is-dragging');
});

onBeforeUnmount(() => {
    for (const timer of slowStatusTimers.values()) clearTimeout(timer);
    slowStatusTimers.clear();
    overflowObserver?.disconnect();
    for (const animation of settlingTabs) animation.cancel();
    finishDrag('unmount');
    if (stripFrame !== null) cancelAnimationFrame(stripFrame);
    if (typeof window !== 'undefined') {
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('pointerdown', dismissContextMenuOnOutsidePointer, true);
        window.removeEventListener('keydown', dismissContextMenuOnEscape, true);
    }
});

function openContextMenu(event: MouseEvent, tabId: string): void {
    contextMenu.value = { tabId, x: event.clientX, y: event.clientY };
}

function contextMenuItems(menu = contextMenuElement.value): HTMLButtonElement[] {
    return Array.from(
        menu?.querySelectorAll<HTMLButtonElement>(
            '[role="menuitem"]:not(:disabled)'
        ) ?? []
    );
}

function onMenuKeydown(event: KeyboardEvent): void {
    const items = contextMenuItems(event.currentTarget as HTMLElement);
    if (!items.length) return;
    const currentIndex = items.indexOf(
        document.activeElement as HTMLButtonElement
    );
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') {
        nextIndex = (currentIndex + 1 + items.length) % items.length;
    }
    if (event.key === 'ArrowUp') {
        nextIndex = (currentIndex - 1 + items.length) % items.length;
    }
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = items.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    items[nextIndex]?.focus();
}

watch(contextMenu, async (value) => {
    if (!value || typeof window === 'undefined') return;
    await nextTick();
    const menu = contextMenuElement.value;
    if (!menu || contextMenu.value !== value) return;
    if (value.placed) {
        contextMenuItems()[0]?.focus();
        return;
    }
    // Placement runs after the menu mounts and before it paints. The shell's
    // CSS zoom (--app-ui-zoom on <body>) scales left/top, while pointer and
    // tab coordinates are viewport pixels: clamp in viewport pixels, then
    // convert back to the menu's own CSS pixels.
    const rect = menu.getBoundingClientRect();
    const scale = menu.offsetWidth > 0 && rect.width > 0 ? rect.width / menu.offsetWidth : 1;
    const padding = 8;
    const x = Math.max(
        padding,
        Math.min(value.x, window.innerWidth - rect.width - padding)
    ) / scale;
    const y = Math.max(
        padding,
        Math.min(value.y, window.innerHeight - rect.height - padding)
    ) / scale;
    if (x !== value.x || y !== value.y) {
        contextMenu.value = { ...value, x, y, placed: true };
        return;
    }
    contextMenuItems()[0]?.focus();
});

function runContext(
    action:
        | 'close'
        | 'close-other'
        | 'close-right'
        | 'reopen'
        | 'split'
        | 'copy-link'
        | 'pin'
        | 'left'
        | 'right'
): void {
    const menu = contextMenu.value;
    contextMenu.value = null;
    if (!menu) return;
    if (action === 'close') requestClose(menu.tabId);
    if (action === 'close-other') emit('close-other', menu.tabId);
    if (action === 'close-right') emit('close-right', menu.tabId);
    if (action === 'reopen' && props.canReopenClosed) emit('reopen-closed');
    if (action === 'split' && props.canOpenSplit) emit('open-in-split', menu.tabId);
    if (action === 'copy-link') emit('copy-link', menu.tabId);
    if (action === 'pin') emit('toggle-pin', menu.tabId);
    const index = props.tabs.findIndex((tab) => tab.id === menu.tabId);
    if (action === 'left' && index > 0) emit('reorder', menu.tabId, index - 1);
    if (action === 'right' && index >= 0 && index < props.tabs.length - 1) {
        emit('reorder', menu.tabId, index + 1);
    }
}

// A newly opened tab grows from zero width. Scrolling to it then would aim
// at that sliver and leave the grown tab partly hidden, so wait until it has
// finished entering.
let revealAfterEnterTabId: string | null = null;
function revealTab(tabId: string): void {
    const element = tabElements.get(tabId);
    if (typeof element?.scrollIntoView !== 'function') return;
    element.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
        behavior: motionScrollBehavior(),
    });
}
function onTabAfterEnter(element: Element): void {
    scheduleStripFrame();
    const tabId = element instanceof HTMLElement ? element.dataset.tabId : undefined;
    if (!tabId || tabId !== revealAfterEnterTabId) return;
    revealAfterEnterTabId = null;
    if (tabId === props.activeTabId) revealTab(tabId);
}
watch(
    () => props.activeTabId,
    (tabId) => {
        revealAfterEnterTabId = null;
        nextTick(() => {
            if (tabId !== props.activeTabId) return;
            if (tabElements.get(tabId)?.classList.contains('or3-reveal-enter-active')) {
                revealAfterEnterTabId = tabId;
                return;
            }
            // Before the next paint, but outside the update that mounted the tab.
            requestAnimationFrame(() => {
                if (tabId === props.activeTabId) revealTab(tabId);
            });
        });
    },
    { immediate: true }
);

watch(
    () => props.tabs.map((tab) => tab.id),
    (tabIds, previousIds) => {
        if (drag && (tabIds.length !== previousIds.length || tabIds.some((id, index) => id !== previousIds[index]))) {
            finishDrag();
        }
        const pending = pendingCloseFocus.value;
        if (!pending || props.tabs.some((tab) => tab.id === pending.tabId)) return;
        pendingCloseFocus.value = null;
        const replacement = props.tabs[Math.min(pending.index, props.tabs.length - 1)];
        if (replacement) focusTab(replacement.id);
    }
);
</script>

<style scoped>
.workspace-tab-bar-shell {
    --or3-tab-radius: var(--md-border-radius-small, var(--md-border-radius, 0.5rem));
    --or3-tab-close-radius: var(--md-border-radius-small, var(--md-border-radius, 0.375rem));
    --or3-chrome-item-gap: var(--or3-chrome-gap, 6px);
    --or3-tab-overflow-pad: var(--or3-chrome-overflow-pad, 2px);
    position: relative;
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: var(--or3-chrome-item-gap);
    min-width: 0;
    flex: 1;
    min-height: calc(
        var(--or3-workspace-tab-height, 32px) +
            var(--or3-tab-overflow-pad) + var(--or3-tab-overflow-pad)
    );
    overflow: visible;
}
.workspace-tab-bar-shell::before {
    content: '';
    pointer-events: none;
    position: absolute;
    z-index: 3;
    top: 0;
    bottom: 0;
    left: 0;
    width: 24px;
    opacity: 0;
    transition: opacity var(--app-motion-duration-fast, 0.14s) ease;
    background: linear-gradient(
        90deg,
        var(--or3-workspace-chrome-bg, var(--md-surface)),
        transparent
    );
}
.workspace-tab-bar-shell.has-hidden-start::before { opacity: 1; }
.workspace-tab-bar-shell.has-hidden-end .workspace-tab-bar {
    mask-image: linear-gradient(90deg, #000 calc(100% - 28px), transparent);
}
.workspace-tab-overflow-button {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
    height: 26px;
    padding: 0 6px 0 8px;
    border-radius: var(--or3-tab-close-radius);
    font-size: 12px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    color: var(--md-on-surface-variant);
    cursor: pointer;
    transition: background-color var(--app-motion-duration-fast, 0.14s) ease;
}
.workspace-tab-overflow-button:hover { background: var(--md-surface-hover); color: var(--md-on-surface); }
.workspace-tab-overflow-button:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 1px;
}
.workspace-tab-overflow-item {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-height: 34px;
    padding: 0 8px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    font-size: 14px;
    text-align: left;
    color: var(--md-on-surface);
    cursor: pointer;
}
.workspace-tab-overflow-item:hover { background: var(--md-surface-hover); }
.workspace-tab-overflow-item.is-active { background: var(--md-surface-variant); font-weight: 500; }
.workspace-tab-bar {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--or3-chrome-item-gap);
    min-width: 0;
    /* Grow only when tabs need the room; otherwise keep + beside the last tab. */
    flex: 0 1 auto;
    max-width: calc(100% - 40px);
    /* Horizontal scroll clips the other axis — keep shadow/border inside via pad. */
    overflow-x: auto;
    overflow-y: hidden;
    padding: var(--or3-tab-overflow-pad) 4px var(--or3-tab-overflow-pad) 8px;
    scrollbar-width: none;
    touch-action: pan-x;
}
.workspace-tab-bar::-webkit-scrollbar { display: none; }
.workspace-tab-wrap {
    position: relative;
    /* A fixed width that gives way evenly, down to a readable minimum, before
       the strip scrolls. Sizing tabs to their titles resized them as titles
       resolved after opening. */
    flex: 0 1 200px;
    min-width: 120px;
    max-width: 200px;
    height: var(--or3-workspace-tab-height, 32px);
    margin-inline-end: 0;
    transition: transform var(--app-motion-duration-fast, 0.14s)
        var(--app-motion-easing-standard, ease);
}
.workspace-tab-wrap:not(.or3-reveal-enter-active):not(.or3-reveal-leave-active) {
    contain: layout style;
}
.workspace-tab-bar.is-drag-active > .workspace-tab-wrap {
    will-change: transform;
}
.workspace-tab-bar:not(.is-drag-active) > .workspace-tab-wrap.or3-reveal-enter-active,
.workspace-tab-bar:not(.is-drag-active) > .workspace-tab-wrap.or3-reveal-leave-active {
    /* Clip the sides, where a narrow tab's padding and close button overflow,
       but not the top and bottom: overflow: hidden also clipped the tab's
       drop shadow, which then popped in when the enter finished. */
    clip-path: inset(-16px 0);
    min-width: 0;
    transition-property: opacity, max-width, margin-inline-start;
    transition-duration: var(--app-motion-duration-medium, 200ms);
    transition-timing-function: var(--app-motion-easing-standard, var(--ease-out));
}
/* Tabs open and close like browser tabs: the tab grows from or shrinks to
   nothing in place, so neighbours slide instead of jumping. The gap goes with
   it, so the strip never measures a tab that is already gone. */
.workspace-tab-bar > .workspace-tab-wrap.or3-reveal-enter-from,
.workspace-tab-bar > .workspace-tab-wrap.or3-reveal-leave-to {
    /* Overrides the closing tab's measured width (see beginTabLeave). */
    max-width: 0 !important;
    /* Pulling the start edge keeps the shrinking tab inside the strip. */
    margin-inline-start: calc(-1 * var(--or3-chrome-item-gap, 0px));
    opacity: 0;
    translate: none;
}

.workspace-tab-wrap.workspace-tab-no-move {
    transition: none;
}
.workspace-tab {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    box-sizing: border-box;
    height: var(--or3-workspace-tab-height, 32px);
    padding: 0 30px 0 10px;
    border: var(--md-border-width, 1px) solid
        var(--or3-tab-border, var(--md-border-color));
    border-radius: var(--or3-tab-radius);
    background: var(--or3-tab-bg, var(--md-surface));
    color: var(--or3-tab-text, var(--md-on-surface));
    box-shadow: var(--or3-tab-shadow, none);
    text-align: left;
    transition:
        background-color var(--app-motion-duration-fast, 0.15s)
            var(--app-motion-easing-standard, ease),
        border-color var(--app-motion-duration-fast, 0.15s)
            var(--app-motion-easing-standard, ease),
        opacity var(--app-motion-duration-fast, 0.15s)
            var(--app-motion-easing-standard, ease);
}
/* The strip sizes to the sum of its titles, then shares that width evenly.
   Leave room for a wider digit or active border so short titles don't ellipsize. */
.workspace-tab-bar-shell:not(.workspace-tab-bar-shell--mobile) .workspace-tab {
    margin-inline-end: 2px;
}
.workspace-tab:hover {
    background: var(--or3-tab-bg-hover, var(--md-surface-hover));
    box-shadow: var(
        --or3-tab-shadow-hover,
        var(--or3-tab-shadow, none)
    );
}
.workspace-tab-wrap.is-active .workspace-tab {
    border-width: var(--md-border-width-strong, var(--md-border-width, 1px));
    border-color: var(--or3-tab-border-active, var(--md-primary));
    background: var(
        --or3-tab-bg-active,
        color-mix(in srgb, var(--md-primary) 9%, var(--md-surface))
    );
    box-shadow: var(--or3-tab-shadow-active, var(--or3-tab-shadow, none));
    font-weight: 600;
}
.workspace-tab-wrap.is-active .workspace-tab:hover {
    box-shadow: var(--or3-tab-shadow-active, var(--or3-tab-shadow, none));
}
.workspace-tab-wrap.is-visible:not(.is-active) .workspace-tab {
    box-shadow:
        var(--or3-tab-shadow, none),
        inset 0 -2px 0 color-mix(in srgb, var(--md-primary) 58%, transparent);
}
.workspace-tab:focus-visible,
.workspace-tab-close:focus-visible,
:deep(.workspace-tab-new:focus-visible) {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--md-primary));
    outline-offset: var(--app-focus-ring-offset, 2px);
}
.workspace-tab-icon {
    flex: none;
    width: 15px;
    height: 15px;
    color: var(--md-primary);
}
.workspace-tab-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    font-size: 13px;
    line-height: 1.25;
}
.workspace-tab-status {
    /* Out of the flow beside the close button, so appearing never changes
       the tab's layout; the title truncates a little earlier instead. */
    position: absolute;
    right: 31px;
    top: calc(50% - 3.5px);
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--or3-tab-attention, var(--md-primary));
}
.workspace-tab:has(.workspace-tab-status) { padding-right: 44px; }
.workspace-tab-status.is-streaming,
.workspace-tab-status.is-loading,
.workspace-tab-status.is-saving {
    animation: workspace-tab-pulse 1s
        ease-in-out infinite alternate;
}
/* The dot mounts only after the 180ms quick-switch delay (see
   syncStatusDots), so it fades in without a second delay.
   or3-loading-reveal is defined in main.css. */
.workspace-tab-status.is-loading,
.workspace-tab-status.is-saving {
    animation:
        or3-loading-reveal var(--app-motion-duration-medium, 200ms) var(--app-motion-easing-standard, var(--ease-out)) backwards,
        workspace-tab-pulse 1s
            ease-in-out infinite alternate;
}
.workspace-tab-status.is-attention {
    background: var(--md-warning, #d97706);
    border-radius: 1px;
    transform: rotate(45deg);
}
.workspace-tab-status.is-error {
    background: var(--md-error, #ba1a1a);
}
.workspace-tab-close {
    position: absolute;
    z-index: 1;
    --tab-close-size: max(24px, calc(24px / var(--app-ui-zoom, 1)));
    right: calc(3px - (var(--tab-close-size) - 24px) / 2);
    top: 50%;
    transform: translateY(-50%);
    display: grid;
    place-items: center;
    width: var(--tab-close-size);
    height: var(--tab-close-size);
    border-radius: var(--or3-tab-close-radius);
    color: var(--md-on-surface-variant);
    opacity: 0.68;
    transition-property: background-color, color, opacity;
    transition-duration: var(--app-motion-duration-fast, 100ms);
    transition-timing-function: var(--app-motion-easing-standard, var(--ease-out));
}
.workspace-tab-close:hover {
    opacity: 1;
    background: color-mix(in srgb, var(--md-on-surface) 9%, transparent);
}
.workspace-tab-close :deep(svg),
:deep(.workspace-tab-new svg) {
    width: 15px;
    height: 15px;
}
.workspace-tab-wrap.is-dragging {
    z-index: 3;
    will-change: transform;
    opacity: 0.82;
    user-select: none;
    cursor: grabbing;
    transition: none;
}
.workspace-tab-drop-indicator {
    position: absolute;
    z-index: 2;
    top: 5px;
    bottom: 5px;
    left: 0;
    width: var(--md-border-width, 2px);
    border-radius: var(--md-border-radius, 2px);
    background: var(--md-primary);
    pointer-events: none;
    opacity: 0;
}
.workspace-tab-bar.is-drag-active .workspace-tab-drop-indicator {
    will-change: transform;
}
:deep(.workspace-tab-new-wrap) {
    flex: none;
    display: inline-flex;
    align-items: center;
    padding-block: var(--or3-tab-overflow-pad);
}
:deep(.workspace-tab-new) {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--or3-workspace-tab-height, 32px);
    height: var(--or3-workspace-tab-height, 32px);
    margin: 0;
    padding: 0;
    border: var(--md-border-width, 1px) solid
        var(--or3-tab-border, var(--md-border-color));
    border-radius: var(--or3-tab-radius);
    background: var(--or3-tab-bg, transparent);
    color: var(--md-on-surface);
    box-shadow: var(--or3-tab-shadow, none);
}
:deep(.workspace-tab-new:hover) {
    background: var(--or3-tab-bg-hover, var(--md-surface-hover));
    box-shadow: var(
        --or3-tab-shadow-hover,
        var(--or3-tab-shadow, none)
    );
}
.workspace-tab-bar-shell--mobile {
    gap: 2px;
    height: 100%;
    overflow: visible;
}
.workspace-tab-bar-shell--mobile::before {
    display: none;
}
.workspace-tab-bar-shell--mobile .workspace-tab-bar {
    height: 100%;
    padding: 0 4px 0 8px;
    gap: 8px;
    overflow-y: visible;
}
.workspace-tab-bar-shell--mobile .workspace-tab-wrap {
    flex: 1 1 auto;
    min-width: min(148px, 62vw);
    max-width: min(72vw, 280px);
    height: 30px;
    overflow: visible;
}
.workspace-tab-bar-shell--mobile .workspace-tab {
    position: relative;
    height: 30px;
    gap: 8px;
    padding: 0 32px 0 12px;
}
.workspace-tab-bar-shell--mobile .workspace-tab-title {
    font-size: 13.5px;
    letter-spacing: -0.01em;
}
.workspace-tab-bar-shell--mobile .workspace-tab-close {
    right: 4px;
    top: 4px;
    width: 22px;
    height: 22px;
    opacity: 0.55;
}
.workspace-tab-bar-shell--mobile .workspace-tab-close:hover,
.workspace-tab-bar-shell--mobile .workspace-tab-close:focus-visible {
    opacity: 1;
}
.workspace-tab-bar-shell--mobile .workspace-tab-close :deep(svg) {
    width: 14px;
    height: 14px;
}
.workspace-tab-bar-shell--mobile :deep(.workspace-tab-new) {
    position: relative;
    width: 28px;
    height: 28px;
    margin-right: 6px;
}
.workspace-tab-bar-shell--mobile :deep(.workspace-tab-new svg) {
    width: 15px;
    height: 15px;
}
.workspace-tab-context {
    position: fixed;
    z-index: 100;
    display: grid;
    min-width: 160px;
    padding: 4px;
    border: var(--md-border-width, 1px) solid var(--md-border-color);
    border-radius: var(--md-border-radius, 0.5rem);
    background: var(--md-surface);
    color: var(--md-on-surface);
    box-shadow: var(
        --or3-tab-menu-shadow,
        var(
            --app-elevation-high,
            0 8px 24px color-mix(in srgb, var(--md-on-surface) 18%, transparent)
        )
    );
}
.workspace-tab-context button {
    min-height: 28px;
    padding: 0 8px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius, 0.375rem));
    color: inherit;
    text-align: left;
    font-size: 13px;
}
.workspace-tab-context button:hover {
    background: var(--md-surface-hover);
}
.workspace-tab-context button:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--md-primary));
    outline-offset: calc(-1 * var(--app-focus-ring-offset, 2px));
    background: var(--md-surface-hover);
}
.workspace-tab-context button:disabled {
    opacity: 0.45;
}
@keyframes workspace-tab-pulse {
    to {
        opacity: 0.35;
    }
}
@media (prefers-reduced-motion: reduce) {
    .workspace-tab,
    .workspace-tab-wrap,
    .workspace-tab-status {
        transition: none;
        animation: none;
    }
}
@media (forced-colors: active) {
    .workspace-tab-wrap.is-active .workspace-tab {
        outline: 2px solid Highlight;
        outline-offset: -2px;
    }
    .workspace-tab-wrap.is-visible:not(.is-active) .workspace-tab {
        text-decoration: underline;
    }
}
</style>
