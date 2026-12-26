<template>
    <div
        id="page-container"
        :style="visualViewportStyle"
        :data-keyboard-open="keyboardOpen || undefined"
        class="resizable-sidebar-layout relative w-full h-dvh [container:app-viewport/size] overflow-hidden bg-(--md-surface) text-(--md-on-surface) flex overflow-x-hidden"
    >
        <!-- On mobile the full-width sidebar covers the chat without a backdrop. -->
        <aside
            id="sidebar"
            ref="sidebarElement"
            data-testid="sidebar"
            :inert="hydrated && !isDesktop && !open"
            :role="mobileDrawerOpen ? 'dialog' : undefined"
            :aria-modal="mobileDrawerOpen ? true : undefined"
            aria-label="Navigation"
            :class="[
                // z-[70] on mobile so the drawer sits above workspace chrome (z-50).
                'resizable-sidebar flex z-40 max-md:z-[70] bg-(--md-surface) text-(--md-on-surface) border-(--md-inverse-surface) flex-col overflow-x-hidden',
                'md:relative md:h-full md:shrink-0 md:border-r-[var(--md-border-width)]',
                side === 'right' ? 'md:border-l md:border-r-0' : '',
                // Mobile overlay responsive classes (static for SSR parity)
                'max-md:absolute max-md:inset-0 max-md:w-full',
                'max-md:transition-transform max-md:duration-200 max-md:ease-out',
                side === 'right' ? 'max-md:right-0' : 'max-md:left-0',
                // The uncontrolled SSR/client state starts closed, so keeping the
                // mobile drawer off-canvas is deterministic before hydration too.
                !open
                    ? [
                          side === 'right'
                              ? 'max-md:translate-x-full'
                              : 'max-md:-translate-x-full',
                          hydrated && !mobileDrawerTransitioning
                              ? 'max-md:invisible max-md:pointer-events-none'
                              : '',
                      ]
                    : // Only cast a shadow while visible so the closed
                      // off-canvas drawer doesn't tint the screen edge.
                      'max-md:shadow-xl',
                mobileDrawerTransitioning ? 'max-md:will-change-transform' : '',
                // Pointer updates are already coalesced to frames. A width
                // transition here would continually trail the user's hand.
                isDragging || isResizeSettling
                    ? 'md:transition-none!'
                    : initialized
                        ? 'md:transition-[width] md:duration-[var(--app-motion-duration-medium,200ms)] md:ease-[var(--app-motion-easing-standard,var(--ease-out))]'
                        : '',
            ]"
            :style="sidebarStyle"
            @keydown="onSidebarKeydown"
            @transitionend.self="onSidebarTransitionEnd"
        >
            <div
                id="sidebar-container-outer"
                class="resizable-sidebar-container h-full flex flex-col max-md:pt-[var(--or3-shell-safe-top)]"
                :class="{ 'sidebar-pending-preferences': !hydrated && storageKey === 'sidebar:width' }"
            >
                <SidebarHeader
                    ref="sidebarHeaderRef"
                    :collapsed="collapsed"
                    :toggle-icon="toggleIcon"
                    :toggle-aria="toggleAria"
                    @toggle="toggleCollapse"
                >
                    <template #sidebar-header>
                        <slot name="sidebar-header" />
                    </template>
                    <template #sidebar-toggle="slotProps">
                        <slot name="sidebar-toggle" v-bind="slotProps" />
                    </template>
                </SidebarHeader>

                <div
                    id="sidebar-container-expanded"
                    :class="[
                        'relative flex-1 min-w-0 min-h-0',
                        collapsed || resizingSidebarBody
                            ? 'overflow-hidden'
                            : 'overflow-auto overscroll-contain',
                    ]"
                >
                    <!-- Collapsed, the expanded content keeps its size but is hidden and
                         inert. display:none would zero every virtual-list row height and
                         force the list to remount all of them on expand. -->
                    <!-- While expanding, the content keeps its final width and is clipped,
                         so text does not re-wrap on every frame of the width transition. -->
                    <div
                        class="sidebar-expanded-body transition-opacity duration-200"
                        :class="collapsed ? 'sidebar-expanded-body--collapsed absolute inset-y-0 start-0' : 'flex-1 h-full'"
                        :style="collapsed || resizingSidebarBody ? { width: `calc(${width}px - var(--sidebar-body-inset, var(--md-border-width, 0px)))` } : undefined"
                        :inert="collapsed"
                    >
                        <slot name="sidebar-expanded">
                            <div class="p-3 space-y-2 text-sm opacity-80">
                                <p>Add your nav here…</p>
                                <ul class="space-y-1">
                                    <li
                                        v-for="i in 10"
                                        :key="i"
                                        class="px-2 py-1 rounded hover:bg-(--md-secondary-container) hover:text-(--md-on-secondary-container) cursor-pointer"
                                    >
                                        Item {{ i }}
                                    </li>
                                </ul>
                            </div>
                        </slot>
                    </div>
                    <Transition name="or3-fade" @before-leave="makeLeavingInert">
                    <div
                        v-if="collapsed"
                        id="sidebar-container-collapsed"
                        class="relative flex-1 h-full"
                    >
                        <slot name="sidebar-collapsed">
                            <div class="p-3 space-y-2 text-sm opacity-80">
                                <p>Add your nav here…</p>
                                <ul class="space-y-1">
                                    <li
                                        v-for="i in 10"
                                        :key="i"
                                        class="px-2 py-1 rounded hover:bg-(--md-secondary-container) hover:text-(--md-on-secondary-container) cursor-pointer"
                                    >
                                        Item {{ i }}
                                    </li>
                                </ul>
                            </div>
                        </slot>
                    </div>
                    </Transition>
                </div>
            </div>

            <!-- Resize handle -->
            <ResizeHandle
                v-show="isDesktop && !collapsed"
                :is-desktop="isDesktop"
                :collapsed="collapsed"
                :side="side"
                :min-width="props.minWidth"
                :max-width="props.maxWidth"
                :computed-width="computedWidth"
                @resize-start="onPointerDown"
                @resize-keydown="onHandleKeydown"
            />
        </aside>

        <!-- Main content -->
        <div
            id="main-content"
            ref="mainElement"
            :inert="mobileDrawerOpen"
            class="resizable-main-content relative z-10 flex-1 h-full min-w-0 flex flex-col"
        >
            <div
                id="main-content-container"
                class="flex-1 overflow-hidden content-bg"
                :style="{
                    '--content-bg-size': props.patternSize + 'px',
                    '--content-bg-opacity': String(props.patternOpacity),
                    '--content-overlay-size': props.overlaySize + 'px',
                    '--content-overlay-opacity': String(props.overlayOpacity),
                }"
            >
                <slot>
                    <div class="p-4 space-y-2 text-sm opacity-80">
                        <p>Put your main content here…</p>
                        <p>
                            Resize the sidebar on desktop by dragging the
                            handle. On mobile, use the Menu button to open/close
                            the overlay.
                        </p>
                    </div>
                </slot>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { disclosureMotionDuration, makeLeavingInert } from '~/utils/motion';
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick, provide, type CSSProperties } from 'vue';
import { useResizeObserver, useEventListener, useMediaQuery } from '@vueuse/core';
import { bindDrawerSwipe } from '~/utils/sidebar/drawer-swipe';
import { standalonePhoneHeight } from '~/utils/standalone-phone-height';
import SidebarHeader from './sidebar/SidebarHeader.vue';
import ResizeHandle from './sidebar/ResizeHandle.vue';
import { useIcon } from '~/composables/useIcon';

type Side = 'left' | 'right';

// Mark <html> as hosting the app shell on SSR and client so CSS zoom applies
// via `html[data-or3-shell]` without root-level `html:has(#page-container)`.
if (typeof useHead === 'function') {
    useHead({
        htmlAttrs: {
            'data-or3-shell': '',
        },
    });
}
onMounted(() => {
    document.documentElement.setAttribute('data-or3-shell', '');
});
onBeforeUnmount(() => {
    if (import.meta.client && !document.getElementById('page-container')) {
        document.documentElement.removeAttribute('data-or3-shell');
    }
});

// Only the software keyboard should replace the shell's normal dvh frame.
const visualViewportStyle = ref<CSSProperties>({});
const keyboardOpen = ref(false);
let viewportFrame: number | undefined;
let panTimer: number | undefined;
onMounted(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const touchScreen = window.matchMedia('(any-pointer: coarse)');
    const primaryTouch = window.matchMedia('(pointer: coarse)');
    const standalone = window.matchMedia('(display-mode: standalone)').matches ||
        (navigator as Navigator & { standalone?: boolean }).standalone === true;
    let restingHeight = 0;
    let layoutWidth = 0;
    let settledTop = 0;
    const update = (panSettled = false) => {
        if (Math.abs(viewport.scale - 1) > 0.01) {
            settledTop = 0;
            keyboardOpen.value = false;
            visualViewportStyle.value = {};
            restingHeight = 0;
            return;
        }
        const widthChanged = layoutWidth !== window.innerWidth;
        layoutWidth = window.innerWidth;
        const active = document.activeElement;
        const editing = active instanceof HTMLElement && active.inputMode !== 'none' && (
            active.isContentEditable ||
            (active instanceof HTMLTextAreaElement && !active.readOnly) ||
            (active instanceof HTMLInputElement && !active.readOnly &&
                /^(text|search|password|email|url|tel|number)$/.test(active.type))
        );
        if (widthChanged) {
            restingHeight = 0;
            settledTop = 0;
        }
        // WebKit can shrink innerHeight as well. Remember the unobscured
        // height on touch-first devices while the same window geometry holds.
        const baseline = Math.max(window.innerHeight, primaryTouch.matches && (editing || keyboardOpen.value) ? restingHeight : 0);
        const wasOpen = keyboardOpen.value;
        const obscured = viewport.height > 0 && baseline - viewport.height > 120;
        // A touch-first software keyboard exists only for a focused field.
        // WebKit reports the larger viewport after its hide animation, so
        // release the frame on blur and let the keyboard slide off the composer.
        keyboardOpen.value = obscured && (editing || !primaryTouch.matches);
        if (!keyboardOpen.value) {
            settledTop = 0;
            if (!obscured) {
                restingHeight = editing && !wasOpen ? Math.max(restingHeight, viewport.height) : viewport.height;
            }
            // Home Screen WebKit can exclude the status bar from both reported
            // heights despite drawing at y=0. Only correct full-width iPhones.
            const height = Math.max(window.innerHeight, viewport.height);
            visualViewportStyle.value = standalone
                ? { '--or3-viewport-height': `${standalonePhoneHeight(height)}px` }
                : {};
            // Safari can leave the layout viewport scrolled after Done or after
            // focusing with a hardware keyboard. Inner scrollers own navigation.
            if (touchScreen.matches && (wasOpen || editing) && (window.scrollX || window.scrollY)) {
                window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
            }
            return;
        }
        // The billing notice is in normal document flow above the shell. A
        // shell stays in that flow while Safari animates the keyboard. A
        // fixed layer would also receive WebKit's compositor translation.
        // Height tracks the keyboard. A pan belongs to the settled viewport:
        // Safari can briefly pair the new height with the previous offset.
        const maxPan = baseline - viewport.height;
        if (settledTop > maxPan) settledTop = 0;
        if (panSettled && viewport.offsetTop >= 0 && viewport.offsetTop <= maxPan) {
            settledTop = viewport.offsetTop;
        }
        const localTop = `calc(${settledTop}px / var(--app-ui-zoom, 1))`;
        const localHeight = `calc(${viewport.height}px / var(--app-ui-zoom, 1))`;
        const frameTop = `max(${localTop}, var(--or3-billing-banner-height, 0px))`;
        visualViewportStyle.value = {
            top: `calc(${frameTop} - var(--or3-billing-banner-height, 0px))`,
            height: `max(1px, calc(${localTop} + ${localHeight} - ${frameTop}))`,
            maxHeight: 'none',
        };
    };
    const queueUpdate = () => {
        if (viewportFrame === undefined) viewportFrame = requestAnimationFrame(() => {
            viewportFrame = undefined;
            update();
            window.clearTimeout(panTimer);
            if (keyboardOpen.value) panTimer = window.setTimeout(() => update(true), 100);
        });
    };
    useEventListener(viewport, ['resize', 'scroll', 'scrollend'], queueUpdate, { passive: true });
    useEventListener(window, ['resize', 'scroll'], queueUpdate, { passive: true });
    // WebKit starts a second, native pan to reveal the caret on focus. The
    // composer already fits the visual viewport. Skip that initial reveal
    // while preserving the editable element, its selection and native focus.
    useEventListener(document, 'focus', event => {
        const field = event.target;
        if (!(field instanceof HTMLElement) || !field.closest('.chat-input-editor') ||
            !touchScreen.matches || !CSS.supports('-webkit-touch-callout', 'none')) return;
        field.classList.add('or3-entering-composer');
        requestAnimationFrame(() => requestAnimationFrame(() => field.classList.remove('or3-entering-composer')));
    }, true);
    useEventListener(document, ['focusin', 'focusout'], queueUpdate);
    useEventListener(touchScreen, 'change', queueUpdate);
    useEventListener(primaryTouch, 'change', queueUpdate);
    // Reading innerWidth here would force a layout inside the mount.
    queueUpdate();
});
onBeforeUnmount(() => {
    if (viewportFrame !== undefined) cancelAnimationFrame(viewportFrame);
    window.clearTimeout(panTimer);
});

const sidebarHeaderRef = ref<ComponentPublicInstance | null>(null);
const topHeaderHeight = ref(48);
provide('topHeaderHeight', topHeaderHeight);

// Observe sidebar header element for height changes using VueUse
const sidebarHeaderElement = computed(
    () => sidebarHeaderRef.value?.$el as HTMLElement | undefined
);
if (import.meta.client) {
    useResizeObserver(sidebarHeaderElement, (entries) => {
        for (const entry of entries) {
            const target = entry.target as HTMLElement;
            topHeaderHeight.value =
                target.offsetHeight || entry.contentRect.height;
        }
    });
}

const props = defineProps({
    modelValue: { type: Boolean, default: undefined },
    defaultOpen: { type: Boolean, default: true },
    initialCollapsed: { type: Boolean, default: false },
    side: { type: String as () => Side, default: 'left' },
    minWidth: { type: Number, default: 320 },
    maxWidth: { type: Number, default: 480 },
    defaultWidth: { type: Number, default: 280 },
    collapsedWidth: { type: Number, default: 56 },
    storageKey: { type: String, default: 'sidebar:width' },
    // Visual tuning for content pattern
    patternOpacity: { type: Number, default: 0.05 }, // 0..1
    patternSize: { type: Number, default: 150 }, // px
    // Overlay pattern (renders above the base pattern)
    overlayOpacity: { type: Number, default: 0.05 },
    overlaySize: { type: Number, default: 120 },
    // Sidebar repeating background
    sidebarPatternOpacity: { type: Number, default: 0.09 },
    sidebarPatternSize: { type: Number, default: 240 },
});
const emit = defineEmits<{
    (e: 'update:modelValue', v: boolean): void;
    (e: 'resize', width: number): void;
}>();

// helper
const clamp = (w: number) =>
    Math.min(props.maxWidth, Math.max(props.minWidth, w));

// open state: force closed initially for SSR/client parity, then open after mount if rules say so
const openState = ref<boolean>(false);
const open = computed({
    get: () =>
        props.modelValue === undefined ? openState.value : props.modelValue,
    set: (v) => {
        if (props.modelValue === undefined) openState.value = v;
        emit('update:modelValue', v);
    },
});

// Collapse changes the rendered width; the expanded width remains intact.
const collapsed = ref(props.initialCollapsed);

// width state with persistence (clamp to avoid SSR/client mismatch if default < minWidth)
const width = ref<number>(
    Math.min(props.maxWidth, Math.max(props.minWidth, props.defaultWidth))
);
const computedWidth = computed(() =>
    collapsed.value ? props.collapsedWidth : width.value
);

// The early head script supplies only geometry. Vue's SSR/client markup stays
// identical until mount restores the same preferences into reactive state.
const sidebarStyle = computed(() => ({
    '--sidebar-width': !hydrated.value && props.storageKey === 'sidebar:width'
        ? `var(--or3-sidebar-boot-width, ${computedWidth.value}px)`
        : `${computedWidth.value}px`,
    '--sidebar-rep-size': `${props.sidebarPatternSize}px`,
    '--sidebar-rep-opacity': String(props.sidebarPatternOpacity),
}));

// Do NOT restore from localStorage before hydration to keep SSR/client markup identical

// responsive: assume mobile on SSR; determine real value on client
// Use useMediaQuery for reactive responsive state
const isDesktop = useMediaQuery('(min-width: 768px)');
// The drawer retains its page after first opening; desktop navigation is eager.
provide('or3:sidebar-visible', computed(() => isDesktop.value || open.value));

// CLS fix: Start with transitions DISABLED to prevent animated width changes during initial render
// After first paint, enable transitions for smooth user interactions
const initialized = ref(false);
const hydrated = ref(false);
const sidebarElement = ref<HTMLElement | null>(null);
const mainElement = ref<HTMLElement | null>(null);

// A saved desktop width must reserve space before application bundles download.
// Keep this bootstrap local to the default app shell; custom storage keys retain
// their existing mount-time restoration. No preference is sent to the server.
if (import.meta.server && props.storageKey === 'sidebar:width') {
    const defaults = JSON.stringify({
        width: width.value,
        min: props.minWidth,
        max: props.maxWidth,
        collapsed: props.initialCollapsed,
        collapsedWidth: props.collapsedWidth,
    });
    useHead({ script: [{
        key: 'or3-sidebar-layout',
        tagPriority: -20,
        innerHTML: `(()=>{try{
            const d=${defaults};
            const saved=parseInt(localStorage.getItem('sidebar:width')||'',10);
            const width=Number.isFinite(saved)?Math.min(d.max,Math.max(d.min,saved)):d.width;
            const choice=localStorage.getItem('sidebar:width:collapsed');
            const collapsed=choice===null?d.collapsed:choice==='true';
            const style=document.documentElement.style;
            style.setProperty('--or3-sidebar-boot-width',(collapsed?d.collapsedWidth:width)+'px');
            if(collapsed!==d.collapsed)style.setProperty('--or3-sidebar-boot-visibility','hidden');
        }catch{}})();`,
    }] });
}

const mobileDrawerOpen = computed(() => hydrated.value && !isDesktop.value && open.value);
const mobileDrawerTransitioning = ref(false);
let mobileDrawerTransitionTimer: ReturnType<typeof setTimeout> | undefined;
let drawerFocusMoveFrame: number | undefined;
let drawerTrigger: HTMLElement | null = null;

function onSidebarTransitionEnd(event: TransitionEvent): void {
    if (event.propertyName === 'translate' || event.propertyName === 'transform') {
        clearTimeout(mobileDrawerTransitionTimer);
        mobileDrawerTransitioning.value = false;
    }
}

// Drawer focus moves keep keyboard users oriented. After a tap, Safari would
// otherwise draw a focus ring on the control that receives scripted focus.
let pointerInput = false;
useEventListener('pointerdown', () => { pointerInput = true; }, { capture: true, passive: true });
useEventListener('keydown', () => { pointerInput = false; }, { capture: true });
function moveDrawerFocus(element: HTMLElement | null | undefined): void {
    element?.focus({ preventScroll: true, focusVisible: !pointerInput } as FocusOptions);
}

const DRAWER_FOCUSABLE_SELECTOR = 'a[href], button, input, textarea, select, [tabindex]';

function isDrawerFocusable(element: HTMLElement): boolean {
    return (
        element.tabIndex >= 0 &&
        !element.matches(':disabled') &&
        !element.closest('[inert]') &&
        element.getClientRects().length > 0
    );
}

function findFirstDrawerFocusable(): HTMLElement | null {
    const root = sidebarElement.value;
    if (!root) return null;
    for (const element of root.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE_SELECTOR)) {
        if (isDrawerFocusable(element)) return element;
    }
    return null;
}

function drawerFocusableElements(): HTMLElement[] {
    return Array.from(sidebarElement.value?.querySelectorAll<HTMLElement>(
        DRAWER_FOCUSABLE_SELECTOR
    ) ?? []).filter(isDrawerFocusable);
}

let drawerFocusFrame: number | undefined;
function revealDrawerFocusAfterLayout(): void {
    if (!mobileDrawerOpen.value) return;
    if (drawerFocusFrame !== undefined) cancelAnimationFrame(drawerFocusFrame);
    // Viewport resize and virtual-row measurement can both follow focus.
    // Wait for their layout/anchor updates before revealing the current control.
    drawerFocusFrame = requestAnimationFrame(() => {
        drawerFocusFrame = requestAnimationFrame(() => {
            drawerFocusFrame = undefined;
            const active = document.activeElement;
            if (mobileDrawerOpen.value && active instanceof HTMLElement &&
                sidebarElement.value?.contains(active)) {
                active.scrollIntoView({ block: 'center', inline: 'nearest' });
            }
        });
    });
}
useResizeObserver(sidebarElement, revealDrawerFocusAfterLayout);
onBeforeUnmount(() => {
    if (drawerFocusFrame !== undefined) cancelAnimationFrame(drawerFocusFrame);
    if (drawerFocusMoveFrame !== undefined) cancelAnimationFrame(drawerFocusMoveFrame);
    clearTimeout(mobileDrawerTransitionTimer);
});

function onSidebarKeydown(event: KeyboardEvent): void {
    if (!mobileDrawerOpen.value) return;
    if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
    } else if (event.key === 'Tab' && !event.defaultPrevented) {
        const focusable = drawerFocusableElements();
        event.preventDefault();
        if (focusable.length) {
            // Safari can omit buttons from its native Tab order. Advance
            // explicitly so every drawer control is reachable in all browsers.
            const current = focusable.findIndex((element) => element === document.activeElement);
            const next = current < 0
                ? event.shiftKey ? focusable.length - 1 : 0
                : (current + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
            focusable[next]?.focus();
            revealDrawerFocusAfterLayout();
        }
    }
}

watch(() => mobileDrawerOpen.value && props.side === 'left' && sidebarElement.value, (drawer, _, cleanup) => {
    if (drawer) cleanup(bindDrawerSwipe(drawer, close));
});

watch(mobileDrawerOpen, async (isOpen) => {
    clearTimeout(mobileDrawerTransitionTimer);
    if (drawerFocusMoveFrame !== undefined) {
        cancelAnimationFrame(drawerFocusMoveFrame);
        drawerFocusMoveFrame = undefined;
    }
    const duration = initialized.value ? disclosureMotionDuration() : 0;
    mobileDrawerTransitioning.value = duration > 0;
    if (duration > 0) {
        mobileDrawerTransitionTimer = setTimeout(() => {
            mobileDrawerTransitioning.value = false;
        }, duration + 60);
    }
    if (isOpen) {
        // Safari does not focus a button on pointer activation. Prefer the
        // navigation trigger so dismissal still returns to a usable control.
        drawerTrigger = mainElement.value?.querySelector<HTMLElement>(
            'button[aria-label="Open sidebar"]'
        ) ?? document.activeElement as HTMLElement | null;
    }
    await nextTick();
    if (isOpen !== mobileDrawerOpen.value) return;
    // Move focus after the drawer and main content have updated their inert
    // state. Keep the visibility reads out of the open and close updates.
    drawerFocusMoveFrame = requestAnimationFrame(() => {
        drawerFocusMoveFrame = undefined;
        if (isOpen) {
            // Search may already have focus while the drawer slides in.
            // Moving it to the first button would dismiss the keyboard.
            if (sidebarElement.value?.contains(document.activeElement)) return;
            moveDrawerFocus(findFirstDrawerFocusable());
        } else {
            if (drawerTrigger?.isConnected && drawerTrigger.getClientRects().length) {
                moveDrawerFocus(drawerTrigger);
            }
            drawerTrigger = null;
        }
    });
});

watch(isDesktop, async (desktop, wasDesktop) => {
    if (desktop || !wasDesktop) return;
    const sidebarHadFocus = sidebarElement.value?.contains(document.activeElement);
    close();
    await nextTick();
    if (sidebarHadFocus) {
        moveDrawerFocus(mainElement.value?.querySelector<HTMLElement>('button[aria-label="Open sidebar"]'));
    }
});

onMounted(() => {
    hydrated.value = true;
    // Open if defaultOpen & desktop
    if (props.defaultOpen && isDesktop.value) {
        openState.value = true;
    }
    collapsed.value = props.initialCollapsed;
    // Restore persisted width and sidebar choice after hydration.
    try {
        const savedCollapsed = localStorage.getItem(`${props.storageKey}:collapsed`);
        collapsed.value = savedCollapsed === null ? props.initialCollapsed : savedCollapsed === 'true';
        const saved = localStorage.getItem(props.storageKey);
        const savedWidth = saved ? parseInt(saved, 10) : NaN;
        if (Number.isFinite(savedWidth)) width.value = clamp(savedWidth);
    } catch {}
    // Reactive styles take over in the same patch as the restored content.
    // Remove the document-owned bootstrap variables only after that patch.
    if (props.storageKey === 'sidebar:width') void nextTick(() => {
        document.documentElement.style.removeProperty('--or3-sidebar-boot-width');
        document.documentElement.style.removeProperty('--or3-sidebar-boot-visibility');
    });
    // Enable transitions after a delay to allow initial layout to settle
    // Use double rAF to ensure layout is fully painted before transitions activate
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            initialized.value = true;
        });
    });
});

watch(collapsed, value => {
    try { localStorage.setItem(`${props.storageKey}:collapsed`, String(value)); } catch { /* Browser preferences are optional. */ }
});

watch(width, (w) => {
    try {
        localStorage.setItem(props.storageKey, String(w));
    } catch {}
    emit('resize', w);
});

function toggle() {
    open.value = !open.value;
}
function close() {
    open.value = false;
}
function toggleCollapse() {
    // On mobile, treat the collapse toggle as a full close of the overlay
    if (!isDesktop.value) {
        open.value = false;
        return;
    }
    collapsed.value = !collapsed.value;
}

// Keep text at its expanded width until the sidebar finishes clipping it.
const resizingSidebarBody = ref(false);
let sidebarBodyTimer: ReturnType<typeof setTimeout> | undefined;
watch(collapsed, () => {
    clearTimeout(sidebarBodyTimer);
    const duration = isDesktop.value && initialized.value ? disclosureMotionDuration() : 0;
    resizingSidebarBody.value = duration > 0;
    if (duration) sidebarBodyTimer = setTimeout(() => { resizingSidebarBody.value = false; }, duration + 34);
});
onBeforeUnmount(() => clearTimeout(sidebarBodyTimer));

// Resize logic (desktop only)
const isDragging = ref(false);
const isResizeSettling = ref(false);
let startX = 0;
let startWidth = 0;
let dragScale = 1;
let pendingWidthUpdate: number | null = null;
let widthRafId: number | null = null;
let resizeEndRafId: number | null = null;

function applyPendingWidth() {
    if (pendingWidthUpdate === null) return;
    width.value = pendingWidthUpdate;
    pendingWidthUpdate = null;
}

function cancelWidthRaf() {
    if (widthRafId === null) return;
    cancelAnimationFrame(widthRafId);
    widthRafId = null;
}

function scheduleWidthUpdate(value: number) {
    pendingWidthUpdate = value;
    if (widthRafId !== null) return;
    widthRafId = requestAnimationFrame(() => {
        widthRafId = null;
        applyPendingWidth();
    });
}

function flushWidthUpdates() {
    cancelWidthRaf();
    applyPendingWidth();
}

function cancelResizeEndFrame() {
    if (resizeEndRafId === null) return;
    cancelAnimationFrame(resizeEndRafId);
    resizeEndRafId = null;
}

onBeforeUnmount(() => {
    cancelWidthRaf();
    cancelResizeEndFrame();
    pendingWidthUpdate = null;
});

function onPointerMove(e: PointerEvent) {
    if (!isDragging.value) return;
    const dx = (e.clientX - startX) / dragScale;
    const delta = props.side === 'right' ? -dx : dx;
    // Width preferences are stored/restored in whole logical CSS pixels.
    scheduleWidthUpdate(clamp(Math.round(startWidth + delta)));
}

function onPointerUp() {
    const hadPendingWidth = pendingWidthUpdate !== null;
    flushWidthUpdates();
    isDragging.value = false;
    if (hadPendingWidth) {
        // Paint the final coalesced width with transitions still disabled. If
        // restored in this same task, CSS would animate the last pointer step.
        isResizeSettling.value = true;
        cancelResizeEndFrame();
        resizeEndRafId = requestAnimationFrame(() => {
            resizeEndRafId = requestAnimationFrame(() => {
                resizeEndRafId = null;
                isResizeSettling.value = false;
            });
        });
    }
}

// Use VueUse's useEventListener for pointermove/pointerup during drag
// These only activate when isDragging is true
useEventListener(
    () => (isDragging.value ? window : null),
    'pointermove',
    onPointerMove
);
useEventListener(
    () => (isDragging.value ? window : null),
    ['pointerup', 'pointercancel'],
    onPointerUp
);

function onPointerDown(e: PointerEvent) {
    if (!isDesktop.value || collapsed.value) return;
    cancelResizeEndFrame();
    isResizeSettling.value = false;
    flushWidthUpdates();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    startX = e.clientX;
    startWidth = width.value;
    // Pointer coordinates are screen pixels; the shell can have CSS zoom.
    // Measure that conversion once per drag, outside the pointermove hot path.
    const element = sidebarElement.value;
    const logicalWidth = element ? parseFloat(getComputedStyle(element).width) : 0;
    const renderedWidth = element?.getBoundingClientRect().width ?? 0;
    dragScale = logicalWidth > 0 && renderedWidth > 0 ? renderedWidth / logicalWidth : 1;
    isDragging.value = true;
}

// Keyboard a11y for the resize handle
function onHandleKeydown(e: KeyboardEvent) {
    if (!isDesktop.value || collapsed.value) return;
    const step = e.shiftKey ? 32 : 16;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        // reverse on right side
        const signed = props.side === 'right' ? -dir : dir;
        width.value = clamp(width.value + signed * step);
    } else if (e.key === 'Home') {
        e.preventDefault();
        width.value = props.minWidth;
    } else if (e.key === 'End') {
        e.preventDefault();
        width.value = props.maxWidth;
    } else if (e.key === 'PageUp') {
        e.preventDefault();
        const big = step * 2;
        const signed = props.side === 'right' ? -1 : 1;
        width.value = clamp(width.value + signed * big);
    } else if (e.key === 'PageDown') {
        e.preventDefault();
        const big = step * 2;
        const signed = props.side === 'right' ? 1 : -1;
        width.value = clamp(width.value - signed * big);
    }
}

// expose minimal API if needed
function openSidebar() {
    open.value = true;
}
function expand() {
    // Ensure sidebar is open (mobile) and uncollapsed (desktop)
    open.value = true;
    collapsed.value = false;
}
defineExpose({
    toggle,
    close,
    openSidebar,
    expand,
    isCollapsed: collapsed,
    isOpen: open,
});

const side = computed<Side>(() => (props.side === 'right' ? 'right' : 'left'));

// Pre-resolve icons to ensure reactivity tracks the registry updates correctly
const iconToggleLeft = useIcon('shell.sidebar.toggle.left');
const iconToggleRight = useIcon('shell.sidebar.toggle.right');

// Icon and aria label for collapse/expand button
const toggleIcon = computed(() => {
    // When collapsed, show the icon that suggests expanding back toward content area
    if (collapsed.value) {
        return side.value === 'right'
            ? iconToggleLeft.value
            : iconToggleRight.value;
    }
    // When expanded, show icon pointing into the sidebar to collapse it
    return side.value === 'right'
        ? iconToggleRight.value
        : iconToggleLeft.value;
});
const toggleAria = computed(() =>
    collapsed.value ? 'Expand sidebar' : 'Collapse sidebar'
);
</script>

<style scoped>
@media (any-pointer: coarse) {
    :global(.or3-entering-composer) { opacity: 0; }
    .resizable-sidebar-layout {
        padding-inline: env(safe-area-inset-left) env(safe-area-inset-right);
    }
}

.sidebar-pending-preferences {
    visibility: var(--or3-sidebar-boot-visibility, visible);
}

.resizable-sidebar {
    width: 100%;
    max-width: calc(100dvw / var(--app-ui-zoom, 1));
}

@media (width < 768px) {
    #sidebar {
        contain: layout style;
    }

    #sidebar :deep(:is(button, a[href], input, textarea, select, [role='button'])) {
        touch-action: manipulation;
    }
}

@media (min-width: 768px) {
    .resizable-sidebar {
        width: var(--sidebar-width);
        max-width: none;
    }
}

/* Expanded landscape Safari chrome and its keyboard can leave a tiny viewport.
   Give that space to text entry; normal navigation returns when it grows. */
@container app-viewport (height < 140px) {
    #page-container :deep(.workspace-chrome),
    #page-container :deep(.workspace-chrome-placeholder),
    #page-container :deep(#top-header) {
        display: none !important;
    }

    #page-container :deep(.pane-container) {
        padding-top: 0 !important;
    }

    #page-container[data-keyboard-open] :deep(.chat-input-wrapper),
    #page-container[data-keyboard-open] :deep(.chat-inner-input-container) {
        min-height: 0 !important;
        padding-bottom: 0 !important;
    }

    #page-container :deep(.chat-input) {
        margin-bottom: 0 !important;
    }
}

/* Optional: could add extra visual flair for the resize handle here */
.content-bg {
    position: relative;
    /* Base matches sidebar/header */
    background-color: var(
        --app-content-bg-1-color,
        var(--md-surface-container-low)
    );
}
/* Sidebar background size support */
:root {
    /* fallback value if not set */
    --app-sidebar-bg-1-size: 240px;
}
.dark .content-bg {
    background-color: var(
        --app-content-bg-1-color,
        var(--md-surface-container-low)
    );
}

.content-bg::before {
    content: '';
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image: var(--app-content-bg-1, none);
    background-repeat: var(
        --app-content-bg-1-repeat,
        var(--app-content-bg-repeat, repeat)
    );
    background-position: top left;
    /* Default variables; can be overridden via inline style */
    --content-bg-size: var(--app-content-bg-1-size, 150px);
    --content-bg-opacity: 0.08; /* legacy component var (fallback) */
    background-size: var(--content-bg-size);
    opacity: var(--app-content-bg-1-opacity, var(--content-bg-opacity));
    z-index: 0;
    /* Keep transparent so base element's background-color always visible/tint */
    background-color: transparent;
}

/* Ensure the real content sits above the pattern */
.content-bg > * {
    position: relative;
    z-index: 1;
}

/* Overlay layer above base pattern but below content */
.content-bg::after {
    content: '';
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image: var(--app-content-bg-2, none);
    background-repeat: var(
        --app-content-bg-2-repeat,
        var(--app-content-bg-repeat, repeat)
    );
    background-position: top left;
    --content-overlay-size: var(--app-content-bg-2-size, 380px);
    --content-overlay-opacity: 0.125; /* legacy component var (fallback) */
    background-size: var(--content-overlay-size);
    opacity: var(--app-content-bg-2-opacity, var(--content-overlay-opacity));
    z-index: 0;
    background-color: var(--app-content-bg-2-color, transparent);
}

/* Hardcoded header pattern repeating horizontally */
.header-pattern {
    background-color: var(--md-surface-variant);
    background-image: var(--app-header-gradient, none);
    background-repeat: repeat-x;
    background-position: left center;
    background-size: auto 100%;
}

/* Sidebar repeating background layer */
aside::before {
    content: '';
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image: var(--app-sidebar-bg-1, none);
    background-repeat: var(--app-sidebar-bg-1-repeat, repeat);
    background-position: top left;
    background-size: var(--sidebar-rep-size) var(--sidebar-rep-size);
    opacity: var(--app-sidebar-bg-1-opacity, var(--sidebar-rep-opacity));
    z-index: 0;
    background-color: var(--app-sidebar-bg-color, var(--md-surface-variant));
    /* One value: the layer size is `cover`, `contain`, or a length, and
       `cover cover` is invalid (the image then renders at its natural size). */
    background-size: var(--app-sidebar-bg-1-size, 240px);
}

aside {
    background-color: var(
        --app-sidebar-bg-color,
        var(--md-surface-container-lowest)
    );
}
.dark aside {
    background-color: var(
        --app-sidebar-bg-color,
        var(--md-surface-container-low)
    );
}

/* Ensure sidebar children render above the pattern, but keep handle on top */
aside > *:not(.resize-handle-layer) {
    position: relative;
    z-index: 1;
}
.sidebar-expanded-body--collapsed {
    opacity: 0;
}

#sidebar-container-collapsed.or3-fade-leave-active {
    position: absolute;
    inset: 0;
    width: v-bind('props.collapsedWidth + "px"');
    pointer-events: none;
}
</style>
