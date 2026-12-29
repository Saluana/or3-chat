<template>
    <nav
        id="mobile-bottom-nav"
        class="mobile-bottom-nav-root shrink-0 w-full flex items-stretch gap-1 px-2 pt-1.5 border-t-[length:var(--md-border-width-subtle,var(--md-border-width,1px))] border-t-[color:var(--md-border-color)] bg-[var(--md-surface)]"
        aria-label="Sidebar navigation"
    >
        <!-- Home -->
        <button
            v-if="showHomePage"
            v-bind="
                activePageId === DEFAULT_PAGE_ID
                    ? homeButtonActiveProps
                    : homeButtonProps
            "
            id="mobile-nav-home"
            type="button"
            :aria-pressed="activePageId === DEFAULT_PAGE_ID"
            aria-label="Home"
            @click="() => handlePageSelect(DEFAULT_PAGE_ID)"
        >
            <UIcon :name="iconPageHome" class="mobile-nav-icon" />
            <span class="mobile-nav-label">Home</span>
        </button>

        <!-- Search -->
        <button
            v-bind="searchButtonProps"
            id="mobile-nav-search"
            type="button"
            aria-label="Search everything"
            @click="emit('focus-search')"
        >
            <UIcon :name="iconSearch" class="mobile-nav-icon" />
            <span class="mobile-nav-label">Search</span>
        </button>

        <!-- Create (center, prominent) -->
        <UPopover
            v-model:open="createOpen"
            :reference="createFab ?? undefined"
            :content="{ side: 'top', align: 'center', sideOffset: 5 }"
            :arrow="{ width: 14, height: 7, rounded: false }"
            :ui="{ arrow: 'mobile-nav-create-arrow stroke-[var(--md-border-color)]' }"
        >
            <button
                v-bind="createButtonProps"
                id="mobile-nav-create"
                type="button"
                aria-label="Create"
                :aria-expanded="createOpen"
            >
                <span ref="createFab" class="mobile-nav-create-fab">
                    <UIcon :name="iconPlus" class="w-[22px] h-[22px]" />
                </span>
                <span class="mobile-nav-label">Create</span>
            </button>
            <template #content>
                <div
                    class="or3-action-menu mobile-nav-menu flex flex-col p-1 min-w-[190px] max-w-[min(18rem,calc(100vw-2rem))]"
                >
                    <button
                        v-bind="createItemProps"
                        id="mobile-nav-create-chat"
                        type="button"
                        aria-label="New chat"
                        @click="onCreate('chat')"
                    >
                        <UIcon
                            :name="iconNewChat"
                            class="mobile-nav-menu-icon"
                        />
                        <span>{{ connectedAgents.length ? 'Chat' : 'New chat' }}</span>
                    </button>
                    <AgentCreateItem
                        compact
                        :item-props="createAgentProps"
                        @select="onCreateAgent"
                        @choose="chooseAgent"
                    />
                    <button
                        v-if="documentsEnabled"
                        v-bind="createItemProps"
                        id="mobile-nav-create-document"
                        type="button"
                        aria-label="New document"
                        @click="onCreate('document')"
                    >
                        <UIcon
                            :name="iconNewNote"
                            class="mobile-nav-menu-icon"
                        />
                        <span>{{ connectedAgents.length ? 'Document' : 'New document' }}</span>
                    </button>
                    <button
                        v-bind="createItemProps"
                        id="mobile-nav-create-project"
                        type="button"
                        aria-label="New project"
                        @click="onCreate('project')"
                    >
                        <UIcon
                            :name="iconNewFolder"
                            class="mobile-nav-menu-icon"
                        />
                        <span>{{ connectedAgents.length ? 'Project' : 'New project' }}</span>
                    </button>
                </div>
            </template>
        </UPopover>
        <AgentPicker v-model:open="agentsOpen" mobile @select="onCreateAgent" />

        <button
            v-if="libraryPage"
            v-bind="activePageId === LIBRARY_PAGE_ID ? homeButtonActiveProps : homeButtonProps"
            id="mobile-nav-plugins"
            type="button"
            :aria-pressed="activePageId === LIBRARY_PAGE_ID"
            aria-label="Plugins"
            @pointerenter="prefetchSidebarPage(LIBRARY_PAGE_ID)"
            @focus="prefetchSidebarPage(LIBRARY_PAGE_ID)"
            @pointerdown="prefetchSidebarPage(LIBRARY_PAGE_ID)"
            @click="handlePageSelect(LIBRARY_PAGE_ID)"
        >
            <UIcon :name="libraryPage.icon || iconPageDefault" class="mobile-nav-icon" />
            <span class="mobile-nav-label">Plugins</span>
        </button>

        <!-- More (overflow pages, account, info, mode) -->
        <button
            v-bind="moreButtonProps"
            id="mobile-nav-more"
            type="button"
            aria-label="More options"
            :aria-expanded="moreOpen"
            :aria-controls="moreOpen ? 'mobile-nav-more-sheet' : undefined"
            @click="moreOpen = true"
        >
            <UIcon :name="iconMore" class="mobile-nav-icon" />
            <span class="mobile-nav-label">More</span>
        </button>

        <UModal
            :open="moreOpen"
            fullscreen
            :title="infoOpen ? 'About OR3' : 'More'"
            description="Manage your workspace and account."
            :content="moreDialogContent"
            :transition="false"
            :overlay="false"
            :ui="{ content: 'more-sheet-dialog bg-transparent! border-0! ring-0! p-0! divide-y-0! z-[80]!' }"
            @update:open="(open: boolean) => (open ? (moreOpen = true) : closeMore())"
        >
            <template #content>
                <!-- The modal's own transition is off: the sheet slides itself
                     in here, and every dismissal slides it out via dismissSheet. -->
                <Transition name="more-sheet" appear :duration="200">
                <div
                    v-if="moreOpen"
                    class="more-sheet-root"
                    :class="{ 'is-dragging': isDragging }"
                >
                    <button
                        type="button"
                        class="more-sheet-backdrop"
                        aria-label="Close more menu"
                        :style="backdropStyle"
                        @click="closeMore"
                    />
                    <div
                        id="mobile-nav-more-sheet"
                        ref="sheetPanelRef"
                        class="more-sheet-panel"
                        :class="{
                            'more-sheet-panel--dragging': isDragging,
                        }"
                        :style="panelStyle"
                    >
                        <div
                            class="more-sheet-handle-hit"
                            v-bind="sheetHandleProps"
                        >
                            <div class="more-sheet-handle" aria-hidden="true" />
                        </div>

                        <header
                            class="more-sheet-header"
                            v-bind="sheetHandleProps"
                        >
                            <template v-if="!infoOpen">
                                <h2
                                    id="mobile-more-title"
                                    class="more-sheet-title"
                                >
                                    More
                                </h2>
                                <p
                                    id="mobile-more-description"
                                    class="more-sheet-description"
                                >
                                    Manage your workspace and account.
                                </p>
                            </template>
                            <template v-else>
                                <button
                                    type="button"
                                    class="more-sheet-back"
                                    aria-label="Back to More"
                                    @click.stop="infoOpen = false"
                                    @pointerdown.stop
                                >
                                    <UIcon
                                        :name="iconChevronLeft"
                                        class="h-4 w-4"
                                    />
                                    Back
                                </button>
                                <h2
                                    id="mobile-more-info-title"
                                    class="more-sheet-title"
                                >
                                    Info
                                </h2>
                                <p
                                    id="mobile-more-info-desc"
                                    class="more-sheet-description"
                                >
                                    OpenRouter account shortcuts.
                                </p>
                            </template>
                        </header>

                    <div class="more-sheet-body mobile-nav-more-panel">
                        <div
                            v-if="!infoOpen"
                            class="mobile-nav-more-sheet"
                        >
                            <section
                                v-if="filesPage || dashboardEnabled"
                                class="more-section"
                            >
                                <p class="more-section-label">Workspace</p>
                                <div class="more-tile-grid" :class="{ 'more-tile-grid--single': !filesPage || !dashboardEnabled }">
                                    <button
                                        v-if="filesPage"
                                        id="mobile-nav-page-sidebar-files"
                                        type="button"
                                        class="more-tile more-tile--accent-primary"
                                        aria-label="Files"
                                        @touchstart.passive="selectMoreTouch.onTouchstart"
                                        @touchmove.passive="selectMoreTouch.onTouchmove"
                                        @touchcancel="selectMoreTouch.onTouchcancel"
                                        @touchend="selectMoreTouch.onTouchend($event, filesPage.id)"
                                        @pointerenter="prefetchSidebarPage(filesPage.id)"
                                        @focus="prefetchSidebarPage(filesPage.id)"
                                        @pointerdown="prefetchSidebarPage(filesPage.id)"
                                        @click="onMorePageSelect(filesPage.id)"
                                    >
                                        <span class="more-tile-icon" aria-hidden="true">
                                            <AppIcon :image="filesPage.image" :icon="filesPage.icon || iconPageDefault" />
                                        </span>
                                        <span class="more-tile-label">Files</span>
                                    </button>
                                    <button
                                        v-if="dashboardEnabled"
                                        id="mobile-nav-dashboard"
                                        type="button"
                                        class="more-tile more-tile--accent-secondary"
                                        @click="onToggleDashboard"
                                    >
                                        <span class="more-tile-icon" aria-hidden="true">
                                            <UIcon :name="iconDashboard" />
                                        </span>
                                        <span class="more-tile-label">Dashboard</span>
                                    </button>
                                </div>
                            </section>

                            <section class="more-section">
                                <p class="more-section-label">Account</p>
                                <div class="more-list">
                                    <button
                                        v-if="showConnectRow"
                                        type="button"
                                        class="more-row"
                                        :aria-label="connectAriaLabel"
                                        :disabled="connectManaged"
                                        @click="onConnectClick"
                                    >
                                        <span
                                            class="more-row-icon more-row-icon--connect"
                                            aria-hidden="true"
                                        >
                                            <svg
                                                viewBox="0 0 512 512"
                                                xmlns="http://www.w3.org/2000/svg"
                                                fill="currentColor"
                                                stroke="currentColor"
                                            >
                                                <g>
                                                    <path
                                                        d="M3 248.945C18 248.945 76 236 106 219C136 202 136 202 198 158C276.497 102.293 332 120.945 423 120.945"
                                                        stroke-width="90"
                                                    />
                                                    <path
                                                        d="M511 121.5L357.25 210.268L357.25 32.7324L511 121.5Z"
                                                    />
                                                    <path
                                                        d="M0 249C15 249 73 261.945 103 278.945C133 295.945 133 295.945 195 339.945C273.497 395.652 329 377 420 377"
                                                        stroke-width="90"
                                                    />
                                                    <path
                                                        d="M508 376.445L354.25 287.678L354.25 465.213L508 376.445Z"
                                                    />
                                                </g>
                                            </svg>
                                        </span>
                                        <span class="more-row-copy">
                                            <span class="more-row-label">{{
                                                connectLabel
                                            }}</span>
                                            <span class="more-row-desc">{{
                                                connectDescription
                                            }}</span>
                                        </span>
                                        <UIcon
                                            :name="iconChevron"
                                            class="more-row-chevron"
                                            aria-hidden="true"
                                        />
                                    </button>

                                    <!--
                                      display:contents so Account .more-row is a
                                      direct flex child of .more-list.
                                      layout prop is required — provide/inject can
                                      miss across provider package Vue copies.
                                    -->
                                    <div v-if="isSsrAuthEnabled" class="mobile-nav-more-auth">
                                        <component
                                            v-if="accountReady"
                                            :is="authUiOnlyComponent"
                                            layout="more-sheet"
                                        />
                                    </div>

                                    <component
                                        :is="DesktopAccountItem"
                                        v-if="!isSsrAuthEnabled && DesktopAccountItem"
                                        class="more-row justify-start"
                                        @click="closeMore"
                                    />
                                    <button
                                        v-if="!isSsrAuthEnabled"
                                        id="mobile-nav-info"
                                        type="button"
                                        class="more-row"
                                        aria-label="My Info"
                                        @click="infoOpen = true"
                                    >
                                        <span
                                            class="more-row-icon more-row-icon--info"
                                            aria-hidden="true"
                                        >
                                            <UIcon :name="iconUser" />
                                        </span>
                                        <span class="more-row-copy">
                                            <span class="more-row-label"
                                                >Info</span
                                            >
                                            <span class="more-row-desc"
                                                >Activity and credits</span
                                            >
                                        </span>
                                        <UIcon
                                            :name="iconChevron"
                                            class="more-row-chevron"
                                            aria-hidden="true"
                                        />
                                    </button>
                                </div>
                            </section>
                        </div>

                        <div v-else class="more-list more-list--nested">
                            <button
                                type="button"
                                class="more-row"
                                @click="navigateToActivity"
                            >
                                <span class="more-row-icon" aria-hidden="true">
                                    <UIcon :name="iconActivity" />
                                </span>
                                <span class="more-row-copy">
                                    <span class="more-row-label">Activity</span>
                                    <span class="more-row-desc"
                                        >Usage and request history</span
                                    >
                                </span>
                                <UIcon
                                    :name="iconChevron"
                                    class="more-row-chevron"
                                    aria-hidden="true"
                                />
                            </button>
                            <button
                                type="button"
                                class="more-row"
                                @click="navigateToCredits"
                            >
                                <span class="more-row-icon" aria-hidden="true">
                                    <UIcon :name="iconCredits" />
                                </span>
                                <span class="more-row-copy">
                                    <span class="more-row-label">Credits</span>
                                    <span class="more-row-desc"
                                        >Billing and balance</span
                                    >
                                </span>
                                <UIcon
                                    :name="iconChevron"
                                    class="more-row-chevron"
                                    aria-hidden="true"
                                />
                            </button>
                        </div>
                    </div>
                </div>
            </div>
                </Transition>
            </template>
        </UModal>
        <ConfirmDialog
            v-model="confirmDisconnectOpen"
            title="Disconnect OpenRouter?"
            :message="isSsrAuthEnabled ? 'Your OpenRouter connection will be removed from your account on every device.' : 'Your OpenRouter key will be removed from this browser.'"
            confirm-text="Disconnect"
            danger
            @confirm="disconnectOpenRouter"
        />
    </nav>
</template>

<script setup lang="ts">
import { useTouchActivation } from '~/composables/ui/useTouchActivation';
import { disclosureMotionDuration } from '~/utils/motion';
import { computed, provide, ref, shallowRef, watch, type Component } from 'vue';
import { agentClientKind } from '~/composables/agents/agentTransport';
import { useBottomSheetDrag } from '~/composables/ui/useBottomSheetDrag';
import { useDialogFocus } from '~/composables/ui/useDialogFocus';
import { navigateTo, useHead, useRuntimeConfig, useToast } from '#imports';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import { useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { mergeOverrideClasses } from '~/theme/_shared/merge-override-classes';
import { useIcon } from '~/composables/useIcon';
import AppIcon from '~/components/ui/AppIcon.vue';
import { useOr3Config } from '~/composables/useOr3Config';
import { LIBRARY_PAGE_ID } from '~/composables/sidebar/useRailLayout';
import {
    projectProfileItems,
    resolvedWorkspaceProfile,
} from '~/core/workspace-profiles/projection';
import SidebarAuthButtonFallback from '~/components/sidebar/SidebarAuthButtonFallback.client.vue';
import { resolveAuthUiAdapter } from '~/core/auth-ui/registry';
import { useOpenRouterAuth } from '~/core/auth/useOpenrouter';
import ConfirmDialog from '~/components/admin/ConfirmDialog.vue';
import { state } from '~/state/global';
import { useUserApiKey } from '~/core/auth/useUserApiKey';

/** Keep nested auth menus on-screen inside the mobile More sheet. */
provide('or3:auth-ui-popover-content', {
    side: 'top' as const,
    align: 'center' as const,
    sideOffset: 8,
    collisionPadding: 16,
});
/** Auth adapters render .more-row triggers in the mobile More sheet. */
provide('or3:auth-ui-layout', 'more-sheet');

const DEFAULT_PAGE_ID = 'sidebar-home';


const iconPageHome = useIcon('sidebar.page.home');
const iconPageDefault = useIcon('sidebar.page.default');
const iconSearch = useIcon('sidebar.search');
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import AgentCreateItem from '~/components/agents/AgentCreateItem.vue';
import AgentPicker from '~/components/agents/AgentPicker.vue';
const { connected: connectedAgents, newAgentThread } = useAgentNavigation();
const iconPlus = useIcon('ui.plus');
const iconMore = useIcon('ui.more');
const iconNewChat = useIcon('sidebar.new_chat');
const iconNewNote = useIcon('sidebar.new_note');
const iconNewFolder = useIcon('sidebar.new_folder');
const iconDashboard = useIcon('dashboard.home');
const iconUser = useIcon('sidebar.user');
const iconActivity = useIcon('sidebar.activity');
const iconCredits = useIcon('sidebar.credits');
const iconChevron = useIcon('ui.chevron.right');
const iconChevronLeft = useIcon('ui.chevron.left');

const or3Config = useOr3Config();
const documentsEnabled = computed(() => or3Config.features.documents.enabled);
const dashboardEnabled = computed(() => or3Config.features.dashboard.enabled);

// SSR auth chooses between provider account controls and local info links.
const config = useRuntimeConfig();
const isSsrAuthEnabled = computed(
    () => config.public?.ssrAuthEnabled === true
);

const DesktopAccountItem = shallowRef<Component>();
if (!isSsrAuthEnabled.value && agentClientKind() === 'desktop') {
    void import('~/features/desktop/DesktopAccountItem.vue').then(item => { DesktopAccountItem.value = item.default; });
}
const authProviderId = computed(() =>
    String(config.public?.authProvider ?? 'clerk')
);
const authUiOnlyComponent = computed(() => {
    const adapter = resolveAuthUiAdapter(authProviderId.value);
    return adapter?.component ?? SidebarAuthButtonFallback;
});

const openRouterConfig = computed(() => config.public?.openRouter ?? {});
const requireUserKey = computed(
    () => openRouterConfig.value.requireUserKey === true
);
const allowUserOverride = computed(
    () =>
        openRouterConfig.value.allowUserOverride !== false ||
        requireUserKey.value
);
const hasInstanceKey = computed(
    () =>
        openRouterConfig.value.hasInstanceKey === true && !requireUserKey.value
);
const showConnectRow = computed(
    () => !isSsrAuthEnabled.value || allowUserOverride.value
);

const openrouter = useOpenRouterAuth();
const { connected: isConnected } = useUserApiKey();
const usingInstanceKey = computed(
    () =>
        hasInstanceKey.value &&
        (!allowUserOverride.value || !isConnected.value)
);
const connectManaged = computed(
    () => usingInstanceKey.value && !allowUserOverride.value
);
const connectLabel = computed(() =>
    isConnected.value ? 'Disconnect OpenRouter' : 'Connect OpenRouter'
);
const connectDescription = computed(() => {
    if (connectManaged.value) return 'Managed by this instance';
    if (isConnected.value) return 'Your key is saved in this browser';
    if (usingInstanceKey.value) return 'Using this instance’s key';
    return 'Needed to chat with AI models';
});
const connectAriaLabel = computed(() => {
    if (connectManaged.value) return 'OpenRouter managed by instance';
    if (isConnected.value) return 'Disconnect from OpenRouter';
    if (usingInstanceKey.value) return 'Using instance OpenRouter key';
    return 'Connect to OpenRouter';
});

function onConnectClick() {
    if (connectManaged.value) return;
    if (isConnected.value) {
        confirmDisconnectOpen.value = true;
    } else {
        openrouter.startLogin();
    }
}

const confirmDisconnectOpen = ref(false);
function disconnectOpenRouter() {
    state.value.openrouterKey = null;
    openrouter.logoutOpenRouter();
}

const createOpen = ref(false);
const createFab = ref<HTMLElement | null>(null);
const moreOpen = ref(false);
// Publish the sheet state once per open/close. A body :has() query otherwise
// invalidates unrelated portaled controls on every streaming DOM insertion.
// Nuxt releases this owned entry when the mobile navigation unmounts.
useHead(() => ({
    bodyAttrs: { 'data-or3-more-open': moreOpen.value ? '' : undefined },
}));
const moreDialogContent = useDialogFocus(undefined, () => 'fullscreen');
const infoOpen = ref(false);
const sheetPanelRef = ref<HTMLElement | null>(null);
// The account adapter can open registration as soon as it mounts. Let the
// sheet finish hiding background dialogs first, or it hides registration too.
const accountReady = ref(false);
watch(sheetPanelRef, (panel, _, onCleanup) => {
    accountReady.value = false;
    if (!panel || !isSsrAuthEnabled.value) return;
    const frame = requestAnimationFrame(() => { accountReady.value = true; });
    onCleanup(() => cancelAnimationFrame(frame));
});
const dismissing = ref(false);
const {
    offset: dragY,
    isDragging,
    handleProps: sheetHandleProps,
    reset: resetSheetDrag,
} = useBottomSheetDrag(moreOpen, () => { void dismissSheet(); });

const panelStyle = computed(() => {
    if (dragY.value <= 0 && !isDragging.value) return undefined;
    return {
        transform: `translateY(${dragY.value}px)`,
    };
});

const backdropStyle = computed(() => {
    if (dismissing.value) return { '--more-sheet-backdrop-opacity': '0' };
    if (dragY.value <= 0) return undefined;
    const height = sheetPanelRef.value?.offsetHeight || 480;
    const progress = Math.min(1, dragY.value / height);
    return {
        '--more-sheet-backdrop-opacity': String(Math.max(0.15, 1 - progress * 0.85)),
    };
});

/** Slides the sheet off-screen, then closes it. Used for drags, taps and Escape. */
async function dismissSheet() {
    if (dismissing.value) return;
    dismissing.value = true;
    const height = sheetPanelRef.value?.offsetHeight || window.innerHeight;
    dragY.value = height;
    // Wait for the sheet's settle transition, which reduced motion removes.
    const duration = disclosureMotionDuration();
    await new Promise<void>((resolve) => window.setTimeout(resolve, duration && duration + 30));
    moreOpen.value = false;
    infoOpen.value = false;
    dragY.value = 0;
    dismissing.value = false;
}

function closeMore() {
    if (!moreOpen.value) return;
    void dismissSheet();
}

watch(moreOpen, (open) => {
    if (!import.meta.client) return;
    if (!open) {
        infoOpen.value = false;
        resetSheetDrag();
    }
});

const { listSidebarPages, prefetchSidebarPage } = useSidebarPages();
const { activePageId, setActivePage } = useActiveSidebarPage();
const availablePages = computed(() => projectProfileItems('navigation', listSidebarPages.value));
const filesPage = computed(() =>
    projectProfileItems('mobile-bottom-navigation', availablePages.value).find(page => page.id === 'sidebar-files')
);
const libraryPage = computed(() => availablePages.value.find(page => page.id === LIBRARY_PAGE_ID));

const showHomePage = computed(() =>
    resolvedWorkspaceProfile.value.mobile.bottomNavigation.includes(
        DEFAULT_PAGE_ID
    )
);

const toast = useToast();

async function handlePageSelect(pageId: string) {
    if (pageId === DEFAULT_PAGE_ID) {
        await navigateTo('/');
    }
    if (pageId === activePageId.value) return;
    try {
        const ok = await setActivePage(pageId);
        if (!ok) {
            const page = listSidebarPages.value.find((p) => p.id === pageId);
            toast.add({
                title: 'Cannot switch page',
                description: page?.label
                    ? `Unable to activate "${page.label}"`
                    : 'Page activation failed',
                color: 'neutral',
            });
        }
    } catch (error) {
        console.error(
            `[SideMobileBottomNav] failed to activate sidebar page "${pageId}"`,
            error
        );
        toast.add({
            title: 'Error',
            description: 'Failed to switch pages',
            color: 'error',
        });
    }
}

/* ---------------- Actions ---------------- */

const emit = defineEmits<{
    (e: 'new-chat'): void;
    (e: 'new-document'): void;
    (e: 'new-project'): void;
    (e: 'focus-search'): void;
    (e: 'toggle-dashboard'): void;
}>();

function onCreate(kind: 'chat' | 'document' | 'project') {
    createOpen.value = false;
    if (kind === 'chat') emit('new-chat');
    else if (kind === 'document') emit('new-document');
    else emit('new-project');
}

const agentsOpen = ref(false);
function chooseAgent() {
    createOpen.value = false;
    agentsOpen.value = true;
}

function onCreateAgent(bindingId: string) {
    createOpen.value = false;
    void newAgentThread(bindingId);
}

const selectMoreTouch = useTouchActivation((id: string) => { void onMorePageSelect(id); });

async function onMorePageSelect(pageId: string) {
    closeMore();
    await handlePageSelect(pageId);
}

function onToggleDashboard() {
    closeMore();
    emit('toggle-dashboard');
}

function navigateToActivity() {
    closeMore();
    window.open('https://openrouter.ai/activity', '_blank');
}

function navigateToCredits() {
    closeMore();
    window.open('https://openrouter.ai/settings/credits', '_blank');
}

/* ---------------- Theme-integrated button props ---------------- */
/* Plain <button> elements are used for the bar so theme app.config button
   size injections (mobile padding/height rules) don't fight the compact
   icon-over-label layout. Overrides resolve with isNuxtUI: false; the
   `class` from each theme's `button#sidebar.mobile-nav.*` entry passes
   through unchanged. */

const NAV_ITEM_BASE_CLASS =
    'mobile-nav-item group flex flex-1 min-w-0 flex-col items-center justify-center gap-[3px] rounded-[var(--md-border-radius-small,var(--md-border-radius))] px-1 py-1.5 min-h-[var(--app-nav-item-height,54px)] text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-hover)] hover:text-[var(--md-on-surface)] active:bg-[var(--md-surface-active)] transition-colors duration-[var(--app-motion-duration-fast,150ms)] ease-[var(--app-motion-easing-standard,ease)] cursor-pointer focus-visible:outline-[length:var(--app-focus-ring-width,2px)] focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))] focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)]';

const NAV_ITEM_ACTIVE_CLASS =
    'mobile-nav-item group flex flex-1 min-w-0 flex-col items-center justify-center gap-[3px] rounded-[var(--md-border-radius-small,var(--md-border-radius))] px-1 py-1.5 min-h-[var(--app-nav-item-height,54px)] text-[var(--md-primary)] bg-[var(--md-primary)]/10 hover:bg-[var(--md-primary)]/15 hover:text-[var(--md-primary)] active:bg-[var(--md-primary)]/20 transition-colors duration-[var(--app-motion-duration-fast,150ms)] ease-[var(--app-motion-easing-standard,ease)] cursor-pointer focus-visible:outline-[length:var(--app-focus-ring-width,2px)] focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))] focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)]';

function createNavItemProps(state?: 'active') {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'sidebar',
        identifier: 'sidebar.mobile-nav.item',
        state,
        isNuxtUI: false,
    });
    return computed(() => {
        const overrideValue = (overrides.value as any) || {};
        const { class: overrideClass, ...restOverrides } = overrideValue;
        return {
            ...restOverrides,
            class: mergeOverrideClasses(
                state === 'active' ? NAV_ITEM_ACTIVE_CLASS : NAV_ITEM_BASE_CLASS,
                overrideClass
            ),
        };
    });
}

const homeButtonProps = createNavItemProps();
const homeButtonActiveProps = createNavItemProps('active');
const searchButtonProps = createNavItemProps();
const moreButtonProps = createNavItemProps();

// Center create button — container column; the FAB circle itself is styled
// via .mobile-nav-create-fab (scoped CSS + theme cssSelectors).
const createButtonOverrides = useThemeOverrides({
    component: 'button',
    context: 'sidebar',
    identifier: 'sidebar.mobile-nav.create',
    isNuxtUI: false,
});
const createButtonProps = computed(() => {
    const overrideValue = (createButtonOverrides.value as any) || {};
    const { class: overrideClass, ...restOverrides } = overrideValue;
    return {
        ...restOverrides,
        class: mergeOverrideClasses(
            'mobile-nav-item mobile-nav-create group flex flex-1 min-w-0 flex-col items-center justify-center gap-[3px] rounded-[var(--md-border-radius-small,var(--md-border-radius))] px-1 py-1.5 min-h-[var(--app-nav-item-height,54px)] text-[var(--md-on-surface-variant)] hover:text-[var(--md-on-surface)] transition-colors duration-[var(--app-motion-duration-fast,150ms)] ease-[var(--app-motion-easing-standard,ease)] cursor-pointer focus-visible:outline-[length:var(--app-focus-ring-width,2px)] focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))] focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)]',
            overrideClass
        ),
    };
});

const MENU_ITEM_CLASS =
    'mobile-nav-menu-item flex items-center gap-2.5 w-full min-h-[44px] px-3 py-2 rounded-[var(--md-border-radius-small,var(--md-border-radius))] text-[14px] text-left text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] transition-colors duration-[var(--app-motion-duration-fast,150ms)] ease-[var(--app-motion-easing-standard,ease)] cursor-pointer focus-visible:outline-[length:var(--app-focus-ring-width,2px)] focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))] focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)]';

// Create menu rows
const createItemOverrides = useThemeOverrides({
    component: 'button',
    context: 'sidebar',
    identifier: 'sidebar.mobile-nav.create-item',
    isNuxtUI: false,
});
const createItemProps = computed(() => {
    const overrideValue = (createItemOverrides.value as any) || {};
    const { class: overrideClass, ...restOverrides } = overrideValue;
    return {
        ...restOverrides,
        class: mergeOverrideClasses(MENU_ITEM_CLASS, overrideClass),
    };
});
const createAgentProps = computed(() => ({
    ...createItemProps.value,
    id: 'mobile-nav-create-agent',
    class: `${createItemProps.value.class} max-w-full shrink-0`,
}));
</script>

<style scoped>
/* The app frame follows Safari's visible viewport. Navigation is unnecessary
   while typing and must not consume the space left above the keyboard. */
:global(#page-container[data-keyboard-open] .mobile-bottom-nav-root) {
    display: none !important;
}

.mobile-bottom-nav-root {
    /* Respect device safe areas so the bar never collides with OS UI */
    padding-bottom: max(0.5rem, env(safe-area-inset-bottom));
    /* Sit above page footers (e.g. agents host switcher) so the Create FAB wins */
    position: relative;
    z-index: 30;
}

.mobile-nav-icon {
    width: 22px;
    height: 22px;
    flex-shrink: 0;
}

.mobile-nav-label {
    font-size: 10px;
    font-weight: 500;
    line-height: 1;
    letter-spacing: 0.02em;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* Center create FAB — raised above the bar like classic mobile tab bars */
.mobile-nav-create-fab {
    display: flex;
    align-items: center;
    justify-content: center;
    width: var(--app-fab-size, 44px);
    height: var(--app-fab-size, 44px);
    /* Themes whose design system keeps the FAB inside the bar set
       --app-nav-fab-raise: 0 and --app-nav-fab-shadow: none. */
    margin-top: var(--app-nav-fab-raise, -26px);
    margin-bottom: 2px;
    flex-shrink: 0;
    border-radius: var(--app-fab-radius, var(--app-radius-pill, 9999px));
    border: var(--md-border-width-strong, var(--md-border-width, 2px)) solid
        var(--md-border-color, transparent);
    background: var(--md-primary);
    color: var(--md-on-primary);
    box-shadow: var(
        --app-nav-fab-shadow,
        0 4px 12px color-mix(in srgb, var(--md-primary) 35%, transparent),
        0 1px 3px rgb(0 0 0 / 0.15)
    );
    transition:
        transform 120ms ease,
        box-shadow 120ms ease,
        filter 120ms ease;
}

.group:hover .mobile-nav-create-fab {
    filter: var(--app-nav-fab-hover-filter, brightness(1.06));
    transform: var(--app-nav-fab-hover-transform, translateY(-1px));
}

.group:active .mobile-nav-create-fab {
    transform: translateY(0) scale(0.96);
}

:global(.mobile-nav-create-arrow) {
    /* Overlap the frame so only the two sloped edges show at the join. */
    translate: 0 calc(-1px - var(--md-border-width, 1px));
    /* Keep the stroke's pointed tip visible beyond the SVG viewBox. */
    overflow: visible;
}

.mobile-nav-menu-icon {
    width: 20px;
    height: 20px;
    flex-shrink: 0;
}

/* ── More sheet (custom bottom drawer; avoids UDrawer/vaul-vue) ─ */

.more-sheet-root {
    position: fixed;
    inset: 0;
    z-index: 80;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
}

.more-sheet-backdrop {
    position: absolute;
    inset: 0;
    border: 0;
    padding: 0;
    margin: 0;
    cursor: pointer;
    background: transparent;
}

/* The scrim lives on a pseudo-element: themes pin a focused button's own
   opacity, and the dialog focuses this button on open. */
.more-sheet-backdrop::before {
    content: '';
    position: absolute;
    inset: 0;
    background: rgb(0 0 0 / 0.4);
    backdrop-filter: blur(2px);
    -webkit-backdrop-filter: blur(2px);
    opacity: var(--more-sheet-backdrop-opacity, 1);
    /* Follows the finger while dragging; eases on release and dismissal. */
    transition: opacity var(--app-motion-duration-medium, 200ms)
        var(--app-motion-easing-standard, cubic-bezier(0, 0, 0.2, 1));
}

.more-sheet-root.is-dragging .more-sheet-backdrop::before {
    transition: none;
}

.more-sheet-panel {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    width: 100%;
    max-height: min(88dvh, 720px);
    padding-bottom: max(0.75rem, env(safe-area-inset-bottom));
    border-radius: var(--md-border-radius-large, 1.5rem) var(--md-border-radius-large, 1.5rem) 0 0;
    background: var(--md-surface);
    box-shadow: 0 -12px 40px rgb(15 23 42 / 0.18);
    will-change: transform;
    transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
}

.more-sheet-panel--dragging {
    transition: none;
}

.more-sheet-handle-hit {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    min-height: 1.75rem;
    padding-top: 0.45rem;
    cursor: grab;
    touch-action: none;
}

.more-sheet-handle-hit:active {
    cursor: grabbing;
}

.more-sheet-handle {
    width: 2.35rem;
    height: 0.3rem;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--md-on-surface) 22%, transparent);
}

.more-sheet-header {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    padding: 0.15rem 1.25rem 0.75rem;
    touch-action: none;
}

.more-sheet-back {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    align-self: flex-start;
    margin-bottom: 0.15rem;
    padding: 0.2rem 0.15rem;
    border: 0;
    background: transparent;
    color: var(--md-primary);
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    touch-action: manipulation;
}

.more-sheet-title {
    margin: 0;
    color: var(--md-on-surface);
    font-size: 1.35rem;
    font-weight: 700;
    line-height: 1.2;
}

.more-sheet-description {
    margin: 0;
    color: var(--md-on-surface-variant);
    font-size: 0.8125rem;
    line-height: 1.4;
    opacity: 0.82;
}

.more-sheet-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 0.25rem 1rem 0.5rem;
    touch-action: pan-y;
}

.more-sheet-enter-active {
    pointer-events: none;
}

.more-sheet-enter-from .more-sheet-backdrop::before {
    opacity: 0;
}

.more-sheet-enter-active .more-sheet-panel {
    transition: transform var(--app-motion-duration-medium, 200ms)
        var(--app-motion-easing-standard, cubic-bezier(0, 0, 0.2, 1));
}

.more-sheet-enter-from .more-sheet-panel {
    transform: translateY(100%);
}

.mobile-nav-more-sheet {
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
    min-width: 0;
    max-width: 100%;
}

.more-section {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
}

.more-section-label {
    margin: 0;
    padding-inline: 0.15rem;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--md-on-surface-variant);
    opacity: 0.72;
}

.more-tile-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.55rem;
}

.more-tile-grid--single {
    grid-template-columns: 1fr;
}

.more-tile {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.7rem;
    min-height: 5.5rem;
    min-width: 0;
    padding: 0.85rem 0.8rem;
    border: var(--md-border-width, 1px) solid
        color-mix(in srgb, var(--md-border-color) 75%, transparent);
    border-radius: var(--md-border-radius, 1rem);
    background: var(--md-surface);
    color: var(--md-on-surface);
    text-align: left;
    cursor: pointer;
    transition:
        background 140ms ease,
        border-color 140ms ease,
        transform 120ms ease,
        box-shadow 140ms ease;
}

.more-tile:hover {
    background: var(--md-surface-hover);
}

.more-tile:active {
    transform: scale(0.985);
    background: var(--md-surface-active);
}

.more-tile-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.35rem;
    height: 2.35rem;
    border-radius: var(--md-border-radius-small, 0.75rem);
    background: color-mix(in srgb, var(--more-tile-accent) 14%, transparent);
    color: var(--more-tile-accent);
}

.more-tile--accent-primary {
    --more-tile-accent: var(--md-primary);
}

.more-tile--accent-secondary {
    --more-tile-accent: var(--md-secondary, var(--md-tertiary, var(--md-primary)));
}

.more-tile-icon :deep(.iconify),
.more-tile-icon :deep(svg),
.more-tile-icon :deep(.app-icon) {
    width: 1.15rem;
    height: 1.15rem;
}

.more-tile-label {
    font-size: 0.92rem;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: 0.01em;
}

.more-list {
    display: flex;
    flex-direction: column;
    border: var(--md-border-width, 1px) solid
        color-mix(in srgb, var(--md-border-color) 75%, transparent);
    border-radius: var(--md-border-radius, 1rem);
    background: var(--md-surface);
    overflow: hidden;
    isolation: isolate;
}

.more-list--nested {
    border-radius: var(--md-border-radius, 0.9rem);
}

/* Clean 1px dividers only — never stacked shadows between rows. */
.more-list > * + *,
.mobile-nav-more-auth > * + * {
    border-top: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid
        color-mix(in srgb, var(--md-border-color) 70%, transparent);
    box-shadow: none;
}

/* Let provider account rows participate directly in the list dividers. */
.mobile-nav-more-auth {
    display: contents;
}
</style>

<!--
  Unscoped on purpose: Account auth adapters render .more-row inside child
  components. Scoped parent styles never reach those nodes — that was the
  mashed Connect text / giant Account rail tile.
-->
<style>
.more-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    min-height: 3.65rem;
    padding: 0.75rem 0.85rem;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    color: var(--md-on-surface);
    text-align: left;
    text-decoration: none;
    cursor: pointer;
    transition: background 120ms ease;
}

.more-row:hover {
    background: var(--md-surface-hover);
}

.more-row:active {
    background: var(--md-surface-active);
}

.more-row-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.15rem;
    height: 2.15rem;
    flex-shrink: 0;
    border-radius: var(--md-border-radius-small, 0.7rem);
    background: color-mix(in srgb, var(--md-on-surface) 6%, transparent);
    color: var(--md-on-surface-variant);
}

.more-row-icon--info {
    background: color-mix(in srgb, var(--md-primary) 12%, transparent);
    color: var(--md-primary);
}

.more-row-icon--admin {
    background: color-mix(
        in srgb,
        var(--md-secondary, var(--md-tertiary, var(--md-primary))) 14%,
        transparent
    );
    color: var(--md-secondary, var(--md-tertiary, var(--md-primary)));
}

.more-row-icon--connect {
    background: color-mix(
        in srgb,
        var(--md-success, var(--md-primary)) 12%,
        transparent
    );
    color: var(--md-success, var(--md-primary));
}

.more-row-icon .iconify,
.more-row-icon svg {
    width: 1rem;
    height: 1rem;
}

.more-row-copy {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 0.12rem;
    min-width: 0;
}

.more-row-label {
    font-size: 0.92rem;
    font-weight: 600;
    line-height: 1.2;
}

.more-row-desc {
    font-size: 0.72rem;
    line-height: 1.3;
    color: var(--md-on-surface-variant);
    opacity: 0.8;
}

.more-row-desc--active {
    color: var(--md-success, var(--md-primary));
    opacity: 1;
    font-weight: 600;
}

.more-row-chevron {
    flex-shrink: 0;
    margin-left: auto;
    width: 0.95rem;
    height: 0.95rem;
    opacity: 0.35;
}

/* Provider account menus are portalled to <body>. Their popper wrapper must
   remain above the mobile More sheet, including the SQLite/basic-auth stack. */
[data-reka-popper-content-wrapper]:has(.basic-auth-account-menu) {
    z-index: 100 !important;
}

/* Any modal launched from More is a body-level Reka portal. Lift both its
   scrim and dialog above the sheet while the sheet remains mounted. */
body[data-or3-more-open] > [data-slot='overlay'],
body[data-or3-more-open] > [data-slot='content'][role='dialog'] {
    z-index: 100 !important;
}
</style>
