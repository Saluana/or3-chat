<template>
    <resizable-sidebar-layout :collapsed-width="railWidth" :initial-collapsed="or3Config.ui.sidebarCollapsedByDefault" ref="layoutRef">
        <template #sidebar-expanded>
            <component
                :is="sidebarExpandedComponent"
                ref="sideNavExpandedRef"
                :active-thread="activeChatThreadId"
                @chat-selected="onSidebarSelected"
                @new-chat="onNewChat"
                @new-document="onNewDocument"
                @document-selected="onDocumentSelected"
                @toggle-dashboard="toggleDashboard"
            />
        </template>
        <template #sidebar-collapsed>
            <component
                :is="sidebarCollapsedComponent"
                :active-thread="activeChatThreadId"
                class="w-[var(--app-rail-width,64px)]"
                @new-chat="onNewChat"
                @new-document="createCollapsedDocument"
                @new-project="openCollapsedCreateProjectModal"
                @toggle-dashboard="toggleDashboard"
                @expand-sidebar="expandSidebar"
            />
        </template>
        <div
            class="flex-1 h-full min-h-0 w-full relative flex flex-col"
            :class="legacyCompatClasses.height"
            :style="paneChromeClearanceStyle"
            :data-workspace-profile="resolvedProfile.id"
            :data-profile-pane-limit="
                resolvedProfile.workspace.desktopPaneLimit
            "
            :data-profile-mobile-policy="
                resolvedProfile.workspace.mobilePolicy
            "
        >
            <WorkspaceChrome
                v-if="workspaceTabsChromeVisible"
                ref="workspaceChromeRef"
                :inert="!workspaceTabsHydrated || undefined"
                :tabs="displayTabs"
                :active-tab-id="workspaceTabs.activeTabId.value"
                :visible-tab-ids="workspaceTabs.visibleTabIds.value"
                :status-by-tab-id="activity.statusByTabId.value"
                :icon-by-tab-id="workspaceTabIcons"
                :image-by-tab-id="workspaceTabImages"
                :can-open-split="canAddPane"
                :can-reopen-closed="workspaceTabs.state.value.recentlyClosed.length > 0"
                :copyable-tab-ids="workspaceCopyableTabIds"
                :pinnable-tab-ids="workspacePinnableTabIds"
                :pinned-tab-ids="workspacePinnedTabIds"
                :mobile="isMobile"
                @activate="onWorkspaceTabActivate"
                @close="onWorkspaceTabClose"
                :can-create-document="documentsEnabled && emptySession?.session?.role !== 'viewer'"
                :plugin-items="pluginNewTabItems"
                @new-tab="onWorkspaceNewTab"
                @create-tab="onWorkspaceCreateTab"
                @reorder="onWorkspaceTabReorder"
                @open-in-split="openWorkspaceTabInSplit($event)"
                @close-other="closeOtherWorkspaceTabs($event)"
                @close-right="closeWorkspaceTabsToRight($event)"
                @reopen-closed="workspaceTabs.reopenClosedTab()"
                @copy-link="copyWorkspaceTabLink($event)"
                @toggle-pin="toggleWorkspaceTabPin($event)"
            >
                <template #mobile-toolbar>
                    <div ref="mobileToolbarHost" class="mobile-toolbar-host" />
                </template>
                <template #sidebar>
                    <UTooltip :delay-duration="0" :disabled="isMobile" text="Open sidebar">
                        <UButton
                            v-theme="'shell.sidebar-toggle'"
                            v-bind="sidebarToggleButtonProps"
                            :square="true"
                            aria-label="Open sidebar"
                            title="Open sidebar"
                            :icon="hoistedUiMenuIcon"
                            @click="openMobileSidebar"
                        />
                    </UTooltip>
                </template>
                <template #brand>
                    <span class="px-1 text-sm font-semibold truncate">OR3</span>
                </template>
                <template #actions>
                    <UTooltip
                        v-if="!isMobile"
                        :delay-duration="0"
                        :text="newSplitTooltip"
                    >
                        <UButton
                            v-theme="'shell.split-new'"
                            v-bind="newPaneButtonProps"
                            class="workspace-chrome-action"
                            :square="true"
                            :disabled="!canAddPane"
                            aria-label="New split"
                            title="New split"
                            :icon="hoistedShellPaneAddIcon"
                            @click="onWorkspaceNewSplit"
                        />
                    </UTooltip>
                    <UTooltip
                        v-if="!isMobile && workspaceTabs.canCloseSplit.value"
                        :delay-duration="0"
                        text="Close split"
                    >
                        <UButton
                            v-bind="paneCloseButtonProps"
                            class="workspace-chrome-action"
                            :square="true"
                            aria-label="Close split"
                            title="Close split"
                            :icon="hoistedShellPaneCloseIcon"
                            @click="workspaceTabs.closeSplit()"
                        />
                    </UTooltip>
                    <UTooltip
                        v-if="!isMobile"
                        :delay-duration="0"
                        text="Toggle theme"
                    >
                        <UButton
                            v-bind="themeToggleButtonProps"
                            class="workspace-chrome-action"
                            :square="true"
                            :aria-label="themeAriaLabel"
                            :title="themeAriaLabel"
                            :icon="themeToggleIcon"
                            @click="toggleTheme"
                        />
                    </UTooltip>
                    <AsyncNotificationBell
                        v-if="showNotificationBell"
                        :open-on-mount="pendingNotificationBellOpen"
                        @vue:mounted="pendingNotificationBellOpen = false"
                        :button-props="notificationButtonProps"
                        button-class="workspace-chrome-action"
                        compact
                        popover-side="bottom"
                        popover-align="end"
                        tooltip-side="bottom"
                    />
                    <UDropdownMenu
                        v-if="chromeOverflowMenuItems?.length"
                        :items="chromeOverflowMenuItems"
                        :content="{ align: 'end' }"
                    >
                        <UTooltip :delay-duration="0" text="More actions">
                            <UButton
                                v-bind="headerActionButtonProps"
                                class="workspace-chrome-action"
                                :square="true"
                                aria-label="More actions"
                                title="More actions"
                                :icon="moreIcon"
                            />
                        </UTooltip>
                    </UDropdownMenu>
                </template>
            </WorkspaceChrome>
            <div
                v-else-if="workspaceTabsLayoutReserved"
                class="workspace-chrome-placeholder"
                aria-hidden="true"
                inert
            >
                <!-- Reuse the real mobile chrome while local tabs restore. CSS
                     chooses the phone layout before breakpoint hydration. -->
                <WorkspaceChrome
                    class="workspace-chrome-preview"
                    :tabs="[]"
                    active-tab-id=""
                    :visible-tab-ids="workspaceTabs.visibleTabIds.value"
                    :mobile="true"
                >
                    <template #sidebar>
                        <UButton
                            v-theme="'shell.sidebar-toggle'"
                            v-bind="sidebarToggleButtonProps"
                            :square="true"
                            aria-label="Open sidebar"
                            :icon="hoistedUiMenuIcon"
                        />
                    </template>
                    <template #actions>
                        <UButton
                            v-if="showNotificationBell"
                            v-bind="notificationButtonProps"
                            class="workspace-chrome-action"
                            :square="true"
                            aria-label="Notifications"
                            :icon="notificationBellIcon"
                            @click="pendingNotificationBellOpen = true"
                        />
                        <UButton
                            v-bind="headerActionButtonProps"
                            class="workspace-chrome-action"
                            :square="true"
                            aria-label="More actions"
                            :icon="moreIcon"
                        />
                    </template>
                </WorkspaceChrome>
            </div>
            <div
                v-if="!workspaceTabsEnabled"
                id="top-nav"
                :class="{
                    'border-(--md-inverse-surface) border-b-[var(--md-border-width)] bg-(--md-surface-variant)/20 backdrop-blur-sm':
                        panes.length > 1 || isMobile,
                    [legacyCompatClasses.borderInverse]:
                        panes.length > 1 || isMobile,
                    [legacyCompatClasses.bgSurfaceVariant20]:
                        panes.length > 1 || isMobile,
                }"
                class="absolute z-50 top-0 w-full h-[46px] inset-0 flex items-center justify-between pr-2 gap-2 pointer-events-none"
            >
                <div v-if="isMobile" ref="mobileToolbarHost" class="mobile-toolbar-host" />
                <div
                    class="h-full items-center justify-center px-4 pointer-events-auto md:hidden"
                    :class="{ flex: isMobile, hidden: !isMobile }"
                >
                    <UTooltip :delay-duration="0" :disabled="isMobile" text="Open sidebar">
                        <UButton
                            v-bind="sidebarToggleButtonProps"
                            :square="true"
                            aria-label="Open sidebar"
                            title="Open sidebar"
                            :icon="hoistedUiMenuIcon"
                            @click="openMobileSidebar"
                        />
                    </UTooltip>
                </div>
                <div
                    class="h-full items-center justify-center px-4 hidden md:flex"
                >
                    <UTooltip :delay-duration="0" :text="newWindowTooltip">
                        <UButton
                            v-bind="newPaneButtonProps"
                            :square="true"
                            :disabled="!canAddPane"
                            :class="[
                                'backdrop-blur pointer-events-auto mr-2',
                                !canAddPane
                                    ? 'opacity-50 cursor-not-allowed'
                                    : '',
                            ]"
                            aria-label="New window"
                            title="New window"
                            :icon="hoistedShellPaneAddIcon"
                            @click="addPane"
                        />
                    </UTooltip>
                </div>
                <div class="h-full flex items-center justify-center px-4 gap-2">
                    <UTooltip
                        v-if="!isMobile"
                        :delay-duration="0"
                        text="Toggle theme"
                    >
                        <UButton
                            v-bind="themeToggleButtonProps"
                            :square="true"
                            :class="'pointer-events-auto backdrop-blur'"
                            :aria-label="themeAriaLabel"
                            :title="themeAriaLabel"
                            :icon="themeToggleIcon"
                            @click="toggleTheme"
                        />
                    </UTooltip>
                    <AsyncNotificationBell
                        v-if="showNotificationBell"
                        :open-on-mount="pendingNotificationBellOpen"
                        @vue:mounted="pendingNotificationBellOpen = false"
                        :button-props="notificationButtonProps"
                        button-class="pointer-events-auto backdrop-blur"
                        popover-side="bottom"
                        popover-align="end"
                        tooltip-side="bottom"
                    />
                    <div
                        v-if="headerActions.length"
                        class="h-full flex items-center gap-1 px-2 pointer-events-auto"
                    >
                        <UTooltip
                            v-for="entry in headerActions"
                            :key="`header-action-${entry.action.id}`"
                            :delay-duration="0"
                            :text="entry.action.tooltip || entry.action.label"
                        >
                            <UButton
                                v-bind="headerActionButtonProps"
                                :color="(entry.action.color || 'neutral') as any"
                                :square="!entry.action.label"
                                :disabled="entry.disabled"
                                :class="[
                                    'pointer-events-auto flex items-center gap-1',
                                    entry.action.label ? 'px-3' : '',
                                ]"
                                :aria-label="
                                    entry.action.tooltip ||
                                    entry.action.label ||
                                    entry.action.id
                                "
                                :icon="
                                    !entry.action.label
                                        ? entry.action.icon
                                        : undefined
                                "
                                :leading-icon="
                                    entry.action.label
                                        ? entry.action.icon
                                        : undefined
                                "
                                @click="() => handleHeaderAction(entry)"
                            >
                                <span
                                    v-if="entry.action.label"
                                    class="text-xs font-medium"
                                >
                                    {{ entry.action.label }}
                                </span>
                            </UButton>
                        </UTooltip>
                    </div>
                </div>
            </div>
            <WorkspaceBootstrapStatus
                :key="deepLinkScopeKey"
                ref="workspaceBootstrapStatusRef"
                :status="workspaceBootstrapStatus?.status ?? null"
                :record-progress="workspaceBootstrapStatus?.progress"
                :finishing="workspaceBootstrapStatus?.finishing"
                :workspace-name="bootstrapWorkspaceName"
                :offset="showTopOffset && !workspaceTabsLayoutReserved"
            />
            <div
                ref="paneContainerRef"
                :class="[
                    workspaceTabsLayoutReserved || workspaceBootstrapStatusRef?.shown
                        ? 'pt-0 flex-1 min-h-0'
                        : showTopOffset
                          ? 'pt-[46px] h-full'
                          : 'pt-0 h-full',
                    'relative flex flex-row gap-0 items-stretch w-full pane-container',
                    {
                        'pane-container--multiple': panes.length > 1 && !isMobile,
                        'pane-container--mobile-header': isMobile && workspaceTabsLayoutReserved,
                    },
                ]"
            >
                <div
                    v-for="(pane, i) in panes"
                    :key="pane.id"
                    class="workspace-pane relative flex flex-col border-l-[var(--md-border-width)] first:border-l-0 outline-none focus-visible:ring-0 overflow-visible"
                    :style="{ width: isMobile ? '100%' : getPaneWidth(i) }"
                    :inert="isMobile && i !== activePaneIndex"
                    :class="[
                        { 'workspace-pane-cached-hidden': isMobile && i !== activePaneIndex },
                        ...(i === activePaneIndex && panes.length > 1
                            ? [
                                  'pane-active border-(--md-primary) bg-(--md-surface-variant)/10',
                                  legacyCompatClasses.borderPrimary,
                                  legacyCompatClasses.bgSurfaceVariant10,
                              ]
                            : [
                                  'border-(--md-inverse-surface)',
                                  legacyCompatClasses.borderInverse,
                              ]),
                        'transition-colors',
                        panes.length === 1 ? 'min-w-0' : '',
                    ]"
                    tabindex="0"
                    :id="workspaceTabsChromeVisible ? `workspace-pane-${tabIdForPane(pane.id)}` : undefined"
                    :role="workspaceTabsChromeVisible ? 'tabpanel' : 'region'"
                    :aria-labelledby="workspaceTabsChromeVisible ? `workspace-tab-${tabIdForPane(pane.id)}` : undefined"
                    @focus="onPaneFocused(i)"
                    @click="onPaneFocused(i)"
                >
                    <div
                        v-if="!workspaceTabsChromeVisible && panes.length > 1 && !isMobile"
                        class="absolute top-1 right-1 z-30"
                    >
                        <UTooltip :delay-duration="0" text="Close window">
                            <UButton
                                v-bind="paneCloseButtonProps"
                                :square="true"
                                aria-label="Close window"
                                title="Close window"
                                :icon="hoistedShellPaneCloseIcon"
                                @click.stop="closePane(i)"
                            />
                        </UTooltip>
                    </div>

                    <CachedChatPane
                        v-for="entry in chatPanePools.get(pane.id)?.entries"
                        :key="entry.key"
                        :data-tab-id="entry.tabId"
                        :active="chatPanePools.get(pane.id)?.active === entry && (!isMobile || i === activePaneIndex)"
                        :covered="Boolean(deepLinkProgress) && i === activePaneIndex"
                    >
                        <ChatContainer
                            :ref="instance => { entry.instance = (instance as MountedPaneView | null) ?? undefined; }"
                            v-bind="entry.props"
                            class="flex-1 min-h-0"
                            @thread-selected="(id, originTabId) => onInternalThreadCreated(id, i, originTabId)"
                            @compaction-committed="onCompactionCommitted($event, i)"
                            @view-compaction-source="onCompactionSourceSelected($event, i)"
                            @view-related-thread="onCompactionSourceSelected({ ...$event, messageId: '' }, i)"
                            @tab-status="status => onPaneTabStatus(pane.id, status, entry.tabId)"
                        />
                    </CachedChatPane>

                    <div v-if="pane.mode === 'doc' && !pane.documentId" class="flex flex-1 items-center justify-center p-8 text-center text-[var(--md-on-surface-variant)]" role="status">
                        Select a document or create one from the sidebar.
                    </div>
                    <KeepAlive :key="`${chatPoolWorkspaceGeneration}:${resolvedProfile.id}`" :include="CACHED_PANE_VIEWS" :max="CACHED_PANE_VIEWS.length">
                    <component
                        v-if="!isCoreChatPane(pane) && (pane.mode !== 'doc' || pane.documentId)"
                        :key="paneViewKey(pane)"
                        :ref="(instance: any) => setPaneComponentRef(pane.id, instance)"
                        :is="resolvePaneComponent(pane)"
                        v-bind="buildPaneProps(pane, i)"
                        class="flex-1 min-h-0"
                        v-show="!deepLinkProgress || i !== activePaneIndex"
                        @thread-selected="(id: string, originTabId?: string) => {
                            if (pane.mode === 'chat') onInternalThreadCreated(id, i, originTabId);
                        }"
                        @compaction-committed="onCompactionCommitted($event, i)"
                        @view-compaction-source="onCompactionSourceSelected($event, i)"
                        @view-related-thread="onCompactionSourceSelected({ ...$event, messageId: '' }, i)"
                        @tab-status="
                            (status: WorkspaceTabStatus, tabId?: string) => onPaneTabStatus(pane.id, status, tabId)
                        "
                        @tab-title="
                            (title: string, tabId?: string) => onPaneTabTitle(pane.id, title, tabId)
                        "
                    />
                    </KeepAlive>

                    <div
                        v-if="deepLinkProgress && i === activePaneIndex"
                        class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-[var(--md-surface)] p-8 text-center text-sm text-[var(--md-on-surface-variant)]"
                    >
                        <article
                            v-if="deepLinkDocumentPreview"
                            class="w-full max-w-xl min-h-0 overflow-auto text-start text-[var(--md-on-surface)]"
                            aria-label="Read-only document preview"
                        >
                            <h2 class="mb-2 text-base font-semibold break-words">{{ deepLinkDocumentPreview.title || 'Document preview' }}</h2>
                            <p class="whitespace-pre-wrap break-words">{{ deepLinkDocumentPreview.excerpt }}</p>
                        </article>
                        <div role="status" class="flex flex-col gap-1">
                            <span v-if="deepLinkDocumentPreview">Read-only preview. Full document available after sync finishes.</span>
                            <span v-else>{{ !deepLinkOnline ? 'Waiting for a connection' : deepLinkProgress.phase === 'catching-up' ? 'Catching up on changes…' : 'Syncing this workspace…' }}</span>
                            <span v-if="deepLinkProgress.downloadedRecords && deepLinkProgress.phase === 'downloading'">
                                {{ deepLinkProgress.downloadedRecords.toLocaleString() }} records downloaded
                            </span>
                        </div>
                        <NuxtLink :to="deepLinkProgress.target.kind === 'doc' ? '/docs' : '/chat'" class="mt-1 underline">
                            {{ deepLinkProgress.target.kind === 'doc' ? 'Back to documents' : 'Back to chat' }}
                        </NuxtLink>
                    </div>

                    <!-- Resize handle (only between panes, not after the last one) -->
                    <PaneResizeHandle
                        v-if="!isMobile && i < panes.length - 1"
                        :pane-index="i"
                        :pane-count="panes.length"
                        :is-desktop="!isMobile"
                        @resize-start="onPaneResizeStart"
                        @resize-keydown="onPaneResizeKeydown"
                        @swap="onSwapAdjacentPanes"
                    />
                </div>
                <div v-if="isMobile" data-swipe-placeholder aria-hidden="true" inert>
                    <div v-if="swipeHint" class="workspace-swipe-hint">
                        <UIcon :name="swipeIcon(swipeHint, workspaceTabIcons.get(swipeHint.id))" class="size-9 text-(--md-primary)" />
                        <span class="max-w-64 truncate">{{ workspaceTabTitle(displayTabs.find(t => t.id === swipeHint?.id) ?? swipeHint, displayTabs) }}</span>
                    </div>
                </div>
            </div>
            <!-- Chat measures its own bar with the floating composer. Other panes
                 reserve a flex row so the editor and plugin controls stay clear. -->
            <div v-if="isMobile && mobilePane && !isCoreChatPane(mobilePane)" class="pane-mobile-footer">
                <MobilePaneNavigation
                    :mobile-nav="mobileNavigation"
                    :plugins-active="mobilePane.mode === LIBRARY_PANE_ID"
                />
            </div>
        </div>
        <div v-if="failedView" role="status"
            class="fixed inset-x-3 top-[calc(env(safe-area-inset-top)+4rem)] z-50 mx-auto flex w-fit max-w-[90vw] items-center gap-2 rounded-xl bg-[var(--md-surface)] px-3 py-2 text-sm text-[var(--md-on-surface)] shadow-lg">
            Couldn’t load {{ failedView }}.
            <UButton variant="ghost" size="sm" @click="retryNavigation">Retry</UButton>
            <UButton variant="ghost" size="sm" icon="i-lucide-x" aria-label="Dismiss" @click="cancelNavigation" />
        </div>
        <component
            :is="dashboardModalComponent"
            v-if="dashboardEnabled && dashboardModalActivated"
            v-model:showModal="showDashboardModal"
        />
        <ClientOnly>
            <component
                v-if="systemPromptsModalActivated"
                :is="systemPromptsModalComponent"
                v-model:showModal="systemPromptsModalOpen"
                :mode="systemPromptsModalRequest?.mode"
                :prompt-id="systemPromptsModalRequest?.promptId"
                :thread-id="systemPromptTarget?.threadId"
                :pane-id="systemPromptTarget?.paneId"
                @selected="notifySystemPromptSelected"
            />
        </ClientOnly>
        <LazySidebarCreateProjectModal v-if="emptyCreate.active.value"
            :open="true" title="Start a project" :name="emptyCreate.form.title" :description="emptyCreate.form.brief"
            :name-error="emptyCreate.form.error" :loading="emptyCreate.form.pending" :submit-label="emptyCreate.request.value?.savedId ? 'Open' : undefined"
            :modal-props="emptyCreateModalProps" :form-field-props="{}" :icon-folder="emptyProjectIcon" :loading-icon="emptyLoadingIcon"
            @update:open="!$event && emptyCreate.close()" @close="emptyCreate.close" @submit="emptyCreate.submit"
            @update:name="emptyCreate.form.title = $event" @update:description="emptyCreate.form.brief = $event" />
        <ClientOnly>
            <WidgetAlerts v-if="deepLinkSession?.workspaceHome?.layout && deepLinkSession.session?.user?.id && deepLinkSession.session.workspace?.id"
                :layout="deepLinkSession.workspaceHome.layout" :user="deepLinkSession.session.user.id"
                :workspace="deepLinkSession.session.workspace.id" />
        </ClientOnly>
        <AgentThreadDialog v-if="agentDialogMounted" />
        <LazySearchCommandPalette v-if="shellActive && commandPaletteActivated" />
    </resizable-sidebar-layout>
</template>
<script setup lang="ts">
import { UButton } from '#components';
import WidgetAlerts from './chat/home/WidgetAlerts.vue';
const hoistedUiMenuIcon = useIcon('ui.menu');
const hoistedShellPaneAddIcon = useIcon('shell.pane.add');
const hoistedShellPaneCloseIcon = useIcon('shell.pane.close');

import {
    MY_PLUGINS_PANE_ID, openShopPane, SHOP_PANE_ID, useShopListingIntent, useShopSessionVersion, useShopTabViews, useShopViewIntent,
} from '~/composables/shop/useShopNavigation';
import { resolveNotificationUserId } from '~/core/notifications/notification-user';
import { resourceStatusKey, useWorkspaceActivity } from '~/composables/core/useWorkspaceActivity';
import { ACTIVITY_DASHBOARD_APP_ID } from '~/core/activity/run-ref';
import { presentError } from '~~/shared/errors';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
// Generic PageShell merging chat + docs functionality.
// Props allow initializing with a thread OR a document and choosing default mode.
import ResizableSidebarLayout from '~/components/ResizableSidebarLayout.vue';
import { useThemeLayout } from '~/composables/useThemeLayout';
import ChatContainer from '~/components/chat/ChatContainer.vue';
import { useMultiPane, type PaneState } from '~/composables/core/useMultiPane';
import { provideCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { useWorkspaceTabHost } from '~/composables/core/useWorkspaceTabHost';
import { useDocumentSaveHooks } from '~/composables/core/useDocumentSaveHooks';
import type { WorkspaceTabScrollState } from '~/core/workspace-tabs/types';
import { useWorkspaceTabIcon } from '~/composables/core/useWorkspaceTabIcon';
import { workspaceTabTitle } from '~/core/workspace-tabs/display';
import { isOnlyBlankChat } from '~/composables/core/workspace-tab-transitions';
import { useWorkspaceTabs } from '~/composables/core/useWorkspaceTabs';
import { useMobileTabSwipe } from '~/composables/core/useMobileTabSwipe';
import { getWorkspaceTabsStorageKey } from '~/composables/core/useWorkspaceTabPersistence';
import { useEmptyChatActions } from '~/composables/chat/useEmptyChatActions';
import { useProjectSidebar } from '~/composables/sidebar/useProjectSidebar';
import { EMPTY_CHAT_COMMAND_IDS, homeCommandEnabled, type EmptyChatActionId } from '~/theme/_shared/chat-empty-state';
import { getPaletteCommand } from '~/core/search/command-palette/registry';
import { useLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { WorkspaceHomeSettings } from '~~/shared/workspace-chat-home/settings';
import { useOfflineWorkspace } from '~/composables/auth/offline-workspace';
import { useCloudAccess } from '~/core/cloud/access';
import { useDeepLinkDocumentPreview } from '~/composables/core/useDeepLinkDocumentPreview';
import { useDeepLinkSyncGate } from '~/composables/core/useDeepLinkSyncGate';
import { isViewOnlyMember, VIEW_ONLY_NOTICE } from '~/composables/auth/useViewOnlyAccess';
import { AGENT_PANE } from '~/composables/agents/useAgentNavigation';
import { CLOUD_PANE } from '~/composables/agents/cloud/useCloudAgents';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { agentThreadDialog } from '~/composables/agents/useAgentThreadDialog';
import { useWorkspaceTabMetadata } from '~/composables/core/useWorkspaceTabMetadata';
import { useWorkspaceBootstrapStatus } from '~/composables/core/useWorkspaceBootstrapStatus';
import WorkspaceBootstrapStatus from '~/components/workspace-tabs/WorkspaceBootstrapStatus.vue';
import WorkspaceChrome from '~/components/workspace-tabs/WorkspaceChrome.vue';
import type { WorkspaceNewTabCreateKind } from '~/components/workspace-tabs/WorkspaceNewTabControl.vue';
import { usePaneApps } from '~/composables/core/usePaneApps';
import {
    getActiveWorkspaceId,
    getWorkspaceGeneration,
    getDb,
    subscribeActiveWorkspaceDb,
} from '~/db/client';
import { DocumentConflictError, prepareDocumentCreate } from '~/db/documents';
import { getWriteTxTableNames } from '~/db/util';
import { useHookEffect } from '~/composables/core/useHookEffect';
import {
    flush as flushDocument,
    newDocument as createNewDoc,
} from '~/composables/documents/useDocumentsStore';
import {
    captureDocumentEditor,
    getDocumentEditorSession,
    waitForDocumentEditorSession,
} from '~/composables/documents/useDocumentEditorSessions';
import {
    clearPanePendingPromptAfter,
    getPanePendingPrompt,
} from '~/composables/core/usePanePrompt';
import { documentSaveWarning, registerWorkspaceDraftCapture, saveBeforeLeavingDocument, useWorkspaceTabTransition } from '~/composables/workspace/useWorkspaceManager';
import { useWorkspaceTabDrafts, type WorkspaceChatTabDraft } from '~/composables/core/useWorkspaceTabDrafts';
import { linkedDraft } from '~/utils/chat/linkedDraft';
import { usePaneDocuments } from '~/composables/documents/usePaneDocuments';
import { useHeaderActions, type HeaderActionEntry } from '#imports';
import type {
    DbDeletePayload,
    ThreadEntity,
    DocumentEntity,
} from '~/core/hooks/hook-types';
import { useMagicKeys, whenever, useEventListener } from '@vueuse/core';
import {
    type Component,
    computed,
    defineAsyncComponent,
    defineComponent,
    h,
    shallowReactive,
    shallowRef,
    markRaw,
    nextTick,
    onActivated,
    onDeactivated,
    provide,
    toRef,
    watch,
    watchEffect,
} from 'vue';
import PaneUnknown from '~/components/PaneUnknown.vue';
import PaneResizeHandle from '~/components/panes/PaneResizeHandle.vue';
import type { ThemePlugin } from '~/plugins/90.theme.client';
import type { PanePluginApi } from '~/plugins/pane-plugin-api.client';
import { usePageShellTheme } from '~/composables/core/usePageShellTheme';
import { CORE_APP_COMPONENT_DEFAULTS } from '~/theme/_shared/theme-components-registry';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import { useNavigationLoad, withNavigationTimeout } from '~/utils/navigation-load';
import { prefetchNavigationView } from '~/utils/sidebar/prefetch-view';
import { loadAsyncComponent, prefetchWhenIdle } from '~/utils/prefetch-when-idle';
import {
    validateDbRecordWithRetry,
    type ValidationStatus,
} from '~/composables/core/recordValidation';
import { useIcon } from '~/composables/useIcon';
import { useOr3Config } from '~/composables/useOr3Config';
import { useResponsiveState } from '~/composables/core/useResponsiveState';
import { usePaneResizeController } from '~/composables/core/usePaneResizeController';
import { setGlobalSidebarLayoutApi } from '~/utils/sidebarLayoutApi';
import {
    setWorkspaceResourceNavigationApi,
    type WorkspaceResourceNavigationResult,
} from '~/utils/workspaceResourceNavigation';
import {
    dashboardDeepLinkPageId,
    parseDashboardDeepLink,
} from '~/utils/dashboardDeepLink';
import {
    listDashboardPluginPages,
    useDashboardNavigation,
} from '~/composables/dashboard/useDashboardPlugins';
import {
    getPaletteHostContext,
    setPaletteHostContext,
    useCommandPalette,
} from '~/composables/search/useCommandPalette';
import { useCommandPaletteShortcut } from '~/composables/search/useCommandPaletteShortcut';
import MobilePaneNavigation from './chat/MobilePaneNavigation.vue';
import { mobileChatNavigationKey, type MobileNavigation } from './chat/mobile-navigation';
import { LIBRARY_PAGE_ID, LIBRARY_PANE_ID, useRailLayout } from '~/composables/sidebar/useRailLayout';
import { agentSetup } from '~/composables/agents/agentOpening';
import { currentSidebarPageId, pluginLibraryAvailable, sidebarPluginPages } from '~/composables/sidebar/useActiveSidebarPage';
import {
    useSystemPromptsModal,
    type SystemPromptsModalMode,
} from '~/composables/chat/useSystemPromptsModal';
import { useWorkspaceProfiles } from '~/composables/workspace-profiles/useWorkspaceProfiles';
import type { WorkspaceProfileInitialPane } from '~/core/workspace-profiles';
import type {
    WorkspaceResource,
    WorkspaceTab,
    WorkspaceTabStatus,
} from '~/core/workspace-tabs/types';
import { usePinnedItems } from '~/composables/sidebar/usePinnedItems';
import type { PinKind } from '~/utils/sidebar/pins';
import { ensureDeferredBootGroup, registerDeferredBootTask, releaseDeferredBoot } from '~/utils/deferred-boot';

const moreIcon = useIcon('ui.more');

const legacyCompatClasses = {
    height: 'h-full',
    borderInverse: `border-[${'var(--md-inverse-surface)'}]`,
    borderPrimary: `border-[${'var(--md-primary)'}]`,
    bgSurfaceVariant20: `bg-[${'var(--md-surface-variant)'}]/20`,
    bgSurfaceVariant10: `bg-[${'var(--md-surface-variant)'}]/10`,
} as const;

const props = withDefaults(
    defineProps<{
        initialThreadId?: string;
        initialDocumentId?: string;
        validateInitial?: boolean; // applies to whichever id is provided
        routeSync?: boolean;
        defaultMode?: 'chat' | 'doc'; // used when no initial id
    }>(),
    { validateInitial: false, routeSync: true, defaultMode: 'chat' }
);

const router = useRouter();
const toast = useToast();
const pinnedItems = usePinnedItems();
const route = useRoute();
const runtimeConfig = useRuntimeConfig();
const notificationBellIcon = useIcon('notification.bell');
const pendingNotificationBellOpen = ref(false);
const AsyncNotificationBell = defineAsyncComponent({
    loader: () => import('./notifications/NotificationBell.vue'),
    suspensible: false,
    delay: 0,
    loadingComponent: defineComponent({
        inheritAttrs: false,
        props: { buttonClass: String, buttonProps: Object },
        setup(props) {
            return () => h(UButton, {
                ...props.buttonProps,
                class: [props.buttonProps?.class, props.buttonClass],
                type: 'button',
                'aria-label': 'Notifications',
                icon: notificationBellIcon.value,
                onClick: () => { pendingNotificationBellOpen.value = true; },
            });
        },
    }),
});
const layoutRef = ref<InstanceType<typeof ResizableSidebarLayout> | null>(null);
const { railWidth } = useThemeLayout();
const sideNavExpandedRef = ref<any | null>(null);
const showDashboardModal = ref(false);
const mobileToolbarHost = shallowRef<HTMLElement | null>(null);
provide('or3:mobile-toolbar-host', mobileToolbarHost);
provide('or3:dashboard-modal-open', showDashboardModal);
const dashboardModalActivated = ref(false);
/** Its query is on the way out of the URL, so a rewrite meanwhile must not carry it on. */
let leavingDashboard = false;
watch(showDashboardModal, (open) => {
    if (open) {
        dashboardModalActivated.value = true;
    } else if (route.query.dashboard) {
        const query = { ...route.query };
        const keys = query.dashboard === 'marketplace'
            ? ['dashboard', 'page', 'plugin', 'workspace', 'version', 'installRequest', 'setup', 'from', 'acquisition', 'rollout']
            : query.dashboard === 'shop' || query.dashboard === 'my-plugins' ? ['dashboard', 'page', 'plugin'] : ['dashboard', 'page'];
        for (const key of keys) delete query[key];
        leavingDashboard = true;
        void router.replace({ query, hash: route.hash }).finally(() => { leavingDashboard = false; });
    }
});
const hasSyncedInitial = ref(false);
const or3Config = useOr3Config();
const showNotificationBell = computed(
    () => runtimeConfig.public.ssrAuthEnabled === true
);
const documentsEnabled = computed(() => or3Config.features.documents.enabled);
const dashboardEnabled = computed(() => or3Config.features.dashboard.enabled);
const workspaceTabsEnabled = computed(
    () => or3Config.features.workspaceTabs.enabled
);
const { getPaneApp, listPaneApps, prefetchPaneApp } = usePaneApps();
const { prefetchSidebarPage } = useSidebarPages();
const pluginNewTabItems = computed(() =>
    listPaneApps.value.flatMap((app) =>
        app.newTab && (app.newTab.isAvailable?.() ?? true)
            ? [{ id: app.id, label: app.newTab.label, icon: app.newTab.icon }]
            : []
    )
);
// Pane and tab IDs are runtime UUIDs. Render a deterministic chrome preview
// until hydration finishes, then mount the workspace chrome with restored IDs.
// This avoids server/client attribute mismatches without making IDs global.
const workspaceTabsHydrated = ref(false);
// The restored manifest is committed before its panes finish binding. Show
// its tabs from then on instead of an empty strip; they stay inert until the
// shell is ready to handle tab commands.
const workspaceTabsChromeRestored = ref(false);
const workspaceTabsChromeVisible = computed(
    () => workspaceTabsEnabled.value && (workspaceTabsHydrated.value || workspaceTabsChromeRestored.value)
);
const workspaceTabsLayoutReserved = computed(
    () => workspaceTabsEnabled.value
);
const minPaneWidth = 280;
const { isMobile } = useResponsiveState();
const {
    resolvedProfile,
    pending: workspaceProfilePending,
    initialPaneRequest,
    acknowledgeInitialPanes,
} = useWorkspaceProfiles();
const profilePaneLimit = computed(
    () => resolvedProfile.value.workspace.desktopPaneLimit
);
const multiPane = useMultiPane({
    initialThreadId: props.initialThreadId,
    maxPanes: profilePaneLimit,
    onFlushDocument: async (id) => {
        await captureDocumentEditor(id);
        await flushDocument(id);
    },
    minPaneWidth: 280,
    maxPaneWidth: 2000,
    allowMultiplePanes: computed(
        () => !isMobile.value && profilePaneLimit.value > 1
    ),
});

// ---------------- Multi-pane ----------------
const {
    panes,
    activePaneIndex,
    canAddPane,
    newWindowTooltip,
    addPane,
    closePane,
    swapAdjacentPanes,
    setActive,
    focusPrev,
    focusNext,
    setPaneThread,
    loadMessagesFor,
    ensureAtLeastOne,
    newPaneForApp,
    setPaneApp,
    updatePane,
    getPaneWidth,
    handleResize,
    persistPaneWidths,
    recalculateWidthsForContainer,
    paneWidths,
} = multiPane;

interface MountedPaneView {
    visibleThreadId?: string;
    captureDraft?: () => void;
    captureViewState?: () => { scroll: WorkspaceTabScrollState };
    restoreViewState?: (state: { scroll?: WorkspaceTabScrollState }) => Promise<void>;
    scrollToMessage?: (target: { threadId: string; messageId: string; generation: number }) => void;
    compactThread?: () => Promise<void>;
}
const paneComponentRefs = shallowReactive(new Map<string, MountedPaneView>());
const chatPoolWorkspaceGeneration = ref(getWorkspaceGeneration());
useDocumentSaveHooks(multiPane);
const workspaceTabDrafts = useWorkspaceTabDrafts();
const workspaceTabHost = useWorkspaceTabHost(multiPane);
const workspaceTabs = useWorkspaceTabs({
    host: workspaceTabHost,
    paneLimit: profilePaneLimit,
    isMobile,
    workspaceId: () => (process.client ? getActiveWorkspaceId() : null),
    profileId: () => resolvedProfile.value.id,
    canReuseActiveBlank(tabId) {
        captureTabDraft(tabId);
        if (typeof getPanePendingPrompt(tabId) === 'string') return false;
        if (!workspaceTabDrafts.isLoaded(tabId)) return false;
        return !hasUnsentDraft(workspaceTabDrafts.read(tabId));
    },
    async captureOutgoing(tabId, paneId) {
        const tab = workspaceTabs.state.value.tabs.find((entry) => entry.id === tabId);
        if (!tab) return;
        if (tab.resource.kind === 'document') {
            const session = getDocumentEditorSession({ paneId, tabId });
            if (!session) return;
            workspaceTabs.updateRuntime(tabId, { status: 'saving' });
            try {
                session.captureContent();
                await session.ensureLocalDurability();
                workspaceTabs.updateRuntime(tabId, {
                    status: 'idle',
                    viewState: {
                        ...workspaceTabs.state.value.runtime.get(tabId)?.viewState,
                        document: session.captureViewState(),
                    },
                });
            } catch (error) {
                workspaceTabs.updateRuntime(tabId, {
                    status: 'error',
                    errorMessage:
                        presentError(error, { fallbackMessage: 'Document changes could not be saved locally' }).message,
                });
                throw error;
            }
            return;
        }
        // A transient tail has no stable full-history scroll coordinates.
        if (chatPanePools.value.get(paneId)?.active?.props.recentMessages) return;
        const view = getPaneComponentRef(paneId)?.captureViewState?.();
        if (view) {
            workspaceTabs.updateRuntime(tabId, {
                viewState: {
                    ...workspaceTabs.state.value.runtime.get(tabId)?.viewState,
                    chatScroll: view.scroll,
                },
            });
        }
    },
    async restoreIncoming(tabId, paneId) {
        const tab = workspaceTabs.state.value.tabs.find((entry) => entry.id === tabId);
        const viewState = workspaceTabs.state.value.runtime.get(tabId)?.viewState;
        if (!tab || !viewState) return;
        if (tab.resource.kind === 'document' && viewState.document) {
            const session = await waitForDocumentEditorSession({ paneId, tabId });
            await session?.restoreViewState(viewState.document);
            return;
        }
        await getPaneComponentRef(paneId)?.restoreViewState?.({
            scroll: viewState.chatScroll,
        });
    },
    async filterRestoredTabs(tabs) {
        const threadIds = tabs.flatMap((tab) =>
            tab.resource.kind === 'chat' && tab.resource.threadId
                ? [tab.resource.threadId]
                : []
        );
        const documentIds = tabs.flatMap((tab) =>
            tab.resource.kind === 'document' ? [tab.resource.documentId] : []
        );
        const db = getDb();
        const [threads, documents] = await Promise.all([
            threadIds.length ? db.threads.bulkGet(threadIds) : Promise.resolve([]),
            documentIds.length ? db.posts.bulkGet(documentIds) : Promise.resolve([]),
        ]);
        const availableThreads = new Set(
            threads.flatMap((thread) =>
                thread && !thread.deleted ? [thread.id] : []
            )
        );
        const availableDocuments = new Set(
            documents.flatMap((document) =>
                document &&
                isVisibleWorkspaceItem(document) &&
                document.postType === 'doc'
                    ? [document.id]
                    : []
            )
        );
        return tabs
            .filter((tab) => {
                if (tab.resource.kind === 'chat') {
                    return !tab.resource.threadId || availableThreads.has(tab.resource.threadId);
                }
                if (tab.resource.kind === 'document') {
                    return availableDocuments.has(tab.resource.documentId);
                }
                // App availability can be asynchronous during plugin boot. Keep
                // its descriptor and let the existing unknown-app fallback show
                // rather than silently losing a local session entry.
                return true;
            })
            .map((tab) => tab.id);
    },
    onError(error, context) {
        if (error instanceof DocumentConflictError) {
            toast.add({
                id: 'workspace-document-conflict',
                title: 'Save your edits before leaving',
                description: 'Choose “Save local copy and reload” in the document, then select the tab again.',
                color: 'warning',
            });
            return;
        }
        console.error(`[workspace-tabs] ${context.action} failed`, error);
        toast.add({
            title: context.action === 'close' ? 'Could not close tab' : 'Tab switch failed',
            description: 'Your current content remains open. ' + (presentError(error, { fallbackMessage: 'Please try again.' }).message),
            color: 'error',
        });
    },
    onPersistenceIssue(issue) {
        const id = `workspace-tabs-persistence-${issue.kind}`;
        if (issue.kind === 'corrupt_layout') {
            // Stays until the user decides what to do with the unreadable original.
            toast.add({
                id,
                title: 'Saved tab layout was unreadable',
                description: issue.message,
                color: 'warning',
                duration: 0,
                // The notice can outlive a workspace or profile switch, so its actions
                // are bound to the layout it was raised for, not the active one.
                actions: issue.backupKept
                    ? [
                          { label: 'Download original', onClick: () => downloadCorruptLayoutBackup(issue.key) },
                          {
                              label: 'Discard original',
                              onClick: () => {
                                  workspaceTabs.discardCorruptLayoutBackup(issue.key);
                                  toast.remove(id);
                              },
                          },
                      ]
                    : [],
            });
            return;
        }
        toast.add({
            id,
            title: 'Tab layout could not be saved',
            description: 'Your open tabs will not be restored after a reload. Storage may be full or blocked.',
            color: 'warning',
            duration: 0,
            actions: [
                {
                    label: 'Retry',
                    onClick: () => {
                        if (workspaceTabs.retryPersistence()) toast.remove(id);
                    },
                },
            ],
        });
    },
});
// Failed draft writes retain only memory; failed layout writes make a new
// tab's durable draft unreachable. Neither is safe to acknowledge on unload.
if (import.meta.client) {
    useEventListener(window, 'beforeunload', (event: BeforeUnloadEvent) => {
        if (!workspaceTabsEnabled.value) return;
        if (props.routeSync) backupReloadTab();
        const layoutSaved = workspaceTabs.persistenceStatus.value === 'ok' || workspaceTabs.retryPersistence();
        if (layoutSaved && !workspaceTabDrafts.saveFailed.value && !workspaceTabDrafts.needsUnloadConfirmation()) return;
        event.preventDefault();
        event.returnValue = '';
    });
}
/** Saves the unreadable tab layout the persistence layer copied aside, so it can be inspected or reported. */
function downloadCorruptLayoutBackup(layoutKey: string): void {
    const raw = workspaceTabs.getCorruptLayoutBackup(layoutKey);
    if (!raw) return;
    const url = URL.createObjectURL(new Blob([raw], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'or3-tab-layout-backup.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
}
const workspaceScopeId = ref<string | null>(
    process.client ? getActiveWorkspaceId() : null
);
const { data: deepLinkSession, applyWorkspaceHome } = useSessionContext({ autoLoad: false });
const deepLinkCloudAccess = useCloudAccess();
const deepLinkOfflineWorkspace = useOfflineWorkspace();
const deepLinkOnline = ref(!import.meta.client || navigator.onLine);
const deepLinkGate = useDeepLinkSyncGate();
const deepLinkProgress = deepLinkGate.progress;
const deepLinkScope = computed(() => {
    if (!import.meta.client || runtimeConfig.public.sync?.enabled !== true) return null;
    const workspaceId = workspaceScopeId.value;
    if (!workspaceId) return null;
    const { session, appAccessAllowed } = deepLinkSession.value ?? {};
    if (deepLinkCloudAccess.value && appAccessAllowed !== false && session?.authenticated === true &&
        session.user?.id && session.workspace?.id === workspaceId) {
        return { workspaceId, principalId: session.user.id, role: session.role, allowColdWait: true };
    }
    // The offline workspace plugin binds only a previously verified account.
    // Retain an existing download there, but don't invent a cold sync for an
    // arbitrary missing local link while the user can't contact Cloud.
    const offline = deepLinkOfflineWorkspace.value;
    if (offline?.workspaceId === workspaceId && appAccessAllowed !== false) {
        return { workspaceId, principalId: offline.userId, role: offline.role, allowColdWait: false };
    }
    return null;
});
const workspaceBootstrapStatusRef = ref<InstanceType<typeof WorkspaceBootstrapStatus> | null>(null);
const bootstrapDatabase = shallowRef(getDb());
const workspaceBootstrapStatus = useWorkspaceBootstrapStatus(deepLinkScope, () => deepLinkOnline.value, () => bootstrapDatabase.value);
const bootstrapWorkspaceName = computed(() => {
    const workspace = deepLinkSession.value?.session?.workspace;
    return workspace?.id === deepLinkScope.value?.workspaceId ? workspace?.name : undefined;
});
const deepLinkScopeKey = computed(() => {
    const scope = deepLinkScope.value;
    return scope ? JSON.stringify([scope.workspaceId, scope.principalId, scope.role]) : '';
});
watch([() => route.path, deepLinkScopeKey], deepLinkGate.cancel, { flush: 'sync' });
const deepLinkDocumentPreview = useDeepLinkDocumentPreview(() => {
    const progress = deepLinkProgress.value;
    const scope = deepLinkScope.value;
    const auth = deepLinkSession.value;
    if (!deepLinkOnline.value || progress?.target.kind !== 'doc' || !scope?.allowColdWait ||
        !scope.role || auth?.documentPreviewCapability !== 'v1' ||
        getActiveWorkspaceId() !== scope.workspaceId) return null;
    return { workspaceId: scope.workspaceId, principalId: scope.principalId, documentId: progress.target.id,
        authorizationRevision: auth.session?.authorizationRevision, role: scope.role, path: route.path };
});
const deepLinkMountPending = ref(false);
if (import.meta.client) {
    const updateOnline = () => { deepLinkOnline.value = navigator.onLine; };
    useEventListener(window, 'online', updateOnline);
    useEventListener(window, 'offline', updateOnline);
}

async function waitForLinkedRecord(kind: 'doc' | 'chat', id: string) {
    const scope = deepLinkScope.value;
    const binding = deepLinkScopeKey.value;
    const path = route.path;
    return scope ? deepLinkGate.waitForCoverage(getDb, scope, { kind, id }, scope.allowColdWait,
        () => route.path === path && deepLinkScopeKey.value === binding &&
            getActiveWorkspaceId() === scope.workspaceId) : 'ready';
}

let activeWorkspaceTabsScope = '';
const { transitioning: workspaceTabsTransitioning, run: runTabTransition } = useWorkspaceTabTransition();
registerWorkspaceDraftCapture(() => {
    for (const pane of panes.value) getPaneComponentRef(pane.id)?.captureDraft?.();
});
const disposeWorkspaceScopeSubscription = process.client
    ? subscribeActiveWorkspaceDb(({ newWorkspaceId, generation }) => {
          settledChatViewTabs.clear();
          chatPoolWorkspaceGeneration.value = generation;
          bootstrapDatabase.value = getDb();
          workspaceScopeId.value = newWorkspaceId;
          if (workspaceTabsReady.value && workspaceTabsEnabled.value) {
              requestWorkspaceTabsScope(
                  newWorkspaceId,
                  resolvedProfile.value.id
              );
          }
      })
    : () => undefined;

function requestWorkspaceTabsScope(
    workspaceId: string | null,
    profileId: string
): void {
    const scope = `${workspaceId ?? 'local'}\0${profileId}`;
    if (scope === activeWorkspaceTabsScope) return;
    activeWorkspaceTabsScope = scope;
    void runTabTransition(
        () => workspaceTabs.switchScope(workspaceId, profileId),
        () => {
            hasSyncedInitial.value = true;
            updateUrl(true);
        },
        () => {
            activeWorkspaceTabsScope = '';
            toast.add({
                title: 'Workspace tabs could not be restored',
                description: 'Reload the workspace to try again.',
                color: 'warning',
            });
        }
    );
}

watch(
    [workspaceScopeId, () => resolvedProfile.value.id, workspaceProfilePending],
    ([workspaceId, profileId, profilePending]) => {
        if (
            !workspaceTabsReady.value ||
            !workspaceTabsEnabled.value ||
            profilePending
        ) {
            return;
        }
        requestWorkspaceTabsScope(workspaceId, profileId);
    }
);
const workspaceTabMetadata = useWorkspaceTabMetadata({
    tabs: () => workspaceTabsEnabled.value && !workspaceTabsTransitioning.value
        ? workspaceTabs.tabs.value : [],
    updateCachedTitle: workspaceTabs.updateCachedTitle,
});
// Keep private agent titles in the rendered tabs, outside workspace persistence.
const displayTabs = computed(() => workspaceTabs.tabs.value.map(tab =>
    tab.resource.kind === 'app' && tab.resource.appId === AGENT_PANE
        ? { ...tab, cachedTitle: workspaceTabMetadata.titleFor(tab).title }
        : tab
));
// A chat or document save refreshes title metadata. Keep the tab strip
// from remeasuring every tab when its icons and images are unchanged.
function tabAssets(field: 'icon' | 'image') {
    return computed<Map<string, string | undefined>>((previous) => {
        const metadata = workspaceTabMetadata.metadata;
        if (previous && previous.size === metadata.size) {
            const ids = previous.keys();
            let unchanged = true;
            for (const [id, tab] of metadata) {
                if (ids.next().value !== id || previous.get(id) !== tab[field]) {
                    unchanged = false;
                    break;
                }
            }
            if (unchanged) return previous;
        }
        return new Map([...metadata].map(([id, tab]) => [id, tab[field]]));
    });
}
const workspaceTabIcons = tabAssets('icon');
const workspaceTabImages = tabAssets('image');

const themePlugin = useNuxtApp().$theme as ThemePlugin | undefined;
const {
    sidebarExpandedComponent,
    sidebarCollapsedComponent,
    dashboardModalComponent,
    systemPromptsModalComponent,
    sidebarToggleButtonProps,
    newPaneButtonProps,
    themeToggleButtonProps,
    notificationButtonProps,
    headerActionButtonProps,
    paneCloseButtonProps,
} = usePageShellTheme(themePlugin);

// Dashboard, settings pages, and command palette load on demand when opened
// instead of injecting their scripts and stylesheets during initial boot.

const {
    paneContainerRef,
    onPaneResizeStart,
    onPaneResizeKeydown,
} = usePaneResizeController({
    paneCount: () => panes.value.length,
    paneWidths,
    isMobile,
    minPaneWidth,
    recalculateWidths: recalculateWidthsForContainer,
    resize: handleResize,
    persist: persistPaneWidths,
});

// Pane navigation with Shift+Arrow keys (using VueUse)
const keys = useMagicKeys();
const shiftLeft = keys['Shift+ArrowLeft'] ?? ref(false);
const shiftRight = keys['Shift+ArrowRight'] ?? ref(false);

// Navigate to previous pane with Shift+Left
whenever(shiftLeft, () => {
    // Only work when multiple panes exist
    if (panes.value.length <= 1) return;

    // Don't interfere if user is editing content
    const activeEl = document.activeElement as HTMLElement;
    if (
        activeEl &&
        (activeEl.isContentEditable ||
            activeEl.tagName === 'INPUT' ||
            activeEl.tagName === 'TEXTAREA')
    ) {
        return;
    }

    focusPrev(activePaneIndex.value);
});

// Navigate to next pane with Shift+Right
whenever(shiftRight, () => {
    // Only work when multiple panes exist
    if (panes.value.length <= 1) return;

    // Don't interfere if user is editing content
    const activeEl = document.activeElement as HTMLElement;
    if (
        activeEl &&
        (activeEl.isContentEditable ||
            activeEl.tagName === 'INPUT' ||
            activeEl.tagName === 'TEXTAREA')
    ) {
        return;
    }

    focusNext(activePaneIndex.value);
});

// ---------------- Pane Component Resolution ----------------

/**
 * Resolve the component to render for a pane based on its mode.
 * Returns the appropriate component for built-in modes or registered custom apps.
 */
// Cache the core views that support deactivation.
// Nuxt names components by folder: documents/DocumentEditor.vue is
// DocumentsDocumentEditor.
const CACHED_PANE_VIEWS = ['DocumentsDocumentEditor', 'ShopPane', 'ShopMyPluginsPane'];

function resolvePaneComponent(pane: PaneState): Component {
    // Built-in: chat
    if (pane.mode === 'chat') {
        if (import.meta.dev) {
            console.debug('[PageShell] resolve component: chat');
        }
        const active = themePlugin?.activeComponents.value['chat-page'];
        return !active || active === CORE_APP_COMPONENT_DEFAULTS['chat-page']
            ? ChatContainer
            : active;
    }

    // Built-in: doc (lazy loaded)
    if (pane.mode === 'doc') {
        if (!documentsEnabled.value) {
            if (import.meta.dev) {
                console.debug('[PageShell] doc mode disabled, using PaneUnknown');
            }
            return PaneUnknown;
        }
        if (import.meta.dev) {
            console.debug('[PageShell] resolve component: doc');
        }
        return (
            themePlugin?.activeComponents.value['document-editor'] ??
            CORE_APP_COMPONENT_DEFAULTS['document-editor']
        );
    }

    // Custom pane app
    const app = listPaneApps.value.find((entry) => entry.id === pane.mode);
    if (import.meta.dev && !app?.component) {
        console.warn('[PageShell] Missing component for pane mode', pane.mode);
    }
    if (app?.component) {
        if (import.meta.dev) {
            console.debug(
                '[PageShell] resolve component: custom',
                pane.mode,
                app.component
            );
        }
        return app.component as Component;
    }

    // Fallback for unknown modes
    if (import.meta.dev) {
        console.debug('[PageShell] resolve component: unknown', pane.mode);
    }
    return PaneUnknown;
}

/**
 * Build props object for the pane component.
 * Built-in panes get their specific props, custom panes get a generic contract.
 */
function buildPaneProps(
    pane: PaneState,
    paneIndex: number
): Record<string, any> {
    // The fallback needs the mode even while a custom app is still registering.
    if (
        (pane.mode === 'doc' && !documentsEnabled.value) ||
        (pane.mode !== 'chat' && pane.mode !== 'doc' &&
            !listPaneApps.value.some((entry) => entry.id === pane.mode && entry.component))
    ) {
        return { mode: pane.mode };
    }

    // Built-in: chat
    if (pane.mode === 'chat') {
        return {
            messageHistory: pane.messages,
            threadId: pane.threadId,
            paneId: pane.id,
            tabId: chatViewTabId(pane),
        };
    }

    // Built-in: doc
    if (pane.mode === 'doc') {
        return pane.documentId
            ? {
                  documentId: pane.documentId,
                  paneId: pane.id,
                  tabId: tabIdForPane(pane.id),
              }
            : {};
    }

    // Custom pane app - provide generic contract
    const app = getPaneApp(pane.mode);
    const panePluginApi =
        (
            globalThis as typeof globalThis & {
                __or3PanePluginApi?: PanePluginApi;
            }
        ).__or3PanePluginApi ?? null;
    if (import.meta.dev) {
        console.debug('[PageShell] build props for custom pane', {
            paneId: pane.id,
            mode: pane.mode,
            recordId: pane.documentId ?? null,
            hasPostApi: !!panePluginApi?.posts,
        });
    }
    const shopTab = isShopPane(pane.mode) ? shopPaneTab(pane) : undefined;
    return {
        paneId: pane.id,
        tabId: shopTab?.id ?? tabIdForPane(pane.id),
        recordId: pane.documentId ?? null,
        postType: app?.postType ?? pane.mode,
        postApi: panePluginApi?.posts ?? null,
        ...((pane.mode === AGENT_PANE || pane.mode === CLOUD_PANE) && {
            focused: paneIndex === activePaneIndex.value && !showDashboardModal.value,
        }),
        ...(shopTab && { focused: paneIndex === activePaneIndex.value && shopTab.id === tabIdForPane(pane.id) }),
    };
}

function tabIdForPane(paneId: string): string {
    return workspaceTabs.state.value.paneBindings.get(paneId) ?? paneId;
}

// A pane's binding moves to the incoming tab before that tab's thread has
// loaded. The chat view (and the tab id it saves drafts and status under)
// follows only once the pane shows the bound tab's thread, so the outgoing
// view never adopts the incoming tab. Reconciled bindings settle the same way.
const PANE_VIEW_CACHE_SIZE = 6;
const MOBILE_PANE_VIEW_CACHE_SIZE = 4;
const CachedChatPane = defineComponent({
    props: { active: Boolean, covered: Boolean },
    setup(props, { slots }) {
        provideCachedViewActivity(toRef(props, 'active'));
        return () => {
            const hidden = !props.active || props.covered;
            return h('div', {
                class: ['workspace-pane-cached-view', { 'workspace-pane-cached-hidden': hidden }],
                inert: hidden,
            }, slots.default?.());
        };
    },
});
function isCoreChatPane(pane: PaneState): boolean {
    return pane.mode === 'chat' && resolvePaneComponent(pane) === ChatContainer;
}

const chatPanePools = shallowRef(new Map<string, ChatPanePool>());
// A cold tab can display its own chat before the pane commits its route.
// Keep the thread and its draft owner together for all visible chat actions.
function visibleChatTarget(pane: PaneState) {
    const active = chatPanePools.value.get(pane.id)?.active;
    return active?.props ?? { threadId: pane.threadId, tabId: tabIdForPane(pane.id) };
}

const activity = useWorkspaceActivity(
    workspaceTabs,
    () => workspaceScopeId.value,
    () => deepLinkOfflineWorkspace.value?.userId ?? resolveNotificationUserId(deepLinkSession.value?.session),
    () => {
        const pane = panes.value[activePaneIndex.value];
        if (!showDashboardModal.value && pane?.mode === 'chat') return visibleChatTarget(pane).threadId || undefined;
    },
    () => workspaceTabsEnabled.value
);
provide(resourceStatusKey, activity.resourceStatus);
provide('or3:open-activity', computed(() => dashboardEnabled.value
    ? () => openDashboardPage(ACTIVITY_DASHBOARD_APP_ID, 'overview') : undefined));

interface ChatPaneEntry {
    key: number;
    tabId: string;
    lastUsed: number;
    props: { paneId: string; tabId: string; threadId: string } & (
        | { messageHistory: PaneState['messages']; recentMessages?: never }
        | { recentMessages: PaneState['messages']; messageHistory?: never; openingPending?: Promise<boolean | undefined> }
    );
    instance?: MountedPaneView;
}
interface ChatPanePool {
    entries: ChatPaneEntry[];
    active?: ChatPaneEntry;
}
let chatViewKey = 0;
let chatViewUse = 0;
const settledChatViewTabs = new Map<string, string>();
function chatViewTabId(pane: PaneState): string {
    const tabId = tabIdForPane(pane.id);
    if (!workspaceTabsEnabled.value) return tabId;
    const tab = workspaceTabs.state.value.tabs.find(entry => entry.id === tabId);
    // The thread is assigned in the same tick as its history; the pending
    // marker clears a tick later, too late to keep the outgoing view intact.
    if (tab?.resource.kind === 'chat' && (tab.resource.threadId ?? '') === (pane.threadId || '')) {
        settledChatViewTabs.set(pane.id, tab.id);
    }
    return settledChatViewTabs.get(pane.id) ?? tabId;
}

function previewChatProps(pane: PaneState): ChatPaneEntry['props'] | undefined {
    const preview = pane.historyPreview;
    if (!preview || preview.threadId !== pane.pendingThreadId) return;
    const tabId = tabIdForPane(pane.id);
    const tab = workspaceTabs.state.value.tabs.find(entry => entry.id === tabId);
    // Avoid a jump to the bottom when the tab has a saved reading position.
    if (workspaceTabs.state.value.runtime.get(tabId)?.viewState?.chatScroll?.mode === 'anchor') return;
    // A preview must never adopt the outgoing tab's draft.
    if (tab?.resource.kind === 'chat' && tab.resource.threadId === preview.threadId)
        return { paneId: pane.id, tabId, threadId: preview.threadId, recentMessages: preview.messages, openingPending: preview.openingPending };
}

watch(() => ({
    scope: `${chatPoolWorkspaceGeneration.value}:${resolvedProfile.value.id}`,
    starting: activity.startingThreads.value,
    size: isMobile.value ? MOBILE_PANE_VIEW_CACHE_SIZE : PANE_VIEW_CACHE_SIZE,
    tabs: workspaceTabsEnabled.value ? workspaceTabs.tabs.value : undefined,
    panes: panes.value.map(pane => ({
        id: pane.id,
        preview: previewChatProps(pane),
        chat: isCoreChatPane(pane) ? {
            paneId: pane.id,
            tabId: chatViewTabId(pane),
            threadId: pane.threadId,
            messageHistory: pane.messages,
        } : undefined,
    })),
}), ({ scope, size, tabs, starting, panes: views }, previous) => {
    const openChats = tabs && new Set(tabs.filter(tab => tab.resource.kind === 'chat').map(tab => tab.id));
    const next = new Map<string, ChatPanePool>();
    for (const { id, chat: settled, preview } of views) {
        const old = scope === previous?.scope ? chatPanePools.value.get(id) : undefined;
        // Keep a cached tab's exact reading position until its refresh arrives.
        const cached = preview && old?.entries.find(entry => entry.tabId === preview.tabId);
        const chat = settled && preview && (!cached || cached.props.recentMessages) ? preview : settled;
        const isOpen = (tabId: string) => openChats?.has(tabId) || tabId === id && chat?.tabId === id;
        // A saved turn can still be preparing its provider request. Keep its
        // hidden owner until the stream can safely detach, even on a fast close.
        const entries = old?.entries.filter(entry =>
            (!entry.props.recentMessages || entry.tabId === chat?.tabId) &&
            (isOpen(entry.tabId) || starting.has(entry.props.threadId))) ?? [];
        let active: ChatPaneEntry | undefined;
        if (chat && isOpen(chat.tabId)) {
            active = entries.find(entry => entry.tabId === chat.tabId);
            if (!active) {
                active = shallowReactive<ChatPaneEntry>({ key: ++chatViewKey, tabId: chat.tabId, lastUsed: 0, props: chat });
                entries.push(active);
            }
            if (active !== old?.active) active.lastUsed = ++chatViewUse;
            active.props = chat;
        }
        while (entries.length > size) {
            const candidates = entries.filter(entry => entry !== active && !starting.has(entry.props.threadId));
            if (!candidates.length) break;
            const oldest = candidates.reduce((left, right) => left.lastUsed < right.lastUsed ? left : right);
            entries.splice(entries.indexOf(oldest), 1);
        }
        // Render order stays fixed even when recency changes. Moving a cached
        // node in the DOM would disturb the virtual scroller's live position.
        if (entries.length) next.set(id, { entries, active });
    }
    for (const id of settledChatViewTabs.keys()) {
        if (!views.some(view => view.id === id)) settledChatViewTabs.delete(id);
    }
    chatPanePools.value = next;
}, { immediate: true });

function isShopPane(mode: string): boolean {
    return mode === SHOP_PANE_ID || mode === MY_PLUGINS_PANE_ID;
}

const shopSessionVersion = useShopSessionVersion();
const shopListingIntent = useShopListingIntent();
const shopViewIntent = useShopViewIntent();
const shopTabViews = useShopTabViews();
const shopTabKeys = new Map<string, { paneId: string; version: number }>();
let nextShopTabVersion = 0;
watch(workspaceTabs.tabs, (tabs) => {
    for (const tabId of shopTabKeys.keys()) {
        if (tabs.some((tab) => tab.id === tabId && tab.resource.kind === 'app' && isShopPane(tab.resource.appId))) continue;
        shopTabKeys.delete(tabId);
        shopTabViews.value.delete(tabId);
        if (shopViewIntent.value?.tabId === tabId) shopViewIntent.value = null;
        const listing = shopListingIntent.value;
        if (typeof listing === 'object' && listing?.targetTabId === tabId) shopListingIntent.value = null;
    }
}, { flush: 'sync' });

const settledShopViewTabs = new WeakMap<PaneState, { id: string; mode: string; version: number }>();
function shopPaneTab(pane: PaneState) {
    const id = tabIdForPane(pane.id);
    if (!workspaceTabsEnabled.value) return { id, version: 0 };
    const tab = workspaceTabs.state.value.tabs.find((tab) => tab.id === id);
    if (tab?.resource.kind === 'app' && tab.resource.appId === pane.mode) {
        let key = shopTabKeys.get(id);
        // The tab may reopen with the same ID or move to another split.
        if (key?.paneId !== pane.id) {
            key = { paneId: pane.id, version: ++nextShopTabVersion };
            shopTabKeys.set(id, key);
        }
        const settled = { id, mode: pane.mode, version: key.version };
        settledShopViewTabs.set(pane, settled);
        return settled;
    }
    // Keep the outgoing tab's identity until the incoming view is bound.
    const settled = settledShopViewTabs.get(pane);
    return settled?.mode === pane.mode ? settled : { id: pane.id, version: 0 };
}

function paneViewKey(pane: PaneState): string {
    // Theme chat components are not cached: keep one instance that rebinds.
    if (pane.mode === 'chat') return 'chat';
    if (isShopPane(pane.mode)) {
        const tab = shopPaneTab(pane);
        return `app:${pane.mode}:${tab.id}:${tab.version}:${shopSessionVersion.value}`;
    }
    return pane.mode === 'doc' ? 'doc' : `app:${pane.mode}`;
}

function setPaneComponentRef(paneId: string, instance: unknown): void {
    if (instance) paneComponentRefs.set(paneId, instance as MountedPaneView);
    else paneComponentRefs.delete(paneId);
}

function getPaneComponentRef(paneId: string): MountedPaneView | undefined {
    const activeChat = chatPanePools.value.get(paneId)?.active;
    return activeChat ? activeChat.instance : paneComponentRefs.get(paneId);
}

function onPaneFocused(index: number): void {
    setActive(index);
    if (!workspaceTabsEnabled.value) return;
    const pane = panes.value[index];
    const tabId = pane && workspaceTabs.state.value.paneBindings.get(pane.id);
    if (tabId) void workspaceTabs.activateTab(tabId, 'pointer');
}

function onSwapAdjacentPanes(leftIndex: number): void {
    swapAdjacentPanes(leftIndex);
    if (workspaceTabsEnabled.value) workspaceTabs.flushPersistence();
}

function onWorkspaceTabActivate(
    tabId: string,
    reason: 'pointer' | 'keyboard'
): Promise<boolean> {
    const pane = panes.value[activePaneIndex.value];
    // The /docs landing view has no resource of its own. Its restored tab
    // remains selected, so clicking that tab must rebind its actual resource.
    const showingDocumentsLanding = pane?.mode === 'doc' && !pane.documentId;
    deepLinkGate.cancel();
    return workspaceTabs.activateTab(tabId, reason, showingDocumentsLanding);
}

function onWorkspaceTabClose(tabId: string): void {
    void closeWorkspaceTabs([tabId]);
}

function captureTabDraft(tabId: string): void {
    // Capture before checking: typing may still be inside the draft debounce.
    const paneId = [...workspaceTabs.state.value.paneBindings].find(([, id]) => id === tabId)?.[0];
    if (paneId) getPaneComponentRef(paneId)?.captureDraft?.();
}

function hasUnsentDraft(draft: WorkspaceChatTabDraft | undefined): boolean {
    return Boolean(draft && (
        draft.text.trim() || draft.attachments.length || draft.attachmentRefs?.length ||
        draft.missingAttachments?.length || draft.largeTextBlocks.length ||
        draft.quotes?.length || draft.composer?.pendingPromptId
    ));
}

async function closeWorkspaceTabs(tabIds: readonly string[]): Promise<void> {
    const scope = workspaceTabDrafts.scope();
    for (const tabId of tabIds) {
        const tab = workspaceTabs.tabs.value.find(item => item.id === tabId);
        if (!tab || isOnlyBlankChat(workspaceTabs.state.value, tabId)) continue;
        if (tab.resource.kind === 'chat') {
            try {
                if (!workspaceTabDrafts.isLoaded(tabId, scope)) await workspaceTabDrafts.load(tabId, scope);
                const current = workspaceTabDrafts.scope();
                if (current.key !== scope.key || current.db !== scope.db) return;
                if (isOnlyBlankChat(workspaceTabs.state.value, tabId)) continue;
                captureTabDraft(tabId);
                const draft = workspaceTabDrafts.read(tabId, scope);
                // The native editor can contain an edit before its first
                // input transaction or persisted draft reaches the store.
                const panel = document.querySelector(`.workspace-pane-cached-view[data-tab-id="${CSS.escape(tabId)}"]`);
                const liveText = panel?.querySelector('.chat-input-editor [contenteditable="true"]')?.textContent?.trim();
                const unsent = liveText || getPanePendingPrompt(tabId) || hasUnsentDraft(draft);
                if (unsent && !window.confirm('Discard the unsent draft in “' + (tab.cachedTitle || 'New chat') + '” and close this tab? Cancel keeps the draft open.')) return;
            } catch {
                toast.add({ title: 'Could not check the draft', description: 'The tab was kept open to protect your edits.', color: 'warning' });
                return;
            }
        }
        if (await workspaceTabs.closeTab(tabId)) {
            clearPanePendingPromptAfter(tabId, 6000);
            workspaceTabDrafts.discardAfter(tabId, 6000);
        }
    }
}

function closeOtherWorkspaceTabs(tabId: string): void {
    void closeWorkspaceTabs(
        workspaceTabs.tabs.value
            .filter((tab) => tab.id !== tabId)
            .map((tab) => tab.id)
    );
}

function closeWorkspaceTabsToRight(tabId: string): void {
    const index = workspaceTabs.tabs.value.findIndex((tab) => tab.id === tabId);
    if (index >= 0) {
        void closeWorkspaceTabs(
            workspaceTabs.tabs.value.slice(index + 1).map((tab) => tab.id)
        );
    }
}

// A member can leave chat open while the owner publishes from another device.
// Revalidate on an explicit new chat without delaying its composer or first paint.
function refreshNewChatHome(): void {
    const current = deepLinkSession.value;
    const userId = current?.session?.user?.id;
    const workspaceId = current?.session?.workspace?.id;
    if (!userId || !workspaceId || !current?.workspaceHome || deepLinkOfflineWorkspace.value) return;
    void $fetch<WorkspaceHomeSettings, '/api/workspaces/home'>('/api/workspaces/home', { query: { workspaceId }, retry: 0 })
        .then(settings => applyWorkspaceHome({ userId, workspaceId }, settings))
        .catch(() => { /* Keep the session-delivered home if this background read fails. */ });
}

function onWorkspaceNewSplit(): void {
    refreshNewChatHome();
    void workspaceTabs.newSplit();
}

function onWorkspaceNewTab(): void {
    refreshNewChatHome();
    void workspaceTabs.newTab();
}

async function onWorkspaceCreateTab(
    kind: WorkspaceNewTabCreateKind
): Promise<void> {
    if (kind === 'chat') {
        onWorkspaceNewTab();
        return;
    }
    if (kind === 'document') {
        await onNewDocument();
        return;
    }
    const app = getPaneApp(kind);
    if (!app?.newTab || !(app.newTab.isAvailable?.() ?? true)) return;
    try {
        const recordId = await app.newTab.createRecordId();
        if (!recordId || getPaneApp(kind) !== app) return;
        await workspaceTabs.openResource(
            {
                kind: 'app',
                appId: kind,
                recordId,
            },
            { allowDuplicate: true }
        );
    } catch (error) {
        toast.add({
            title: `Could not create ${app.label.toLowerCase()}`,
            description: presentError(error, { fallbackMessage: 'Could not complete this action. Please try again.' }).message,
            color: 'error',
        });
    }
}

function onWorkspaceTabReorder(tabId: string, destinationIndex: number): void {
    workspaceTabs.reorderTab(tabId, destinationIndex);
}

function activateRelativeWorkspaceTab(direction: 1 | -1): void {
    const tabs = workspaceTabs.tabs.value;
    const current = tabs.findIndex(
        (tab) => tab.id === workspaceTabs.activeTabId.value
    );
    if (!tabs.length || current < 0) return;
    const next = tabs[(current + direction + tabs.length) % tabs.length];
    if (next) void workspaceTabs.activateTab(next.id, 'command');
}

function openWorkspaceTabInSplit(tabId: string): void {
    void workspaceTabs.openTabInSplit(tabId);
}

const workspaceCopyableTabIds = computed(
    () =>
        new Set(
            workspaceTabs.tabs.value.flatMap((tab) =>
                (tab.resource.kind === 'chat' && tab.resource.threadId) ||
                tab.resource.kind === 'document'
                    ? [tab.id]
                    : []
            )
        )
);

// Chat and document tabs can be pinned to the sidebar.
function workspaceTabPin(tab: WorkspaceTab): { kind: PinKind; id: string } | null {
    if (tab.resource.kind === 'chat') return tab.resource.threadId ? { kind: 'thread', id: tab.resource.threadId } : null;
    return tab.resource.kind === 'document' ? { kind: 'document', id: tab.resource.documentId } : null;
}
const workspacePinnableTabIds = computed(
    () => new Set(workspaceTabs.tabs.value.filter((tab) => workspaceTabPin(tab)).map((tab) => tab.id))
);
const workspacePinnedTabIds = computed(
    () =>
        new Set(
            workspaceTabs.tabs.value
                .filter((tab) => {
                    const pin = workspaceTabPin(tab);
                    return pin && pinnedItems.isPinned(pin.kind, pin.id);
                })
                .map((tab) => tab.id)
        )
);
async function toggleWorkspaceTabPin(tabId: string): Promise<void> {
    const tab = workspaceTabs.tabs.value.find((entry) => entry.id === tabId);
    const pin = tab && workspaceTabPin(tab);
    if (!pin) return;
    try {
        await pinnedItems.toggle(pin.kind, pin.id);
    } catch {
        toast.add({ title: 'Could not update pin', color: 'warning' });
    }
}

async function copyWorkspaceTabLink(tabId: string): Promise<void> {
    const tab = workspaceTabs.tabs.value.find((entry) => entry.id === tabId);
    if (!tab || !import.meta.client) return;
    const path =
        tab.resource.kind === 'chat' && tab.resource.threadId
            ? `/chat/${tab.resource.threadId}`
            : tab.resource.kind === 'document'
              ? `/docs/${tab.resource.documentId}`
              : null;
    if (!path) return;
    try {
        if (!navigator.clipboard?.writeText) {
            throw new Error('Clipboard API is unavailable');
        }
        await navigator.clipboard.writeText(
            new URL(path, window.location.origin).href
        );
        toast.add({ title: 'Link copied', duration: 2500 });
    } catch {
        toast.add({
            title: 'Could not copy link',
            description: 'Your browser did not allow clipboard access.',
            color: 'warning',
        });
    }
}

function onPaneTabStatus(paneId: string, status: WorkspaceTabStatus, originTabId?: string): void {
    if (!workspaceTabsEnabled.value) return;
    const tabId = originTabId ?? workspaceTabs.state.value.paneBindings.get(paneId);
    if (tabId) workspaceTabs.updateRuntime(tabId, { status });
}

function onPaneTabTitle(paneId: string, title: string, originTabId?: string): void {
    if (!workspaceTabsEnabled.value) return;
    const tabId = originTabId ?? workspaceTabs.state.value.paneBindings.get(paneId);
    if (tabId) workspaceTabs.updateCachedTitle(tabId, title);
}

const newSplitTooltip = computed(() => {
    if (!canAddPane.value) return newWindowTooltip.value.replace('window', 'split');
    return 'New split';
});

// Active thread convenience (first pane for sidebar highlight)
const activeChatThreadId = computed(() => {
    const activePane = panes.value[activePaneIndex.value];
    return activePane?.mode === 'chat' ? visibleChatTarget(activePane).threadId || '' : '';
});

// --------------- Initializers ---------------

let validateToken = 0;
const shellMounted = ref(false);
const workspaceTabsReady = ref(false);
let applyingInitialPaneToken: number | null = null;

function resourceForPane(pane: PaneState) {
    if (pane.pendingThreadId !== undefined) return { kind: 'chat' as const, threadId: pane.pendingThreadId || null };
    if (pane.mode === 'chat') {
        return {
            kind: 'chat' as const,
            threadId: (pane.pendingThreadId ?? pane.threadId) || null,
        };
    }
    if (pane.mode === 'doc') {
        return pane.documentId
            ? { kind: 'document' as const, documentId: pane.documentId }
            : null;
    }
    return {
        kind: 'app' as const,
        appId: pane.mode,
        recordId: pane.documentId,
        // A record-less app is still a valid temporary instance in the tab
        // session, keyed to the stable runtime pane until it creates a record.
        instanceKey: pane.documentId ? undefined : pane.id,
    };
}

function reconcileWorkspaceTabsWithPanes(): void {
    if (!workspaceTabsEnabled.value) return;
    for (const pane of panes.value) {
        const resource = resourceForPane(pane);
        if (resource) {
            workspaceTabs.reconcilePaneResource(pane.id, resource, {
                replaceCurrent:
                    resource.kind === 'app' &&
                    getPaneApp(resource.appId)?.replaceRecordInCurrentTab === true,
            });
        }
    }
}

watch(
    () =>
        panes.value.map((pane) =>
            [
                pane.id,
                pane.mode,
                pane.threadId,
                pane.pendingThreadId ?? '',
                pane.documentId ?? '',
            ].join(':')
        ),
    () => {
        if (!workspaceTabsReady.value || !workspaceTabsEnabled.value || workspaceTabsTransitioning.value) return;
        const currentPaneIds = new Set(panes.value.map((pane) => pane.id));
        for (const paneId of workspaceTabs.state.value.paneBindings.keys()) {
            if (!currentPaneIds.has(paneId)) workspaceTabs.paneClosedExternally(paneId);
        }
        reconcileWorkspaceTabsWithPanes();
    },
    { flush: 'post' }
);

async function validateThread(id: string): Promise<ValidationStatus> {
    return validateDbRecordWithRetry({
        id,
        getRecord: (db, recordId) => db.threads.get(recordId),
        isValid: () => true,
        isDeleted: (record) => Boolean(record.deleted),
    });
}

async function validateDocument(id: string): Promise<ValidationStatus> {
    return validateDbRecordWithRetry({
        id,
        getRecord: (db, recordId) => db.posts.get(recordId),
        isValid: (record) => (record as any)?.postType === 'doc',
        isDeleted: (record) => Boolean((record as any)?.deleted),
    });
}

/** A link validated while saved tabs restored, so it is not checked twice. */
type LinkedValidation = { kind: 'chat' | 'doc'; id: string; result: Promise<ValidationStatus> };

/** True when the active tab is the resource and its pane already shows it. */
function activeTabShows(resource: WorkspaceResource): boolean {
    const state = workspaceTabs.state.value;
    const tab = state.tabs.find((entry) => entry.id === state.activeTabId);
    const pane = panes.value[activePaneIndex.value];
    if (!tab || !pane || !state.activePaneId || pane.id !== state.activePaneId ||
        state.paneBindings.get(state.activePaneId) !== tab.id) return false;
    if (resource.kind === 'chat') {
        return tab.resource.kind === 'chat' && tab.resource.threadId === resource.threadId &&
            pane.mode === 'chat' && pane.threadId === resource.threadId;
    }
    return resource.kind === 'document' && tab.resource.kind === 'document' &&
        tab.resource.documentId === resource.documentId &&
        pane.mode === 'doc' && pane.documentId === resource.documentId;
}

async function initInitial(preserveWorkspaceRestore = false, linkedValidation?: LinkedValidation, reloadTabId?: string) {
    if (!process.client) {
        hasSyncedInitial.value = true;
        return;
    }
    const pane = panes.value[0];
    if (!pane) {
        hasSyncedInitial.value = true;
        return;
    }
    const initialPath = route.path;
    const initialBinding = deepLinkScopeKey.value;
    const initialGeneration = getWorkspaceGeneration();
    const linkIsCurrent = () => !props.routeSync ||
        (route.path === initialPath && deepLinkScopeKey.value === initialBinding &&
         getWorkspaceGeneration() === initialGeneration);
    const initialThreadId = props.initialThreadId;
    const initialDocumentId = props.initialDocumentId;
    if (preserveWorkspaceRestore && reloadTabId && reloadTabId === workspaceTabs.activeTabId.value) {
        hasSyncedInitial.value = true;
        updateUrl();
        return;
    }
    if (initialThreadId) {
        if (props.validateInitial) {
            pane.validating = true;
            const token = ++validateToken;
            try {
                const result = await (linkedValidation?.kind === 'chat' && linkedValidation.id === initialThreadId
                    ? linkedValidation.result : validateThread(initialThreadId));
                if (token !== validateToken || !linkIsCurrent()) {
                    return; // Newer validation in flight
                }
                if (result !== 'found') {
                    redirectNotFound('chat');
                    return;
                }
            } finally {
                if (token === validateToken) {
                    pane.validating = false;
                }
            }
        }
        if (!linkIsCurrent()) return;
        if (workspaceTabsEnabled.value) {
            const resource = { kind: 'chat', threadId: initialThreadId } as const;
            // Restore may already have bound the link to the active pane.
            if (!preserveWorkspaceRestore || !activeTabShows(resource)) {
                await workspaceTabs.openResource(resource);
            }
        } else {
            try {
                await setPaneThread(0, initialThreadId);
            } finally {
                pane.validating = false;
            }
            pane.mode = 'chat';
        }
        if (!linkIsCurrent()) return;
        hasSyncedInitial.value = true;
        updateUrl(true);
        return;
    }
    if (initialDocumentId) {
        if (!documentsEnabled.value) {
            await navigateTo('/chat', { replace: true });
            hasSyncedInitial.value = true;
            return;
        }
        if (props.validateInitial) {
            pane.validating = true;
            const token = ++validateToken;
            try {
                const result = await (linkedValidation?.kind === 'doc' && linkedValidation.id === initialDocumentId
                    ? linkedValidation.result : validateDocument(initialDocumentId));
                if (token !== validateToken || !linkIsCurrent()) {
                    return; // Newer validation in flight
                }
                if (result !== 'found') {
                    redirectNotFound('doc');
                    return;
                }
            } finally {
                if (token === validateToken) {
                    pane.validating = false;
                }
            }
        }
        if (!linkIsCurrent()) return;
        if (workspaceTabsEnabled.value) {
            const resource = { kind: 'document', documentId: initialDocumentId } as const;
            if (!preserveWorkspaceRestore || !activeTabShows(resource)) {
                await workspaceTabs.openResource(resource);
            }
        } else {
            pane.mode = 'doc';
            pane.documentId = initialDocumentId;
            pane.threadId = '';
            pane.validating = false;
        }
        if (!linkIsCurrent()) return;
        hasSyncedInitial.value = true;
        updateUrl(true);
        return;
    }
    if (workspaceTabsEnabled.value && preserveWorkspaceRestore) {
        // A direct /docs request means the documents landing view, even when
        // the saved workspace restores a different active tab.
        if (props.defaultMode === 'doc' && documentsEnabled.value) {
            const active = panes.value[activePaneIndex.value];
            if (active) {
                active.mode = 'doc';
                active.documentId = undefined;
                active.threadId = '';
            }
        }
        hasSyncedInitial.value = true;
        updateUrl(true);
        return;
    }
    // No ids: set default mode
    if (props.defaultMode === 'doc' && documentsEnabled.value) {
        pane.mode = 'doc';
        pane.documentId = undefined;
        pane.threadId = '';
    } else {
        pane.mode = 'chat';
    }
    hasSyncedInitial.value = true;
    updateUrl(true);
}

async function configureProfilePane(
    index: number,
    pane: WorkspaceProfileInitialPane
): Promise<void> {
    if (pane.id === 'chat') {
        updatePane(index, {
            mode: 'chat',
            documentId: undefined,
            threadId: '',
            messages: [],
            validating: false,
        });
        if (pane.recordId) await setPaneThread(index, pane.recordId);
        return;
    }
    if (pane.id === 'doc') {
        updatePane(index, {
            mode: 'doc',
            documentId: pane.recordId,
            threadId: '',
            messages: [],
            validating: false,
        });
        return;
    }
    await setPaneApp(index, pane.id, { recordId: pane.recordId });
}

function resourceForProfilePane(
    pane: WorkspaceProfileInitialPane,
    index: number
): WorkspaceResource | null {
    if (pane.id === 'chat') {
        return { kind: 'chat', threadId: pane.recordId ?? null };
    }
    if (pane.id === 'doc') {
        return pane.recordId
            ? { kind: 'document', documentId: pane.recordId }
            : null;
    }
    return {
        kind: 'app',
        appId: pane.id,
        recordId: pane.recordId,
        instanceKey: pane.recordId ? undefined : `profile-${index}-${pane.id}`,
    };
}

async function applyInitialPaneRequest(): Promise<void> {
    const request = initialPaneRequest.value;
    if (
        !shellMounted.value ||
        !request ||
        applyingInitialPaneToken === request.token
    ) {
        return;
    }
    applyingInitialPaneToken = request.token;
    try {
        if (props.initialThreadId || props.initialDocumentId) {
            await acknowledgeInitialPanes(request.token);
            return;
        }
        ensureAtLeastOne();
        const first = panes.value[0];
        const firstIsBlank =
            first?.mode === 'chat' &&
            !first.threadId &&
            !first.documentId &&
            first.messages.length === 0;
        if (!request.replaceExisting && !firstIsBlank) {
            await acknowledgeInitialPanes(request.token);
            return;
        }
        if (request.replaceExisting) {
            while (panes.value.length > 1) {
                await closePane(panes.value.length - 1);
            }
        }

        const requestedPanes = request.panes.slice(
            0,
            resolvedProfile.value.workspace.desktopPaneLimit
        );
        if (workspaceTabsEnabled.value && isMobile.value) {
            const first = requestedPanes[0];
            if (first) {
                await configureProfilePane(0, first);
                reconcileWorkspaceTabsWithPanes();
            }
            for (const [index, pane] of requestedPanes.slice(1).entries()) {
                const resource = resourceForProfilePane(pane, index + 1);
                if (!resource) continue;
                const opened = await workspaceTabs.openResource(resource, {
                    target: 'background',
                });
                if (opened.tabId) workspaceTabs.reorderTab(opened.tabId, index + 1);
            }
            setActive(0);
            await acknowledgeInitialPanes(request.token);
            return;
        }
        if (requestedPanes[0]) {
            await configureProfilePane(0, requestedPanes[0]);
        }
        for (const pane of requestedPanes.slice(1)) {
            if (!canAddPane.value) break;
            if (pane.id === 'chat' || pane.id === 'doc') {
                addPane();
                await configureProfilePane(panes.value.length - 1, pane);
            } else {
                await newPaneForApp(pane.id, {
                    initialRecordId: pane.recordId,
                });
            }
        }
        setActive(0);
        await acknowledgeInitialPanes(request.token);
    } catch (error) {
        console.error('[workspace-profiles] Initial pane application failed', error);
        toast.add({
            title: 'Layout setup incomplete',
            description:
                'Your profile is active, but its initial panes could not be opened.',
            color: 'warning',
        });
    } finally {
        applyingInitialPaneToken = null;
    }
}

watch(
    () => initialPaneRequest.value?.token,
    () => {
        void applyInitialPaneRequest();
    }
);

function redirectNotFound(kind: 'chat' | 'doc') {
    hasSyncedInitial.value = true;
    if (kind === 'chat') router.replace('/chat');
    else router.replace('/docs');
    // Signed out of Cloud (including an expired session's reload), the record
    // belongs to an account that is not loaded here, not a missing one.
    if (runtimeConfig.public.ssrAuthEnabled === true && emptySession.value?.session?.authenticated !== true) return;
    toast.add({
        title: 'Not found',
        description:
            kind === 'chat'
                ? 'This chat does not exist.'
                : 'This document does not exist.',
        color: 'error',
    });
}

// --------------- URL Sync ---------------
let routeTargetsInFlight = 0;
const workspaceTabSelectionPending = computed(() =>
    workspaceTabs.state.value.runtime.get(workspaceTabs.activeTabId.value)?.status === 'loading'
);

function rememberReloadTab(tabId?: string): void {
    const state = window.history.state;
    const previous = state?.or3ReloadTab;
    const scope = activeWorkspaceTabsScope;
    const path = window.location.pathname;
    if (tabId ? previous?.tabId === tabId && previous.scope === scope && previous.path === path : !previous) return;
    try {
        window.history.replaceState({
            ...state,
            or3ReloadTab: tabId ? { tabId, scope, path } : null,
        }, '');
    } catch {
        // The router and workspace can still operate when history writes fail.
    }
}

// Reloading while the router is still pushing the new URL can drop history.state.
// Keep the pending selection in this browser tab only, for the next load.
const reloadTabKey = 'or3:workspace-tabs:reload';
function backupReloadTab(): void {
    const intent = window.history.state?.or3ReloadTab;
    try {
        if (intent) sessionStorage.setItem(reloadTabKey, JSON.stringify(intent));
        else sessionStorage.removeItem(reloadTabKey);
    } catch { /* The history entry still works when session storage is blocked. */ }
}

function takeReloadTabId(): string | undefined {
    const history = router.options.history;
    let intent = history.state.or3ReloadTab;
    try {
        const backup = sessionStorage.getItem(reloadTabKey);
        sessionStorage.removeItem(reloadTabKey);
        if (!intent && backup) intent = JSON.parse(backup);
    } catch { /* Ignore unavailable or malformed session storage. */ }
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return;
    if (history.state.or3ReloadTab) history.replace(history.location, { or3ReloadTab: null });
    const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    const scope = `${workspaceScopeId.value ?? 'local'}\0${resolvedProfile.value.id}`;
    return navigation?.type === 'reload' &&
        intent.path === window.location.pathname && intent.scope === scope &&
        typeof intent.tabId === 'string' ? intent.tabId : undefined;
}

/** `replace` keeps focus moves between visible split panes out of history. */
function updateUrl(force = false, replace = false) {
    if (!process.client || !props.routeSync) return;
    if (routeTargetsInFlight || deepLinkMountPending.value || deepLinkProgress.value) return;
    if (!force && !hasSyncedInitial.value) return;
    // Prevent route sync from clobbering the OAuth callback path while the
    // OpenRouter token exchange page is mounting. The callback component
    // itself will redirect after finishing, so we should not rewrite here.
    const currentPath =
        typeof window !== 'undefined' ? window.location.pathname : '';
    if (currentPath.startsWith('/openrouter-callback')) return;
    const pane = panes.value[activePaneIndex.value];
    if (!pane) return;

    const isRecordPane = pane.mode === 'chat' || pane.mode === 'doc';
    // App panes (Files, plugins) have no route of their own. With saved tabs,
    // the bare /chat entry restores the active tab on reload, so a reload no
    // longer reopens the chat or document that was shown before the app.
    if (!isRecordPane && !workspaceTabsEnabled.value) return;

    const base = pane.mode === 'doc' ? '/docs' : '/chat';
    const id = !isRecordPane ? undefined : pane.mode === 'doc' ? pane.documentId : pane.threadId;
    const newPath = id ? `${base}/${id}` : base;
    const tabId = workspaceTabsEnabled.value ? workspaceTabs.activeTabId.value : undefined;
    const entryTabId = window.history.state?.or3TabId as string | undefined;
    if (currentPath === newPath && workspaceTabSelectionPending.value &&
        tabId && workspaceTabsReady.value && !workspaceTabsTransitioning.value) {
        // The outgoing pane still owns its URL. Save the new selection on
        // this entry before the Loading tab can be seen and reloaded.
        rememberReloadTab(tabId);
        return;
    }
    if (currentPath === newPath && entryTabId === tabId) {
        rememberReloadTab();
        return;
    }
    // The root entry point can become /chat while a dashboard deep link is
    // mounting. Keep its operation context through that one route rewrite.
    const params = new URLSearchParams(window.location.search);
    const dashboardQuery = !leavingDashboard && parseDashboardDeepLink(Object.fromEntries(params))
        ? Object.fromEntries(params) : undefined;
    // An invite link (`/?invite=`) is read by the auth provider's account
    // control after it mounts, so the token also survives this rewrite.
    const invite = params.get('invite');
    const query = dashboardQuery ?? (invite ? { invite } : {});
    // A new chat or document receiving its id, the boot rewrite and the
    // same tab re-recording its entry replace it. Desktop navigation
    // between resources adds a Back/Forward entry (see onRouteTarget).
    const binding = currentPath === '/' || (currentPath === newPath && (!entryTabId || entryTabId === tabId)) ||
        (entryTabId === tabId && currentPath === base && newPath.startsWith(`${base}/`));
    const location = {
        path: newPath,
        query,
        ...(dashboardQuery && { hash: window.location.hash }),
        state: { or3TabId: tabId, or3ReloadTab: null },
        force: true,
    };
    // Avoid a second history stack of tab selections on mobile.
    const replaceEntry = (isMobile.value && workspaceTabsEnabled.value) || force || replace || binding;
    void (replaceEntry ? router.replace(location) : router.push(location));
}

// Back/Forward and links (notifications, plugins) change the route of this
// same page instance. Show the entry's tab when it still holds that resource,
// otherwise open the resource, which finds or creates its tab.
async function onRouteTarget() {
    if (!props.routeSync || !shellActive.value || !hasSyncedInitial.value) return;
    rememberReloadTab();
    if (route.path === '/') { updateUrl(true); return; } // Home keeps the current tab.
    const kind = route.path === '/docs' || route.path.startsWith('/docs/') ? 'doc'
        : route.path === '/chat' || route.path.startsWith('/chat/') ? 'chat' : null;
    if (!kind) return;
    const id = typeof route.params.id === 'string' ? route.params.id : '';
    const pane = panes.value[activePaneIndex.value];
    const entryTabId = window.history.state?.or3TabId as string | undefined;
    const tab = workspaceTabsEnabled.value && entryTabId
        ? workspaceTabs.tabs.value.find(entry => entry.id === entryTabId) : undefined;
    const resource = tab?.resource;
    const holdsEntry = resource && (resource.kind === 'app' ? !id
        : resource.kind === 'document' ? kind === 'doc' && resource.documentId === id
        : kind === 'chat' && (resource.threadId ?? '') === id);
    routeTargetsInFlight++;
    try {
        if (id && (kind !== 'doc' || documentsEnabled.value)) {
            const path = route.path;
            const binding = deepLinkScopeKey.value;
            const readiness = await waitForLinkedRecord(kind, id);
            if (readiness === 'cancelled' || path !== route.path || binding !== deepLinkScopeKey.value) return;
            if (readiness === 'waited') {
                const result = await (kind === 'doc' ? validateDocument(id) : validateThread(id));
                if (path !== route.path || binding !== deepLinkScopeKey.value) return;
                if (result !== 'found') { redirectNotFound(kind); return; }
            }
        }
        if (tab && holdsEntry) {
            if (tab.id !== workspaceTabs.activeTabId.value || pane?.mode !== kind ||
                (kind === 'doc' ? pane.documentId ?? '' : pane.threadId || '') !== id)
                await workspaceTabs.activateTab(tab.id, 'command', true);
        } else if (pane?.mode === kind && (kind === 'doc' ? pane.documentId ?? '' : pane.threadId || '') === id) {
            return;
        } else if (id) {
            if (kind === 'doc') await onDocumentSelected(id);
            else if (workspaceTabsEnabled.value) await workspaceTabs.openResource({ kind: 'chat', threadId: id });
            else await setPaneThread(activePaneIndex.value, id);
        } else if (kind === 'chat') {
            if (workspaceTabsEnabled.value) await workspaceTabs.openResource({ kind: 'chat', threadId: null });
            else await setPaneThread(activePaneIndex.value, '');
        } else if (documentsEnabled.value && pane) {
            if (pane.mode === 'doc' && pane.documentId) {
                const id = pane.documentId;
                const binding = deepLinkScopeKey.value;
                try {
                    await saveBeforeLeavingDocument(id);
                } catch {
                    if (route.path === '/docs' && binding === deepLinkScopeKey.value) {
                        toast.add({ title: 'Document still open', description: documentSaveWarning, color: 'warning' });
                    }
                    return;
                }
                if (pane.documentId !== id || binding !== deepLinkScopeKey.value) return;
            }
            if (route.path !== '/docs' || panes.value[activePaneIndex.value] !== pane) return;
            pane.mode = 'doc';
            pane.documentId = undefined;
            pane.threadId = '';
        }
        await nextTick();
    } catch (error) {
        console.error('[workspace-tabs] Failed to apply navigation', error);
    } finally {
        routeTargetsInFlight--;
    }
}
// Opening or dismissing a dashboard changes only the query. It leaves the
// workspace resource alone. Same-path tab history is handled by popstate below.
watch(() => route.path, onRouteTarget);
if (import.meta.client) {
    const onHistoryPop = () => {
        if (window.location.pathname === route.path) void nextTick(onRouteTarget);
    };
    window.addEventListener('popstate', onHistoryPop);
    onUnmounted(() => window.removeEventListener('popstate', onHistoryPop));
}

const shellTitle = computed(() => {
    const appName = runtimeConfig.public?.branding?.appName || 'OR3';
    // The server only knows a blank tab; name it once saved tabs are restored.
    if (!props.routeSync || !workspaceTabsEnabled.value || !hasSyncedInitial.value) return appName;
    const tab = workspaceTabs.state.value.tabs.find(item => item.id === workspaceTabs.activeTabId.value);
    // Keep the agent transcript out of browser history.
    const title = tab?.resource.kind === 'app' && tab.resource.appId === AGENT_PANE
        ? 'Agent chat' : tab ? workspaceTabMetadata.titleFor(tab).title : '';
    return title ? `${title} · ${appName}` : appName;
});
useHead({ title: shellTitle });

watch(
    () => {
        const active = panes.value[activePaneIndex.value];
        if (!active) return '';
        const tabId = workspaceTabs.state.value.paneBindings.get(active.id) || '';
        return `${tabId}:${active.mode}:${active.threadId || ''}:${
            active.documentId || ''
        }:${workspaceTabSelectionPending.value}`;
    },
    () => updateUrl()
);

watch(
    () => activePaneIndex.value,
    () => updateUrl(false, true)
);

// Empty-chat creation is scoped to its originating pane/tab and workspace.
const emptySession = useLocalWorkspaceSession();
// The server renders a blank chat because saved tabs live in localStorage.
// Before first paint, flag a saved tab that will replace it so the blank
// chat's artwork stays hidden until the restored tab is bound.
if (import.meta.server && workspaceTabsEnabled.value && !props.initialThreadId && !props.initialDocumentId) {
    const storageKey = JSON.stringify(getWorkspaceTabsStorageKey(
        emptySession.value?.session?.workspace?.id,
        resolvedProfile.value.id
    )).replace(/</g, '\\u003c');
    useHead({ script: [{
        key: 'or3-workspace-tab-restore',
        tagPriority: -20,
        innerHTML: `(()=>{try{
            const s=JSON.parse(localStorage.getItem(${storageKey})||'null');
            const r=s&&s.tabs.find(t=>t.id===s.activeTabId)?.resource;
            if(r&&(r.kind!=='chat'||r.threadId))document.documentElement.setAttribute('data-or3-tab-restore','');
        }catch{}})();`,
    }] });
}
const paletteSourcesLoaded = ref(false);
const emptyAvailable = computed<readonly EmptyChatActionId[]>(() => {
    const role = emptySession.value?.session?.role;
    const showCreation = runtimeConfig.public.ssrAuthEnabled !== true
        || emptySession.value?.session?.authenticated !== true
        || role === 'owner' || role === 'editor';
    const creation: EmptyChatActionId[] = showCreation
        ? ['start-chat', 'start-project', ...(documentsEnabled.value ? ['create-document' as const] : [])]
        : ['start-chat'];
    // Home renders before the palette's idle boot. Mirror the built-in feature
    // gates until registration, then let the live registry govern visibility.
    return [...creation, ...EMPTY_CHAT_COMMAND_IDS.filter(id => paletteSourcesLoaded.value
        ? !!getPaletteCommand(id)
        : homeCommandEnabled(id, dashboardEnabled.value))];
});
const { openProjectSidebar: openEmptyProject } = useProjectSidebar();
const emptyProjectIcon = useIcon('sidebar.folder');
const emptyLoadingIcon = useIcon('ui.loading');
const emptyCreateModalProps = useThemeOverrides({ component: 'modal', context: 'chat', identifier: 'chat.empty.create', isNuxtUI: true });
const emptyCreate = useEmptyChatActions({
    available: emptyAvailable,
    async activateOrigin(origin) {
        const index = panes.value.findIndex(pane => pane.id === origin.paneId && pane.mode === 'chat' && !pane.threadId);
        if (index < 0) return false;
        if (workspaceTabsEnabled.value) {
            if (!origin.tabId || workspaceTabs.state.value.paneBindings.get(origin.paneId) !== origin.tabId) return false;
            return workspaceTabs.activateTab(origin.tabId, 'pointer');
        }
        setActive(index);
        return true;
    },
    isCurrent(origin) {
        const pane = panes.value[activePaneIndex.value];
        return Boolean(pane && pane.id === origin.paneId && pane.mode === 'chat' && !pane.threadId
            && (!workspaceTabsEnabled.value || workspaceTabs.state.value.paneBindings.get(pane.id) === origin.tabId));
    },
    async createDocument(scope) {
        const document = await prepareDocumentCreate({});
        await scope.db.transaction('rw', getWriteTxTableNames(scope.db, 'posts'), async () => {
            // Hooks and transaction admission can yield across workspace/account changes.
            scope.assertCurrent('write');
            await scope.db.posts.put(document.row);
            scope.assertCurrent('write');
        });
        try { await document.afterCommit(); }
        catch (error) { console.warn('Document saved; after-create hook failed.', error); }
        return document.row.id;
    },
    async openDocument(id) {
        if (!documentsEnabled.value) throw new Error('Documents are disabled.');
        if (!workspaceTabsEnabled.value) {
            toast.add({ title: 'Document created', description: 'Open it from Documents when your chat draft is ready.', color: 'success' });
            return;
        }
        const result = await workspaceTabs.openResource({ kind: 'document', documentId: id }, { reuseActiveBlank: false });
        if (result.status === 'failed') throw new Error('Document could not be opened.');
    },
    async openProject(id) { await openEmptyProject(id, 'projects'); expandSidebar(); },
});

// --------------- Documents Integration ---------------
const hooks = useHooks();
const { newDocumentInActive, selectDocumentInActive } = usePaneDocuments({
    panes,
    activePaneIndex,
    createNewDoc,
    flushDocument: async (id) => {
        await captureDocumentEditor(id);
        await flushDocument(id); // central flush now emits saved
    },
});

async function onNewDocument(initial?: { title?: string }) {
    if (isViewOnlyMember()) return;
    deepLinkGate.cancel();
    if (!documentsEnabled.value) {
        toast.add({
            title: 'Documents disabled',
            description: 'This deployment has documents turned off.',
            color: 'warning',
        });
        return;
    }
    if (workspaceTabsEnabled.value) {
        try {
            const doc = await createNewDoc(initial);
            await workspaceTabs.openResource({
                kind: 'document',
                documentId: doc.id,
            });
        } catch (error) {
            console.error('[workspace-tabs] Failed to create document', error);
            toast.add({
                title: 'Document creation failed',
                description: 'No tab was opened. Please try again.',
                color: 'error',
            });
        }
    } else {
        const doc = await newDocumentInActive(initial);
        if (doc) updateUrl();
    }
    closeSidebarIfMobile();
}
async function onDocumentSelected(id: string) {
    if (!documentsEnabled.value) return;
    deepLinkGate.cancel();
    if (workspaceTabsEnabled.value) {
        await workspaceTabs.openResource({ kind: 'document', documentId: id });
    } else {
        await selectDocumentInActive(id);
        updateUrl();
    }
    closeSidebarIfMobile();
}

const mobileSidebarOpen = computed(() => isMobile.value && layoutRef.value?.isOpen === true);
watch(() => agentSetup.value === 'sidebar' && (
    currentSidebarPageId() !== 'sidebar-agents' ||
    (isMobile.value ? !mobileSidebarOpen.value : layoutRef.value?.isCollapsed === true)
), left => {
    if (left) agentSetup.value = null;
});
watch(workspaceScopeId, () => { agentSetup.value = null; });
let sidebarChatSelection = 0;
let sidebarDrawerSession = 0;
const sidebarChatToReveal = shallowRef<{ paneId: string; tabId: string; threadId: string; generation: number }>();
watch([mobileSidebarOpen, workspaceScopeId], () => {
    sidebarDrawerSession++;
    sidebarChatToReveal.value = undefined;
}, { flush: 'sync' });
watchEffect(() => {
    const target = sidebarChatToReveal.value;
    if (!target) return;
    const pane = panes.value[activePaneIndex.value];
    if (!shellActive.value || pane?.id !== target.paneId || pane.mode !== 'chat'
        || pane.threadId !== target.threadId || tabIdForPane(pane.id) !== target.tabId
        || getWorkspaceGeneration() !== target.generation) {
        sidebarChatToReveal.value = undefined;
        return;
    }
    // Wait for the core renderer and any cached scroll restoration. Theme
    // panes keep their existing contract and close after Vue patches the pane.
    if (resolvePaneComponent(pane) === ChatContainer
        && getPaneComponentRef(pane.id)?.visibleThreadId !== target.threadId) return;
    sidebarChatToReveal.value = undefined;
    closeSidebarIfMobile();
}, { flush: 'post' });

async function onSidebarSelected(id: string, title?: string) {
    if (!id) return;
    deepLinkGate.cancel();
    sidebarChatToReveal.value = undefined;
    const selection = ++sidebarChatSelection;
    const drawerSession = sidebarDrawerSession;
    const generation = getWorkspaceGeneration();
    const isCurrent = () => selection === sidebarChatSelection && generation === getWorkspaceGeneration();

    // Start first-use Markdown loading alongside pane selection and history.
    const renderer = themePlugin?.activeComponents.value['chat-message'] ?? CORE_APP_COMPONENT_DEFAULTS['chat-message'];
    void loadAsyncComponent(renderer).catch(() => {});

    if (workspaceTabsEnabled.value) {
        const opened = await workspaceTabs.openResource({ kind: 'chat', threadId: id }, { title });
        if (opened.status !== 'activated' || workspaceTabs.activeTabId.value !== opened.tabId) return;
    } else {
        const target = activePaneIndex.value;
        if (!await setPaneThread(target, id, { isCurrent }) || !isCurrent() || target !== activePaneIndex.value) return;
        updateUrl();
    }

    if (!isCurrent() || !mobileSidebarOpen.value || drawerSession !== sidebarDrawerSession) return;
    const pane = panes.value[activePaneIndex.value];
    if (pane?.mode !== 'chat') return;
    sidebarChatToReveal.value = {
        paneId: pane.id,
        tabId: tabIdForPane(pane.id),
        threadId: pane.threadId,
        generation,
    };
}
async function onCompactionSourceSelected(target: { threadId: string; messageId: string; originThreadId: string; scrollMessageId?: string; generation: number }, paneIndex: number) {
    const pane = panes.value[paneIndex];
    if (!pane || pane.mode !== 'chat') return;
    const originTab = tabIdForPane(pane.id);
    const ownsSource = () => {
        const visible = visibleChatTarget(pane);
        return getWorkspaceGeneration() === target.generation && panes.value[paneIndex]?.id === pane.id
            && pane.mode === 'chat' && visible.threadId === target.originThreadId
            && visible.tabId === originTab && tabIdForPane(pane.id) === originTab;
    };
    if (!ownsSource()) return;
    let destinationTabId: string | undefined;
    if (workspaceTabsEnabled.value) {
        if (!await workspaceTabs.activateTab(originTab, 'pointer')) return;
        if (!ownsSource() || activePaneIndex.value !== paneIndex) return;
        const opened = await workspaceTabs.openResource({ kind: 'chat', threadId: target.threadId });
        if (opened.status !== 'activated') return;
        destinationTabId = opened.tabId;
    } else {
        setActive(paneIndex);
        if (!await setPaneThread(paneIndex, target.threadId)) return;
    }
    await nextTick();
    const destination = panes.value[activePaneIndex.value];
    if (getWorkspaceGeneration() !== target.generation || destination?.mode !== 'chat' || destination.threadId !== target.threadId
        || destinationTabId && workspaceTabs.state.value.paneBindings.get(destination.id) !== destinationTabId) return;
    if (target.messageId) getPaneComponentRef(destination.id)?.scrollToMessage?.({ threadId: target.threadId,
        messageId: target.scrollMessageId ?? target.messageId, generation: target.generation });
    closeSidebarIfMobile();
}
async function onCompactionCommitted(target: { threadId: string; messageId: string; originThreadId: string; generation: number }, paneIndex: number) {
    const pane = panes.value[paneIndex];
    // Completion must not activate a pane the user has since left.
    if (activePaneIndex.value !== paneIndex || !pane || pane.mode !== 'chat'
        || pane.threadId !== target.originThreadId || getWorkspaceGeneration() !== target.generation) return;
    if (workspaceTabsEnabled.value) {
        const originTab = workspaceTabs.state.value.paneBindings.get(pane.id);
        const draftScope = workspaceTabDrafts.scope();
        const draft = workspaceTabDrafts.read(originTab, draftScope);
        if (draft) {
            const childTab = await workspaceTabs.openResource({ kind: 'chat', threadId: target.threadId }, { target: 'background' });
            const currentDraftScope = workspaceTabDrafts.scope();
            if (getWorkspaceGeneration() !== target.generation || currentDraftScope.key !== draftScope.key
                || currentDraftScope.db !== draftScope.db) return;
            if (childTab.status === 'created' && workspaceTabs.state.value.tabs.some(tab => tab.id === childTab.tabId)) {
                workspaceTabDrafts.write(childTab.tabId, { ...draft,
                    editorJson: draft.editorJson ? structuredClone(draft.editorJson) : undefined,
                    attachments: draft.attachments.map(file => ({ ...file, url: file.url.startsWith('blob:') ? URL.createObjectURL(file.file) : file.url })),
                    quotes: draft.quotes?.map(quote => ({ ...quote })),
                    largeTextBlocks: draft.largeTextBlocks.map(block => ({ ...block })),
                    composer: draft.composer ? { ...draft.composer } : undefined,
                }, draftScope);
            }
        }
    }
    try { await onCompactionSourceSelected(target, paneIndex); }
    catch { /* The durable child remains available even if navigation fails. */ }
    if (getWorkspaceGeneration() === target.generation && activePaneIndex.value === paneIndex
        && panes.value[paneIndex]?.id === pane.id && pane.threadId === target.originThreadId) {
        toast.add({ title: 'Compacted conversation saved', description: 'The continuation could not be opened. It remains available in conversation history.', color: 'warning' });
    }
}
function onInternalThreadCreated(id: string, paneIndex?: number, originTabId?: string) {
    if (!id) return;
    const idx =
        typeof paneIndex === 'number' ? paneIndex : activePaneIndex.value;
    const pane = panes.value[idx];
    if (!pane) return;
    if (workspaceTabsEnabled.value) {
        const tabId = workspaceTabs.state.value.paneBindings.get(pane.id);
        if (originTabId && originTabId !== tabId) {
            workspaceTabs.promoteBlankChat(originTabId, id);
            return;
        }
        if (tabId) workspaceTabs.promoteBlankChat(tabId, id);
        else workspaceTabs.reconcilePaneResource(pane.id, {
            kind: 'chat',
            threadId: id,
        });
    }
    pane.mode = 'chat';
    pane.documentId = undefined;
    if (pane.threadId !== id) setPaneThread(idx, id);
    if (idx === activePaneIndex.value) updateUrl();
    closeSidebarIfMobile();
}
function onNewChat() {
    deepLinkGate.cancel();
    refreshNewChatHome();
    if (workspaceTabsEnabled.value) {
        void workspaceTabs.newTab();
        closeSidebarIfMobile();
        return;
    }
    const pane = panes.value[activePaneIndex.value];
    if (pane) {
        pane.mode = 'chat';
        pane.documentId = undefined;
        pane.messages = [];
        pane.threadId = '';
    }
    updateUrl();
    closeSidebarIfMobile();
}

async function openWorkspaceResource(
    resource: WorkspaceResource,
    destination: 'new-tab' | 'new-pane',
    options: { reuseExisting?: boolean } = {}
): Promise<WorkspaceResourceNavigationResult> {
    if (destination === 'new-tab') {
        if (!workspaceTabsEnabled.value) return { status: 'failed' };
        return workspaceTabs.openResource(resource, {
            target: 'active',
            allowDuplicate: !options.reuseExisting,
            reuseActiveBlank: false,
        });
    }

    if (workspaceTabsEnabled.value) {
        return workspaceTabs.openResource(resource, {
            target: 'split',
            allowDuplicate: false,
        });
    }

    if (!canAddPane.value) return { status: 'failed' };
    const index = panes.value.length;
    if (!addPane()) return { status: 'failed' };

    if (resource.kind === 'chat') {
        updatePane(index, {
            mode: 'chat',
            documentId: undefined,
            messages: [],
        });
        await setPaneThread(index, resource.threadId ?? '');
        return { status: 'activated' };
    }

    if (resource.kind === 'document') {
        updatePane(index, {
            mode: 'doc',
            documentId: resource.documentId,
            threadId: '',
            messages: [],
        });
        return { status: 'activated' };
    }

    await setPaneApp(index, resource.appId, { recordId: resource.recordId });
    return { status: 'activated' };
}

// --------------- Theme ---------------
const nuxtApp = useNuxtApp();
const getThemeSafe = () => {
    try {
        const api = nuxtApp.$theme as any;
        if (api && typeof api.get === 'function') return api.get();
        if (process.client) {
            return document.documentElement.classList.contains('dark')
                ? 'dark'
                : 'light';
        }
    } catch {}
    return 'light';
};
// To avoid SSR/client hydration mismatch, initialize with null placeholder then set onMounted
const themeName = ref<string>('light'); // default placeholder
if (process.client) {
    // set actual theme asap after mount to prevent SSR mismatch flicker
    onMounted(() => {
        syncTheme();
    });
}
function syncTheme() {
    themeName.value = getThemeSafe();
}
function toggleTheme() {
    (nuxtApp.$theme as any)?.toggle?.();
    // defer sync to next frame to let DOM class update first
    requestAnimationFrame(() => syncTheme());
}
if (process.client) {
    const root = document.documentElement;
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    onUnmounted(() => observer.disconnect());
    if (import.meta.hot) {
        import.meta.hot.dispose(() => observer.disconnect());
    }
}
const themeAriaLabel = computed(() =>
    themeName.value === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
);
const themeLightIcon = useIcon('shell.theme.light');
const themeDarkIcon = useIcon('shell.theme.dark');
const themeToggleIcon = computed(() =>
    themeName.value === 'dark' ? themeLightIcon.value : themeDarkIcon.value
);

// --------------- Command palette ---------------
// PageShell is the single host: it owns the navigation context the palette
// actions dispatch through, and registers core dashboard pages and palette
// sources lazily on first open or after initial hydration.
const dashboardNavigation = useDashboardNavigation();
let coreDashboardRegistered = false;
let coreDashboardPromise: Promise<void> | null = null;
function ensureCoreDashboardRegistered(): Promise<void> {
    if (!dashboardEnabled.value || coreDashboardRegistered) return Promise.resolve();
    if (!coreDashboardPromise) {
        coreDashboardPromise = withNavigationTimeout(() => import('~/core/dashboard/core-items'))
            .then(({ createCoreDashboardItems, registerCoreDashboardPages }) => {
                const items = createCoreDashboardItems(runtimeConfig.public.ssrAuthEnabled === true);
                registerCoreDashboardPages(items);
                useDashboardNavigation({ baseItems: items });
                coreDashboardRegistered = true;
            })
            .catch((error) => {
                coreDashboardPromise = null;
                throw error;
            });
    }
    return coreDashboardPromise;
}
const {
    open: openCommandPalette,
    isOpen: commandPaletteOpen,
    close: closeCommandPalette,
    getCoordinator: getPaletteCoordinator,
} = useCommandPalette();
const paletteRailLayout = useRailLayout();
useCommandPaletteShortcut();

const mobilePane = computed(() => panes.value[activePaneIndex.value]);
const { failedView, prepare, retry: retryNavigation, cancel: cancelNavigation } = useNavigationLoad();
// A reconnect must not open a previous workspace's destination or steal a new tab.
watch([chatPoolWorkspaceGeneration, activePaneIndex, () => workspaceTabs.activeTabId.value,
    () => mobilePane.value?.threadId, () => route.fullPath], cancelNavigation, { flush: 'sync' });
onDeactivated(cancelNavigation);

const mobileNavigation: MobileNavigation = {
    chat() { cancelNavigation(); onNewChat(); },
    search() { cancelNavigation(); openCommandPalette(); },
    pluginsAvailable: pluginLibraryAvailable,
    async plugins() {
        if (mobilePane.value?.mode === LIBRARY_PANE_ID) return;
        await prepare('Plugins', async () => {
            // An idle boot task is consumed even if its imports fail. Re-enter the
            // same registration path on demand, before changing the active tab.
            const view = getPaneApp(LIBRARY_PANE_ID)?.component;
            await Promise.all([ensurePaletteSourcesRegistered(), prefetchNavigationView(view)]);
            return view;
        }, async (view) => {
            if (!pluginLibraryAvailable.value || !view || getPaneApp(LIBRARY_PANE_ID)?.component !== view) return;
            const host = getPaletteHostContext();
            const tab = workspaceTabs.tabs.value.find(({ resource }) =>
                resource.kind === 'app' && resource.appId === LIBRARY_PANE_ID);
            const result = tab && host?.openWorkspaceTab
                ? await host.openWorkspaceTab(tab.id)
                : await host?.openPaneApp(LIBRARY_PANE_ID, undefined, 'active');
            if (!result?.ok) toast.add({ title: 'Unable to open plugins', color: 'error' });
        });
    },
    dashboard: toggleDashboard,
    dashboardEnabled,
};
provide(mobileChatNavigationKey, mobileNavigation);
// Kept-alive routes retain their watchers. Only the visible shell may render
// the shared palette, otherwise a route redirect can open multiple dialogs.
const shellActive = ref(true);
onActivated(() => { shellActive.value = true; });
onDeactivated(() => { shellActive.value = false; });
const commandPaletteActivated = ref(commandPaletteOpen.value);
watch(commandPaletteOpen, (open) => {
    if (open) {
        commandPaletteActivated.value = true;
        void ensureDeferredBootGroup('palette');
    }
});
const {
    isOpen: systemPromptsModalOpen,
    request: systemPromptsModalRequest,
    open: openSystemPromptsModal,
    notifySelected: notifySystemPromptSelected,
} = useSystemPromptsModal();
const swipeIcon = useWorkspaceTabIcon();
const swipeHint = useMobileTabSwipe({
    container: paneContainerRef,
    mobile: () => isMobile.value && shellActive.value,
    available: () => workspaceTabsEnabled.value && workspaceTabsHydrated.value &&
        !workspaceTabsTransitioning.value && !workspaceTabSelectionPending.value &&
        !mobileSidebarOpen.value && !commandPaletteOpen.value && !showDashboardModal.value &&
        !systemPromptsModalOpen.value && !deepLinkProgress.value,
    tabs: () => workspaceTabs.tabs.value,
    active: () => workspaceTabs.activeTabId.value,
    activate: id => onWorkspaceTabActivate(id, 'pointer'),
});

// Keep the library open across navigation, but never apply its selection
// to a different tab or to a chat that has since replaced the preview.
const systemPromptTarget = computed(() => {
    const request = systemPromptsModalRequest.value;
    if (!request?.paneId) return request;
    const pane = panes.value[activePaneIndex.value];
    if (pane?.mode !== 'chat' || tabIdForPane(pane.id) !== request.paneId) return;
    const visible = visibleChatTarget(pane);
    if (visible.tabId === request.paneId && visible.threadId === (request.threadId ?? '')) return request;
});
const systemPromptsModalActivated = ref(systemPromptsModalOpen.value);
watch(systemPromptsModalOpen, (open) => {
    if (open) systemPromptsModalActivated.value = true;
});
let disposePaletteHostContext: (() => void) | null = null;
let disposeWorkspaceTabPaletteProvider: (() => void) | null = null;
let disposeWorkspaceResourceNavigation: (() => void) | null = null;
let disposeSidebarLayout: (() => void) | null = null;
let disposeCorePaletteCommands: (() => void) | null = null;
let disposeSidebarPrefetch: (() => void) | null = null;
let disposeDeferredPaletteTask: (() => void) | null = null;
let paletteHostActive = false;
let openingShopLink = false;
let paletteSourcesEpoch = 0;

watch(sidebarPluginPages, () => {
    if (paletteHostActive && paletteSourcesLoaded.value) {
        void getPaletteCoordinator()?.refreshSources(['sidebar-plugin']);
    }
});

watch(
    () =>
        workspaceTabs.tabs.value.map(
            (tab) => `${tab.id}:${tab.cachedTitle}:${tab.lastActivatedAt}`
        ),
    () => {
        void getPaletteCoordinator()?.refreshSources(['workspace-tab']);
    }
);

async function openSystemPromptsFromPalette(options: {
    mode: SystemPromptsModalMode;
    promptId?: string;
}) {
    const pane = panes.value[activePaneIndex.value];
    const target = pane?.mode === 'chat' ? visibleChatTarget(pane) : undefined;
    const generation = getWorkspaceGeneration();
    closeCommandPalette();
    await nextTick();
    if (generation !== getWorkspaceGeneration() || panes.value[activePaneIndex.value]?.id !== pane?.id) return;
    openSystemPromptsModal({
        ...options,
        threadId: target?.threadId || undefined,
        paneId: target?.tabId,
    });
}

function prepareDashboard(open: () => void | Promise<void>) {
    return prepare('Dashboard', () => Promise.all([
        ensureCoreDashboardRegistered(),
        prefetchNavigationView(dashboardModalComponent.value),
    ]), () => {
        if (dashboardEnabled.value) return open();
    });
}

function setDashboardOpen(open: boolean) {
    if (!open) {
        cancelNavigation();
        showDashboardModal.value = false;
    } else if (dashboardEnabled.value) {
        void prepareDashboard(() => { showDashboardModal.value = true; });
    }
}

/**
 * Supported deep link for dashboard apps: `?dashboard=<pluginId>&page=<pageId>`
 * (the page defaults to the app's first). The marketplace request link uses it,
 * and any other app can: this is the one place the modal is opened from a URL.
 */
async function consumeDashboardDeepLink(): Promise<void> {
    const link = parseDashboardDeepLink(route.query);
    if (!link || !workspaceTabsHydrated.value || !shellActive.value || !paletteHostActive) return;
    const paneId = dashboardShopPaneId.value;
    if (paneId) {
        // Restoring the saved layout can select its previous tab.
        if (!shellActive.value || !paletteHostActive || !shopPaneReady.value || openingShopLink) return;
        openingShopLink = true;
        const version = shopSessionVersion.value;
        try {
            const result = await openShopPane(paneId);
            if (!paletteHostActive || dashboardShopPaneId.value !== paneId || shopSessionVersion.value !== version) return;
            if (!result?.ok) {
                toast.add({ title: paneId === SHOP_PANE_ID ? 'The Shop pane could not open.' : 'My plugins could not open.', color: 'error' });
                return;
            }
            if (result.superseded) return;
            if (paneId === SHOP_PANE_ID && typeof route.query.plugin === 'string') {
                const targetTabId = workspaceTabsEnabled.value ? workspaceTabs.activeTabId.value
                    : panes.value[activePaneIndex.value]?.id;
                if (targetTabId) shopListingIntent.value = { id: route.query.plugin, targetTabId };
            }
            const query = { ...route.query };
            for (const key of ['dashboard', 'page', 'plugin']) delete query[key];
            await router.replace({ path: route.path, query, hash: route.hash });
            setDashboardOpen(false);
        } finally {
            openingShopLink = false;
            if (shopPaneReady.value && (dashboardShopPaneId.value !== paneId || shopSessionVersion.value !== version)) {
                void consumeDashboardDeepLink();
            }
        }
        return;
    }
    if (!dashboardEnabled.value) return;
    const path = route.path;
    const tabId = workspaceTabs.activeTabId.value;
    const generation = getWorkspaceGeneration();
    let loaded = false;
    await prepareDashboard(() => {
        loaded = true;
        const pageId = dashboardDeepLinkPageId(
            link,
            listDashboardPluginPages(link.pluginId).map((page) => page.id)
        );
        if (pageId) return showDashboardPage(link.pluginId, pageId);
    });
    // Restoring a saved tab rewrites the path after the tabs are ready, which
    // cancels this opening. The link is still in the URL, so open it there.
    // Moving to another tab or workspace cancels it for good.
    if (!loaded && route.path !== path && workspaceTabs.activeTabId.value === tabId &&
        getWorkspaceGeneration() === generation) await consumeDashboardDeepLink();
}

async function openDashboardPage(pluginId: string, pageId: string) {
    if (!dashboardEnabled.value) return;
    await prepareDashboard(() => showDashboardPage(pluginId, pageId));
}

async function showDashboardPage(pluginId: string, pageId: string) {
    const opening = dashboardNavigation.openPage(pluginId, pageId);
    const tabId = workspaceTabs.activeTabId.value;
    // A page that is quick to load is there from the first frame, instead of after the list of all apps.
    if (!showDashboardModal.value) await Promise.race([opening, new Promise(resolve => setTimeout(resolve, 150))]);
    if (!shellActive.value || workspaceTabs.activeTabId.value !== tabId) return;
    showDashboardModal.value = true;
    await opening;
}

async function openImageLibraryPage() {
    await openDashboardPage('core:images', 'images-library');
}

async function openNewProjectModal() {
    await ensureSidebarExpanded();
    await nextTick();
    sideNavExpandedRef.value?.openCreateProject?.();
}

let paletteRegistration: Promise<void> | undefined;
function ensurePaletteSourcesRegistered(): Promise<void> {
    if (!paletteHostActive || paletteSourcesLoaded.value) return Promise.resolve();
    const epoch = paletteSourcesEpoch;
    return paletteRegistration ??= registerPaletteSources(epoch).finally(() => {
        if (epoch === paletteSourcesEpoch) paletteRegistration = undefined;
    });
}

async function registerPaletteSources(epoch: number) {
    const [
        { createPaletteHostContext },
        { registerCorePaletteSources },
        { setWorkspaceTabPaletteProvider },
    ] = await withNavigationTimeout(() => Promise.all([
        import('~/core/search/command-palette/host-context'),
        import('~/core/search/command-palette/sources/register-core'),
        import('~/core/search/command-palette/sources/workspace-tab-source'),
    ]));
    if (!paletteHostActive || epoch !== paletteSourcesEpoch) return;
    disposeWorkspaceTabPaletteProvider?.();
    disposeWorkspaceTabPaletteProvider = setWorkspaceTabPaletteProvider(
        () => workspaceTabsReady.value && !workspaceTabsTransitioning.value
            ? workspaceTabs.tabs.value
            : []
    );
    disposePaletteHostContext?.();
    disposePaletteHostContext = setPaletteHostContext(
        createPaletteHostContext({
            rail: paletteRailLayout,
            expandSidebar,
            activateDefaultSidebarPage: () =>
                sideNavExpandedRef.value?.activateDefaultPage?.(),
            openImageLibraryPage,
            setDashboardOpen,
            canOpenNewPane: () => canAddPane.value,
            ...(workspaceTabsEnabled.value
                ? {
                      openWorkspaceResource: (resource: WorkspaceResource, options: { target: 'active' | 'split' }) =>
                          workspaceTabs.openResource(resource, {
                              ...options,
                              // An app must leave an unsent chat available for
                              // returning with a reference or attachment.
                              ...(resource.kind === 'app' ? { reuseActiveBlank: false } : {}),
                          }),
                      activateWorkspaceTab: (tabId: string) => {
                          const resource = workspaceTabs.tabs.value.find((tab) => tab.id === tabId)?.resource;
                          const pane = panes.value.find((pane) => tabIdForPane(pane.id) === tabId);
                          const restoreShopPane = resource?.kind === 'app' && isShopPane(resource.appId) &&
                              pane?.mode === 'doc' && !pane.documentId;
                          return workspaceTabs.activateTab(tabId, 'command', restoreShopPane);
                      },
                  }
                : {}),
            getDashboardNavigation: () => dashboardNavigation,
            openSystemPrompts: openSystemPromptsFromPalette,
        })
    );

    disposeCorePaletteCommands?.();
    disposeCorePaletteCommands = registerCorePaletteSources({
        commandDeps: {
            isFeatureEnabled: (feature) => {
                if (feature === 'documents') return documentsEnabled.value;
                if (feature === 'workspaceWrite') return emptySession.value?.session?.role !== 'viewer';
                if (feature === 'dashboard') return dashboardEnabled.value;
                if (feature === 'workspaceTabs') return workspaceTabsEnabled.value;
                return true;
            },
            toggleTheme,
            openDashboard: () => setDashboardOpen(true),
            openImageLibrary: openImageLibraryPage,
            openThemeSettings: () =>
                openDashboardPage('core:settings', 'theme-settings'),
            openAiSettings: () =>
                openDashboardPage('core:settings', 'ai-settings'),
            newChat: onNewChat,
            newDocument: () => {
                if (isViewOnlyMember()) throw new Error(VIEW_ONLY_NOTICE);
                return onNewDocument();
            },
            newProject: () => {
                if (isViewOnlyMember()) throw new Error(VIEW_ONLY_NOTICE);
                return openNewProjectModal();
            },
            newTab: onWorkspaceNewTab,
            closeTab: () => onWorkspaceTabClose(workspaceTabs.activeTabId.value),
            reopenClosedTab: () => void workspaceTabs.reopenClosedTab(),
            nextTab: () => activateRelativeWorkspaceTab(1),
            previousTab: () => activateRelativeWorkspaceTab(-1),
            newSplit: onWorkspaceNewSplit,
            closeSplit: () => void workspaceTabs.closeSplit(),
            openSystemPrompts: () =>
                openSystemPromptsFromPalette({ mode: 'home' }),
            newSystemPrompt: () =>
                openSystemPromptsFromPalette({ mode: 'new' }),
        },
    });
    paletteSourcesLoaded.value = true;
}

function activatePaletteHost(consumeDeepLink = true) {
    if (paletteHostActive) return;
    paletteHostActive = true;
    paletteSourcesEpoch++;
    paletteSourcesLoaded.value = false;
    disposeSidebarLayout = setGlobalSidebarLayoutApi({
        close: () => layoutRef.value?.close(),
        open: () => layoutRef.value?.expand(),
        toggleCollapse: () => layoutRef.value?.toggle(),
        expand: () => layoutRef.value?.expand(),
        isMobile: () => isMobile.value,
        closeSidebarIfMobile: () => {
            if (isMobile.value) layoutRef.value?.close();
        },
    });
    disposeWorkspaceResourceNavigation?.();
    disposeWorkspaceResourceNavigation = setWorkspaceResourceNavigationApi({
        canOpenInNewTab: () => workspaceTabsEnabled.value,
        canOpenInNewPane: () => canAddPane.value,
        openResource: openWorkspaceResource,
    });
    if (import.meta.client) {
        const epoch = paletteSourcesEpoch;
        disposeDeferredPaletteTask?.();
        releaseDeferredBoot();
        disposeDeferredPaletteTask = registerDeferredBootTask('palette', () => {
            if (paletteHostActive && epoch === paletteSourcesEpoch) {
                // Fetch the dialog's chunk while idle as well, so the first
                // shortcut press opens it without waiting for a download.
                void import('~/components/search/CommandPalette.vue').catch(() => undefined);
                // Warming Dashboard must not delay or disable the Plugins host.
                void ensureCoreDashboardRegistered().catch(() => undefined);
                return ensurePaletteSourcesRegistered();
            }
        });
        disposeSidebarPrefetch = registerDeferredBootTask('sidebar-prefetch', () => {
            prefetchWhenIdle([
                () => prefetchSidebarPage('sidebar-chats'),
                () => prefetchSidebarPage('sidebar-files'),
                () => prefetchSidebarPage(LIBRARY_PAGE_ID),
                () => prefetchSidebarPage('sidebar-docs'),
                ...(isMobile.value ? [() => prefetchPaneApp(LIBRARY_PANE_ID)] : []),
                () => prefetchSidebarPage('sidebar-projects-home'),
            ].map(load => async () => {
                if (paletteHostActive && epoch === paletteSourcesEpoch) await load();
            }));
        });
        if (commandPaletteOpen.value) void ensureDeferredBootGroup('palette');
    }

    // A deep link opens its dashboard app once the shell is ready; a later
    // navigation to another link is handled by the watcher below.
    if (consumeDeepLink) void consumeDashboardDeepLink();
}

function deactivatePaletteHost() {
    if (!paletteHostActive) return;
    paletteHostActive = false;
    paletteRegistration = undefined;
    paletteSourcesEpoch++;
    paletteSourcesLoaded.value = false;
    disposeDeferredPaletteTask?.();
    disposeDeferredPaletteTask = null;
    disposeSidebarPrefetch?.();
    disposeSidebarPrefetch = null;
    if (agentSetup.value === 'sidebar') agentSetup.value = null;
    disposeSidebarLayout?.();
    disposeSidebarLayout = null;
    disposeCorePaletteCommands?.();
    disposeCorePaletteCommands = null;
    disposePaletteHostContext?.();
    disposePaletteHostContext = null;
    disposeWorkspaceResourceNavigation?.();
    disposeWorkspaceResourceNavigation = null;
    disposeWorkspaceTabPaletteProvider?.();
    disposeWorkspaceTabPaletteProvider = null;
}

const dashboardShopPaneId = computed(() => route.query.dashboard === 'shop' ? SHOP_PANE_ID
    : route.query.dashboard === 'my-plugins' ? MY_PLUGINS_PANE_ID : null);
const shopPaneReady = computed(() => workspaceTabsHydrated.value && !workspaceTabsTransitioning.value &&
    listPaneApps.value.some(app => app.id === dashboardShopPaneId.value));

onMounted(activatePaletteHost);
onActivated(activatePaletteHost);
onDeactivated(deactivatePaletteHost);
watch(() => emptySession.value?.session?.role, () => {
    if (!paletteHostActive) return;
    // Refreshing palette permissions must not remount an available page and
    // discard its selected subview. Retry links that failed or lost access.
    const { activePluginId, activePageId } = dashboardNavigation.state;
    const pageAvailable = activePluginId !== null &&
        dashboardNavigation.dashboardItems.value.some((item) => item.id === activePluginId) &&
        (!activePageId || listDashboardPluginPages(activePluginId).some((page) => page.id === activePageId));
    const retryDeepLink = !showDashboardModal.value || dashboardNavigation.state.error !== null || !pageAvailable;
    deactivatePaletteHost();
    activatePaletteHost(retryDeepLink);
    void getPaletteCoordinator()?.refreshSources(['command']);
});

watch(
    [
        () => route.query.dashboard,
        // Coming back to a kept shell runs its hooks last first, so the link above was read too early.
        shellActive,
        workspaceTabsHydrated,
        shopPaneReady,
        () => route.query.page,
        () => route.query.plugin,
        () => route.query.version,
        () => route.query.installRequest,
    ],
    () => {
        void consumeDashboardDeepLink();
    }
);

onUnmounted(() => {
    if (paletteHostActive) closeCommandPalette();
    disposeWorkspaceScopeSubscription();
    deactivatePaletteHost();
});

const getHeaderActionContext = () => ({
    route,
    isMobile: isMobile.value,
    activeTab: workspaceTabs.state.value.tabs.find(
        (tab) => tab.id === workspaceTabs.activeTabId.value
    ),
    activePane: panes.value[activePaneIndex.value] ?? null,
    tabCount: workspaceTabs.tabs.value.length,
    paneCount: panes.value.length,
    visibleTabIds: workspaceTabs.visibleTabIds.value,
});
const headerActions = useHeaderActions(getHeaderActionContext);
const headerActionMenuItems = computed(() =>
    headerActions.value.map((entry) => ({
        label: entry.action.label || entry.action.tooltip || entry.action.id,
        icon: entry.action.icon,
        disabled: entry.disabled,
        onSelect: () => void handleHeaderAction(entry),
    }))
);
const workspaceChromeRef = ref<{ openTabSwitcher?: () => void } | null>(null);
const tabsOverflowIcon = useIcon('shell.tabs');
const tabsOverflowLabel = computed(() => {
    const count = workspaceTabs.tabs.value.length;
    return count === 1 ? '1 open tab' : `${count} open tabs`;
});

/** Mobile moves theme + tabs into overflow so the chrome row stays usable. */
const chromeOverflowMenuItems = computed(() => {
    const items = [...headerActionMenuItems.value];
    if (isMobile.value) {
        const mobileItems: typeof items = [];
        if (workspaceTabsChromeVisible.value) {
            mobileItems.push({
                label: tabsOverflowLabel.value,
                icon: tabsOverflowIcon.value,
                disabled: false,
                onSelect: () => void workspaceChromeRef.value?.openTabSwitcher?.(),
            });
        }
        mobileItems.push({
            label: themeAriaLabel.value,
            icon: themeToggleIcon.value,
            disabled: false,
            onSelect: () => void toggleTheme(),
        });
        items.unshift(...mobileItems);
    }
    return items;
});

async function handleHeaderAction(entry: HeaderActionEntry) {
    if (entry.disabled) return;
    try {
        await entry.action.handler(getHeaderActionContext());
    } catch (error) {
        console.error(
            `[PageShell] header action "${entry.action.id}" failed`,
            error
        );
    }
}
const showTopOffset = computed(
    () =>
        workspaceTabsEnabled.value ||
        panes.value.length > 1 ||
        isMobile.value
);
const paneChromeClearanceStyle = computed(() => {
    const hasOverlayChrome =
        !workspaceTabsChromeVisible.value && !showTopOffset.value;
    return {
        '--or3-workspace-chrome-height': workspaceTabsLayoutReserved.value
            ? isMobile.value
                ? 'calc(var(--or3-workspace-chrome-mobile-size, 52px) + var(--or3-shell-safe-top, env(safe-area-inset-top, 0px)))'
                : 'var(--or3-workspace-chrome-size, 48px)'
            : '46px',
        '--or3-pane-chrome-top-clearance': hasOverlayChrome ? '46px' : '0px',
        '--or3-pane-chrome-left-clearance': hasOverlayChrome ? '56px' : '0px',
        '--or3-pane-chrome-right-clearance': hasOverlayChrome
            ? '112px'
            : '0px',
    };
});

function toggleDashboard() {
    if (!dashboardEnabled.value) return;
    setDashboardOpen(!showDashboardModal.value);
}
function openMobileSidebar() {
    const layout = layoutRef.value as {
        expand?: () => void;
        close?: () => void;
        openSidebar?: () => void;
        isOpen?: { value?: boolean } | boolean;
    } | null;
    if (!layout) return;

    const isOpen =
        typeof layout.isOpen === 'object'
            ? Boolean(layout.isOpen?.value)
            : Boolean(layout.isOpen);

    // Hamburger toggles on mobile; always expand so we never land on a collapsed rail.
    if (isMobile.value && isOpen) {
        layout.close?.();
        return;
    }
    if (typeof layout.expand === 'function') {
        layout.expand();
        return;
    }
    layout.openSidebar?.();
}

async function ensureSidebarExpanded() {
    const layout: any = layoutRef.value;
    if (!layout) return;
    layout?.expand?.();
    const collapsedRef = layout?.isCollapsed;
    if (!collapsedRef || typeof collapsedRef.value === 'undefined') return;
    if (!collapsedRef.value) return;
    await new Promise<void>((resolve) => {
        const stop = watch(
            () => collapsedRef.value,
            (val) => {
                if (!val) {
                    stop();
                    resolve();
                }
            }
        );
    });
}

function expandSidebar() {
    const layout: any = layoutRef.value;
    if (!layout) return;
    layout?.expand?.();
}

function createCollapsedDocument() {
    sideNavExpandedRef.value?.createDocument?.();
}

function openCollapsedCreateProjectModal() {
    sideNavExpandedRef.value?.openCreateProject?.();
}

function delay(ms: number) {
    return new Promise<void>((resolve) => {
        if (ms <= 0) resolve();
        else setTimeout(resolve, ms);
    });
}

function closeSidebarIfMobile() {
    if (isMobile.value) (layoutRef.value as any)?.close?.();
}

// --------------- Deletion auto-reset ---------------
function resetPaneToBlank(paneIndex: number) {
    const pane = panes.value[paneIndex];
    if (!pane) return;
    pane.mode = 'chat';
    pane.documentId = undefined;
    pane.threadId = '';
    pane.messages = [];
    if (paneIndex === activePaneIndex.value) updateUrl();
}
function handleThreadDeletion(payload: DbDeletePayload<ThreadEntity>) {
    const deletedId = payload?.id ?? payload?.entity?.id;
    if (!deletedId) return;
    if (workspaceTabsEnabled.value) {
        for (const tab of workspaceTabs.state.value.tabs) {
            if (tab.resource.kind === 'chat' && tab.resource.threadId === deletedId) {
                void workspaceTabs.closeTab(tab.id);
            }
        }
        return;
    }
    panes.value.forEach((p, i) => {
        if (p.mode === 'chat' && p.threadId === deletedId) resetPaneToBlank(i);
    });
}
function handleDocumentDeletion(payload: DbDeletePayload<DocumentEntity>) {
    const deletedId = payload?.id ?? payload?.entity?.id;
    if (!deletedId) return;
    if (workspaceTabsEnabled.value) {
        for (const tab of workspaceTabs.state.value.tabs) {
            if (
                tab.resource.kind === 'document' &&
                tab.resource.documentId === deletedId
            ) {
                void workspaceTabs.closeTab(tab.id);
            }
        }
        return;
    }
    panes.value.forEach((p, i) => {
        if (p.mode === 'doc' && p.documentId === deletedId) resetPaneToBlank(i);
    });
}
// Agent chats live in the connector, so their deletion never reaches a database hook.
if (import.meta.client) onScopeDispose(useAgentSession().onThreadDeleted((deletedId) => {
    if (workspaceTabsEnabled.value) {
        for (const tab of workspaceTabs.state.value.tabs) {
            const { resource } = tab;
            if (resource.kind === 'app' && resource.appId === AGENT_PANE && resource.recordId === deletedId) {
                void workspaceTabs.closeTab(tab.id);
            }
        }
        return;
    }
    panes.value.forEach((p, i) => {
        if (p.mode === AGENT_PANE && p.documentId === deletedId) resetPaneToBlank(i);
    });
}));
const AgentThreadDialog = defineAsyncComponent(() => import('~/components/agents/AgentThreadDialog.vue'));
const agentDialogMounted = ref(false);
watch(agentThreadDialog, (dialog) => { if (dialog) agentDialogMounted.value = true; });
useHookEffect('db.threads.delete:action:soft:after', handleThreadDeletion, {
    kind: 'action',
    priority: 10,
});
useHookEffect('db.threads.delete:action:hard:after', handleThreadDeletion, {
    kind: 'action',
    priority: 10,
});
useHookEffect('db.documents.delete:action:soft:after', handleDocumentDeletion, {
    kind: 'action',
    priority: 10,
});
useHookEffect('db.documents.delete:action:hard:after', handleDocumentDeletion, {
    kind: 'action',
    priority: 10,
});

// --------------- Mount ---------------
onMounted(async () => {
    try {
        let applyInitialRoute = true;
        const initialLink = props.initialThreadId || props.initialDocumentId;
        const startPath = route.path;
        const startBinding = deepLinkScopeKey.value;
        const draft = props.routeSync && startPath === '/chat' && workspaceTabsEnabled.value
            ? linkedDraft(window.location.hash) : undefined;
        const draftScope = draft && workspaceTabDrafts.scope();
        const draftGeneration = getWorkspaceGeneration();
        if (draft) await router.replace({ path: startPath, query: route.query, hash: '' });
        // Wait before restoring saved tabs; restoration might otherwise
        // mount the requested resource before its snapshot has caught up.
        if (props.routeSync && props.validateInitial && initialLink && startBinding &&
            (props.initialThreadId || documentsEnabled.value)) {
            deepLinkMountPending.value = true;
            const result = await waitForLinkedRecord(props.initialThreadId ? 'chat' : 'doc', initialLink);
            applyInitialRoute = result !== 'cancelled' && startPath === route.path && startBinding === deepLinkScopeKey.value;
        }
        const reloadTabId = props.routeSync && workspaceTabsEnabled.value ? takeReloadTabId() : undefined;
        let restoredWorkspaceTabs = false;
        let linkedValidation: LinkedValidation | undefined;
        if (workspaceTabsEnabled.value) {
            // A cold link (/chat/:id, /docs/:id) is checked alongside the saved
            // tabs and bound in place of the saved active tab, so that tab never
            // paints first. A missing link restores the saved layout unchanged
            // and is redirected below as before.
            const linkKind = props.initialThreadId ? 'chat' as const
                : props.initialDocumentId && documentsEnabled.value ? 'doc' as const : undefined;
            const linkRestoreGeneration = getWorkspaceGeneration();
            const linkStillCurrent = () => startPath === route.path && startBinding === deepLinkScopeKey.value &&
                linkRestoreGeneration === getWorkspaceGeneration();
            restoredWorkspaceTabs = await workspaceTabs.restore({
                reloadTabId,
                linked: props.routeSync && applyInitialRoute && linkKind && initialLink ? async () => {
                    const result = !props.validateInitial ? Promise.resolve<ValidationStatus>('found')
                        : linkKind === 'chat' ? validateThread(initialLink) : validateDocument(initialLink);
                    linkedValidation = { kind: linkKind, id: initialLink, result };
                    if (await result !== 'found' || !linkStillCurrent()) return null;
                    return linkKind === 'chat'
                        ? { kind: 'chat', threadId: initialLink }
                        : { kind: 'document', documentId: initialLink };
                } : undefined,
                onCommitted: () => { workspaceTabsChromeRestored.value = true; },
            });
        }
        // A linked prompt starts an unsent chat. Seed a fresh tab before its
        // composer mounts, leaving restored conversations and drafts intact.
        if (draft && draftScope) {
            const stillCurrent = () => {
                const current = workspaceTabDrafts.scope();
                return route.path === startPath && draftGeneration === getWorkspaceGeneration()
                    && current.key === draftScope.key && current.db === draftScope.db;
            };
            if (stillCurrent()) {
                const tab = await workspaceTabs.openResource({ kind: 'chat', threadId: null }, { target: 'background' });
                if (tab.status === 'created' && stillCurrent()) {
                    workspaceTabDrafts.write(tab.tabId, draft, draftScope);
                    await workspaceTabs.activateTab(tab.tabId, 'command');
                }
            }
        }
        deepLinkMountPending.value = false;
        // Only a linked item depends on the account and workspace it was checked in.
        const linkGeneration = getWorkspaceGeneration();
        if (applyInitialRoute && startPath === route.path && (!initialLink || startBinding === deepLinkScopeKey.value))
            await initInitial(restoredWorkspaceTabs, linkedValidation, reloadTabId);
        hasSyncedInitial.value = true;
        syncTheme();
        ensureAtLeastOne();
        shellMounted.value = true;
        await applyInitialPaneRequest();
        if (workspaceTabsEnabled.value) {
            if (!props.initialThreadId && !props.initialDocumentId && !restoredWorkspaceTabs) {
                reconcileWorkspaceTabsWithPanes();
            }
            activeWorkspaceTabsScope = `${workspaceScopeId.value ?? 'local'}\0${resolvedProfile.value.id}`;
            workspaceTabsReady.value = true;
        }
        workspaceTabsHydrated.value = true;
        // Reapply a link that a database rebind or account change interrupted.
        if (startPath !== route.path || (initialLink && (startBinding !== deepLinkScopeKey.value ||
            linkGeneration !== getWorkspaceGeneration()))) await onRouteTarget();
    } finally {
        deepLinkMountPending.value = false;
        // Never leave the blank chat hidden if restoring the saved tabs fails.
        document.documentElement.removeAttribute('data-or3-tab-restore');
    }
});

// --------------- Shortcuts ---------------
// Ctrl/Cmd+Shift+D shortcut for new document
function handleDocumentShortcut(e: KeyboardEvent) {
    if (!e.shiftKey) return;
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;
    if (e.key.toLowerCase() === 'd') {
        const target = e.target as HTMLElement | null;
        if (target) {
            const tag = target.tagName;
            if (
                tag === 'INPUT' ||
                tag === 'TEXTAREA' ||
                target.isContentEditable
            )
                return;
        }
        e.preventDefault();
        onNewDocument();
    }
}

// Use VueUse's useEventListener for automatic cleanup and HMR safety
useEventListener(window, 'keydown', handleDocumentShortcut);
let compactionRequestRevision = 0;
useEventListener(window, 'or3:compact-thread', async (event: Event) => {
    const target = (event as CustomEvent<{ threadId?: unknown; generation?: unknown }>).detail;
    if (!target || typeof target.threadId !== 'string' || target.generation !== getWorkspaceGeneration()) return;
    const request = ++compactionRequestRevision;
    try {
        if (workspaceTabsEnabled.value) {
            const opened = await workspaceTabs.openResource({ kind: 'chat', threadId: target.threadId });
            // Superseded means the user navigated elsewhere; that is not a failure.
            if (opened.status === 'superseded') return;
            if (opened.status !== 'activated') throw new Error('Conversation could not be opened.');
        } else {
            const index = activePaneIndex.value;
            await setPaneThread(index, target.threadId);
            const pane = panes.value[index]; if (pane) { pane.mode = 'chat'; pane.documentId = undefined; }
            updateUrl();
        }
        await nextTick();
        const destination = panes.value[activePaneIndex.value];
        if (request !== compactionRequestRevision || getWorkspaceGeneration() !== target.generation
            || destination?.mode !== 'chat' || destination.threadId !== target.threadId) return;
        const instance = getPaneComponentRef(destination.id);
        if (!instance?.compactThread) throw new Error('Conversation is still opening. Use Compact when it is ready.');
        await instance.compactThread();
        closeSidebarIfMobile();
    } catch {
        if (request === compactionRequestRevision && getWorkspaceGeneration() === target.generation) toast.add({
            title: 'Unable to compact', description: 'Open the conversation and use Compact when its source and model are ready.', color: 'warning',
        });
    }
});
</script>
<style scoped src="./PageShell.css"></style>
<style scoped>
.pane-mobile-footer {
    flex: none;
    display: flex;
    flex-direction: column;
}
:global(#page-container[data-keyboard-open] .pane-mobile-footer) { display: none; }
/* The separate mobile footer already reserves the safe area below its tabs. */
:global(#page-container:not([data-keyboard-open]):has(.pane-mobile-footer) .chat-container-root :is(.chat-input-wrapper, .chat-inner-input-container)) {
    padding-bottom: 0 !important;
}
.mobile-toolbar-host {
    container: home-editor / inline-size;
}
#top-nav > .mobile-toolbar-host {
    display: none;
    --or3-workspace-chrome-mobile-size: 46px;
}
#top-nav:has(.mobile-toolbar-host > *) {
    padding-inline: 0;
}
#top-nav > .mobile-toolbar-host:has(> *) {
    display: block;
    width: 100%;
    pointer-events: auto;
}
#top-nav > .mobile-toolbar-host:has(> *) ~ * {
    display: none;
}
.workspace-pane-cached-view {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
}

.pane-container--mobile-header {
    overflow-x: clip;
    overscroll-behavior-x: none;
}

[data-swipe-placeholder] {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 3;
}

[data-swipe-reveal] {
    background: var(--md-surface);
}

.workspace-swipe-hint {
    display: flex;
    height: 100%;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    font-size: 1rem;
    font-weight: 600;
    color: var(--md-on-surface);
}

.workspace-pane-cached-hidden[data-swipe-preview] {
    z-index: 2;
}
.workspace-pane-cached-hidden[data-swipe-preview] :is(.home-mobile-scroll, .chat-message-list) {
    visibility: visible;
}

.workspace-pane-cached-hidden {
    position: absolute;
    inset: 0;
    visibility: hidden;
    pointer-events: none;
    z-index: -1;
    contain: strict;
    overflow: hidden;
}

.workspace-pane-cached-hidden:not([data-swipe-preview]) {
    content-visibility: hidden;
}
</style>
