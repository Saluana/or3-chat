<template>
    <main
        ref="containerRoot"
        v-bind="containerProps"
        :class="[
            'chat-container-root flex w-full flex-1 h-full min-h-0 flex-col overflow-hidden relative [container:chat-pane/size]',
            containerProps?.class ?? '',
            { 'chat-container--empty': emptyScreen },
            { 'chat-container--home-editing': workspaceHomeEditorOpen },
            { 'chat-container--mobile-home': mounted && isMobile && emptyScreen },
            { 'chat-container--rebinding': paneRebinding },
        ]"
        :aria-busy="paneRebinding || undefined"
    >
        <div v-if="paneRebinding" class="chat-rebinding-status or3-loading-delay" role="status">Loading…</div>
        <!-- Virtualized messages (Req 3.1) -->
        <!-- Or3Scroll is now the scroll container -->
        <!-- Virtualized messages (Req 3.1) -->
        <!-- Or3Scroll is now the scroll container -->
        <!-- The editor draws its draft backdrop itself. -->
        <WorkspaceChatHomeBackdrop
            v-if="emptyScreen && !workspaceHomeEditorOpen"
            :backdrop="activeWorkspaceHome?.backdrop"
            :appearance="emptyAppearance"
            :media-variants="emptyMediaVariants"
            :mode="emptyMode"
        />
        <div v-if="viewActive && actionIconClasses.size" hidden aria-hidden="true">
            <UIcon v-for="{ key, name } in sharedMessageTheme.actionIconPreloads.value" :key="key" :name="name" />
        </div>
        <Or3Scroll
            v-if="!emptyScreen && mounted && (!messageRendererLoad || readyMessageRenderer || visibleSubmission)"
            ref="scroller"
            :items="scrollItems"
            :item-key="messageKey"
            :estimate-height="160"
            :overscan="chatOverscan"
            :tail-count="retainedImageRows"
            :class="{ 'chat-stable-rows': retainedImageRows > 0 }"
            :prefetch-overscan="2400"
            :content-key="scrollContentKey"
            mutation-mode="append-prepend"
            :maintain-bottom="!anyEditing"
            :bottom-threshold="5"
            :padding-bottom="bottomPad"
            :padding-top="28"
            class="chat-message-list"
            :data-scrolled="hasScrolledPastTop || undefined"
            :aria-busy="historyLoading || undefined"
            :style="scrollParentStyle"
            @wheel.passive="historyNavigation = true"
            @touchmove.passive="historyNavigation = true"
            @pointerdown.self="historyNavigation = true"
            @keydown="historyNavigation = true"
            @focusin="historyNavigation = true"
            @scroll="onScroll"
            @prefetchRange="onPrefetchRange"
            @reachTop="emit('reached-top')"
            @reachBottom="emit('reached-bottom')"
        >
            <template #default="{ item, index }">
                <div
                    :key="messageKey(item) || index"
                    class="chat-message-row"
                    :class="[CHAT_MESSAGE_ROW_CLASS, { 'or3-new-content': enteringMessageKeys.has(messageKey(item)) }]"
                    :data-msg-id="item.id"
                    :ref="index === scrollItems.length - 1 ? setLastRowElement : undefined"
                    :data-stream-id="item.stream_id"
                    @animationend.self="onMessageArrivalEnd($event, item)"
                >
                    <div
                        v-if="messageRendererLoad && !readyMessageRenderer && item.id === visibleSubmission?.message.id"
                        class="chat-message-container cm-user retro-message-user bg-primary text-(--md-on-primary) ml-auto w-fit min-w-[140px] max-w-full rounded-[var(--md-border-radius)] p-2 px-4 pb-5 first:mt-3 first:mb-6"
                    >
                        <ul v-if="visibleSubmission.attachmentNames.length" class="mb-3 text-sm">
                            <li v-for="(name, i) in visibleSubmission.attachmentNames" :key="i">{{ name }}</li>
                        </ul>
                        <div class="cm-text-user whitespace-pre-wrap wrap-anywhere">
                            <div class="line-clamp-6">{{ item.text }}</div>
                        </div>
                    </div>
                    <ChatMessageHost
                        v-else
                        :renderer="readyMessageRenderer ?? messageRenderer"
                        :message="item"
                        :thread-id="props.threadId"
                        :can-retry="item.id === retryTargetId"
                        :retry-disabled="busy"
                        :revision-disabled="busy"
                        :compaction-action="compactionActionFor(item)"
                        :history-retrieval-available="
                            historyRetrievalAvailable
                        "
                        @retry="onRetry"
                        @select-answer-version="onSelectAnswerVersion"
                        @continue="onContinue"
                        @branch="onBranch"
                        :on-view-compaction-source="onViewCompactionSource"
                        :on-view-related-thread="onViewRelatedThread"
                        @edited="onEdited"
                        :on-begin-edit="onBeginEdit"
                        :on-end-edit="onEndEdit"
                    />
                </div>
            </template>
        </Or3Scroll>
        <!-- Bottom-anchored like the real list, so messages replace the
             placeholder in place instead of dropping in from the top. -->
        <div
            v-else-if="!themeEmptyAppearance && !activeWorkspaceHome"
            class="or3-loading-delay chat-message-list flex-1 min-h-0 px-4 pt-7 flex flex-col justify-end"
            :style="{ ...scrollParentStyle, paddingBottom: `${bottomPad}px` }"
            aria-hidden="true"
        >
            <div v-if="threadId" class="mx-auto w-full max-w-[780px] space-y-6 animate-pulse">
                <div class="ml-auto h-12 w-2/3 bg-[var(--md-surface-variant)]" />
                <div class="h-24 w-5/6 bg-[var(--md-surface-variant)]" />
            </div>
        </div>

        <UButton
            v-if="canCustomizeWorkspaceHome && emptyChatEligible && viewActive && !workspaceHomeEditorOpen"
            ref="customizeButton" class="workspace-chat-home-customize"
            color="neutral" variant="outline" size="sm" icon="i-lucide-paintbrush"
            aria-label="Customize start screen"
            @click="openWorkspaceHomeEditor"
        >
            <span class="workspace-chat-home-customize-label">Customize</span>
        </UButton>

        <div v-if="homePublished && !workspaceHomeEditorOpen && emptyChatEligible" role="status" class="home-published">
            Your start screen is live. Members see it on their next new chat.
        </div>

        <!-- First-run welcome: true modal layer above mobile input (z-40) -->
        <Teleport to="body">
            <Transition name="chat-welcome" appear :css="viewActive && welcomeContextReady">
                <div
                    v-if="showWelcomeCard"
                    class="fixed inset-0 z-50 bg-[color:color-mix(in_oklab,var(--md-scrim,#000)_45%,transparent)]"
                    data-welcome-backdrop
                    @pointerdown.self.prevent
                    @click.self="welcomeCardRef?.dismissFromBackdrop()"
                >
                    <ChatWelcomeCard ref="welcomeCardRef" @dismiss="onWelcomeDismiss" />
                </div>
            </Transition>
        </Teleport>

        <!-- Input area overlay -->
        <div
            v-bind="inputWrapperProps"
            :class="[
                'chat-input-wrapper',
                inputWrapperClass,
                inputWrapperProps?.class ?? '',
            ]"
            :style="inputWrapperStyle"
        >
            <!-- A pending first send hides (not unmounts) the home, so a rejected
                 send reveals the same instance without replaying its loading state. -->
            <div v-if="emptyScreen || homeHeldForSend" v-show="emptyScreen"
                :class="mounted && isMobile ? 'home-mobile-scroll' : 'contents'">
                <!-- Keep a real parent around the async theme component while history
                     replaces the empty state. Its pending Suspense placeholder must
                     not become an anchor in the chat's outer render block. -->
                <WorkspaceChatHomeEditor
                    v-if="workspaceHomeEditorOpen"
                    v-model:open="workspaceHomeEditorOpen"
                    @published="showPublishedNotice"
                    @create="createHomeWidget"
                    :widget-edit="workspaceHomeWidgetEdit"
                    :backdrop-host="isMobile ? containerRoot : undefined"
                    :available-actions="availableEmptyActionIds"
                />
                <!-- Keep live views and their unsent form values while the editor shows samples. -->
                <div v-if="shownHome.home || shownHome.theme" v-show="!workspaceHomeEditorOpen"
                    :class="mounted && isMobile || customEmptyState && shownHome.theme ? 'contents' : 'home-desktop-scroll'"
                    :inert="workspaceHomeEditorOpen || undefined">
                    <component
                        :is="customEmptyState" v-if="shownHome.theme && customEmptyState"
                        :key="emptyMediaKey" :appearance="shownHome.theme" :actions="emptyActions" @action="onEmptyChatAction"
                    />
                    <WorkspaceChatHomeView
                        v-else
                        :key="JSON.stringify([authSessionState?.session?.user?.id, activeWorkspaceHomeId])"
                        :layout="shownHome.home ?? emptyThemeLayout"
                        :phone="mounted && isMobile"
                        :initial-layout="!mounted"
                        :appearance="emptyAppearance"
                        :media-variants="emptyMediaVariants"
                        :available-actions="availableEmptyActionIds"
                        :owner="authSessionState?.session?.role === 'owner'"
                        :can-edit="workspaceHome?.canEdit"
                        @action="onEmptyChatAction"
                        @prompt="props.paneId && appendHomePrompt(props.paneId, props.tabId, $event)"
                        @edit-widget="editUnavailableWorkspaceWidget"
                        @customize="customizeFromHome"
                    />
                </div>
            </div>
            <div
                v-bind="innerInputContainerProps"
                :inert="workspaceHomeEditorOpen || undefined"
                @pointerdown.capture="prewarmComposer"
                @mousedown.capture="deferMobileButtonFocus"
                @click.capture="deferMobileButtonFocus"
                @beforeinput.capture.once="prewarmComposer"
                :class="[
                    'chat-inner-input-container',
                    innerInputContainerClass,
                    innerInputContainerProps?.class ?? '',
                    'relative',
                ]"
            >
                <Transition name="or3-fade">
                <div v-show="scrollToBottomVisible"
                    class="absolute bottom-full left-0 right-0 mb-2 flex justify-center pointer-events-none"
                    :inert="!scrollToBottomVisible"
                >
                    <!-- The distance fade lives on an inner layer so it cannot
                         override the wrapper's enter fade. -->
                    <div
                        class="chat-scroll-to-bottom-backdrop transition-opacity duration-200"
                        :style="{ opacity: scrollToBottomOpacity }"
                    >
                        <UButton
                            v-bind="scrollToBottomButtonProps"
                            @click="scrollToBottom"
                            class="chat-scroll-to-bottom"
                            :class="{ 'pointer-events-auto': scrollToBottomVisible }"
                        />
                    </div>
                </div>
                </Transition>
                <Transition name="or3-reveal">
                <div
                    v-if="retryPending && !loading"
                    role="status"
                    aria-live="polite"
                    class="absolute bottom-full left-0 right-0 mb-12 flex justify-center pointer-events-none"
                >
                    <span class="rounded-full bg-(--md-surface) px-3 py-1 text-sm shadow-sm">
                        Preparing retry…
                    </span>
                </div>
                </Transition>
                <component
                    v-if="customChatInput"
                    :is="customChatInput"
                    ref="cardComposer"
                    v-bind="composerBindings"
                    :container-width="containerWidth"
                    class="chat-input pointer-events-auto w-full max-w-[780px] mx-auto mb-1 sm:mb-2"
                />
                <div v-else :class="composerShell?.shellClass ?? 'contents'">
                    <ChatInputDropper
                        ref="cardComposer"
                        v-bind="composerBindings"
                        :class="['chat-input pointer-events-auto w-full max-w-[780px] mx-auto mb-1 sm:mb-2', composerShell?.dropperClass]"
                        :container-width="composerShell?.compactWidth ? 1 : containerWidth"
                    />
                </div>
                <MobilePaneNavigation
                    v-if="showMobileNavigation && mobileNav"
                    ref="navigationBar"
                    :mobile-nav="mobileNav"
                    :at-start="emptyChatEligible"
                />
                <!-- Reserve the bar before the client can resolve workspace actions. -->
                <div v-else-if="!mounted && mobileNav" class="chat-mobile-nav" aria-hidden="true" />
            </div>
        </div>
    </main>
</template>

<script setup lang="ts">
import { useObservedElementSize } from '~/composables/ui/useObservedElementSize';
import MobilePaneNavigation from './MobilePaneNavigation.vue';
import { mobileChatNavigationKey } from './mobile-navigation';
import { presentError } from '~~/shared/errors';
import { disclosureMotionDuration } from '~/utils/motion';
import { delegatedChatController } from '~/utils/chat/delegated-chat-runtime';
import { provideToolCardFrameBudget } from '~/composables/chat/tool-card-frame-budget';
import {
    mediaPaneKey,
    createToolCardChatBridge,
    provideToolCardChatBridge,
} from '~/composables/chat/tool-card-chat-bridge';
import { pluginOk, pluginError } from '@or3/plugin-sdk';
// Refactored ChatContainer (Task 4) – orchestration only.
// Reqs: 3.1,3.2,3.3,3.4,3.5,3.6,3.10,3.11
import {
    shallowRef,
    defineAsyncComponent,
    shallowReactive,
    toRaw,
    computed,
    watch,
    ref,
    reactive,
    isRef,
    type Ref,
    type CSSProperties,
    type Component,
    type ComponentPublicInstance,
    onActivated,
    onBeforeUnmount,
    onDeactivated,
    onMounted,
    nextTick,
    inject,
    provide,
} from 'vue';

import {
    getPanePendingPrompt,
    clearPanePendingPrompt,
    setPanePendingPrompt,
    setupPanePromptCleanup,
    usePanePendingPrompt,
} from '~/composables/core/usePanePrompt';
import type {
    ChatMessage as ChatMessageType,
    ChatRequestState,
    SendResult,
} from '~/utils/chat/types';
import { Or3Scroll, type Or3ScrollPrefetchRange } from 'or3-scroll';
import { getComposerShell } from '~/theme/_shared/composer-shell';
import ChatInputDropper from '~/components/chat/ChatInputDropper.vue';
import type { ChatInputSendPayload } from './chat-input/send-payload';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import ChatMessageHost from '~/components/chat/ChatMessageHost.vue';
import WorkspaceChatHome from './home/WorkspaceChatHome.vue';
import { homeForPane } from './home/widget-assets';
import WorkspaceChatHomeBackdrop from './home/WorkspaceChatHomeBackdrop.vue';
import { useWorkspaceChatHomeTheme } from '~/composables/chat/useWorkspaceChatHomeTheme';
import type { EmptyChatActionId } from '~/theme/_shared/chat-empty-state';
import { chatMessageViewKey, useChatMessageSharedTheme } from '~/composables/chat/useChatMessageSharedTheme';
import { useEmptyChatActionHost } from '~/composables/chat/useEmptyChatActions';
import { useSignInGate } from '~/composables/auth/useSignInGate';
import { appendHomePrompt, focusPaneInput } from '~/composables/chat/useChatInputBridge';
import { useNuxtApp } from '#app';
import { loadAsyncComponent } from '~/utils/prefetch-when-idle';
import { CORE_APP_COMPONENT_DEFAULTS } from '~/theme/_shared/theme-components-registry';
import 'or3-scroll/style.css';
import { useEventListener, useMediaQuery, useTimeoutFn } from '@vueuse/core';
import { isMobile } from '~/state/global';
import { ensureUiMessage } from '~/utils/chat/uiMessages';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { useToast, useHooks, useChat, useRuntimeConfig, useRoute, useState } from '#imports';
import { getMaxMessageFileHashes } from '~/db/files-util';
import { newId } from '~/db/util';
import { kv } from '~/db';
import { captureWorkspaceOperation } from '~/utils/chat/workspace-access';
import { COMPOSER_MESSAGE_ID, hasDurableSendAcceptance } from '~/utils/chat/types';
import { getDb, getActiveWorkspaceId, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { useLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { liveQuery, type Subscription } from 'dexie';
import { useChatActions } from '~/composables/chat/useChatActions';
import { provideChatBranchAnchors } from '~/composables/projects/useChatBranchAnchors';
import { provideChatProjectOwner } from '~/composables/projects/useChatProjectOwner';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { useModelStore } from '~/composables/chat/useModelStore';
import { isOpenAiModel } from '~~/shared/openai/models';
import { readLocalOpenAiKey } from '~/core/auth/useOpenAiKey';
import { useChatToolPreferences } from '~/composables/chat/useChatToolPreferences';
import { useToolRegistryRead } from '~/utils/chat/tool-registry-store';
import { DEFAULT_CHAT_MODEL } from '~~/shared/ai/chat-model';
import { appendModelVariant } from '~~/shared/openrouter/model-variants';
import { stripLegacyThinkingSuffix } from '~~/shared/openrouter/selection';
import { resolveSystemPromptText } from '~/utils/chat/useAi-internal/messageBuild';
import {
    hydrateUserApiKeyFromKv,
    useUserApiKey,
} from '~/core/auth/useUserApiKey';
import { resolveOpenRouterKeyAvailability } from '~/core/auth/openRouterKeyAvailability';
import ChatWelcomeCard from '~/components/chat/ChatWelcomeCard.vue';
import { CHAT_MESSAGE_ROW_CLASS } from '~/components/chat/message-layout';
import { guardPendingAttachmentSend } from '~/composables/chat/pendingAttachmentGuard';
import { mediaKindForTool } from '~~/shared/or-media/registry';
import { warmImageSizes } from '~/utils/or-media/image-sizes';
import { provideChatPreviews } from '~/utils/or-media/chat-preview-cache';
import { createMessageMediaPrefetchController } from '~/composables/chat/useMessageMediaPrefetch';
import { primeSentAttachmentThumbnails } from '~/composables/chat/useMessageThumbnails';
import type {
    ChatInstance,
    ImageAttachment,
    StreamState,
} from '../../../types/chat-internal';
import type { UiChatMessage } from '~/utils/chat/uiMessages';
import type { UiWorkflowState } from '~/utils/chat/workflow-types';
import type {
    WorkspaceTabScrollState,
    WorkspaceTabStatus,
} from '~/core/workspace-tabs/types';
// Removed onMounted/watchEffect (unused)

// Debug utilities removed per request.

const model = ref(DEFAULT_CHAT_MODEL);
const pendingPromptId = ref<string | null>(null);
// Track the container without forcing layout during mount.
const containerRoot: Ref<HTMLElement | null> = ref(null);
const { width: containerWidth, height: containerHeight } = useObservedElementSize(containerRoot);
// Live height emitted directly from component for more precise padding (especially during dynamic editor growth)
const mobileNav = inject(mobileChatNavigationKey, null);
const navigationBar = ref<InstanceType<typeof MobilePaneNavigation> | null>(null);
const { height: navigationHeight } = useObservedElementSize(navigationBar, undefined, 'border-box');
const emittedInputHeight = ref<number | null>(null);
// CLS fix: use a stable default height that matches typical input to prevent shift during initial render
// Conservative estimate for chat input (single line + padding + controls)
const DEFAULT_INPUT_HEIGHT = 140;
// Rely on emitted height; fallback to stable default when unavailable
const effectiveInputHeight = computed(
    () => (emittedInputHeight.value ?? DEFAULT_INPUT_HEIGHT) + (navigationBar.value ? navigationHeight.value : 0)
);

// Keep the last reply and its actions in view on short landscape phones.
// Shrink only the extra gap above the composer, leaving room for safe areas.
// Or3Scroll preserves its followingBottom/reading anchor when padding changes.
// Freeze the padding while detached and apply the latest measurement on return.
const bottomPad = computed<number>((previous) => {
    if (!viewActive.value && previous !== undefined) return previous;
    const input = effectiveInputHeight.value;
    if (!isMobile.value) return Math.round(input + 84);
    const available = containerHeight.value - input;
    const gap = containerHeight.value ? Math.min(108, Math.max(32, available - 120)) : 108;
    return Math.round(input + gap);
});

// Use typed CSSProperties for template binding
const scrollParentStyle = computed<CSSProperties>(() => ({
    scrollbarGutter: 'stable', // Prevent layout shift when scrollbar appears
    '--composer-height': `${effectiveInputHeight.value}px`,
}));

// Mobile fixed wrapper classes/styles
// Use CSS breakpoints (not JS isMobile) so SSR HTML matches the first client
// render. ChatContainer is async-hydrated after useResponsiveState may already
// have flipped global isMobile, which previously caused hydration class mismatches.
// Breakpoint matches useResponsiveState and Tailwind's md boundary.
const inputWrapperClass =
    'pointer-events-none absolute inset-x-0 bottom-0 z-10 max-md:z-40';
const inputWrapperStyle = computed<CSSProperties>(() => ({
    minHeight: `${DEFAULT_INPUT_HEIGHT}px`, // Reserve space to prevent CLS
    // Prevent child content from changing wrapper height during hydration
    contain: 'layout' as const,
}));
const innerInputContainerClass =
    'pointer-events-none flex justify-center md:pr-[11px] px-1 pb-2 max-md:pb-[calc(env(safe-area-inset-bottom)+6px)]';
function onInputResize(e: { height: number }) {
    // Detached or temporarily hidden composers can report zero during layout.
    if (e?.height > 0) emittedInputHeight.value = e.height;
}

function onModelChange(newModel: string) {
    model.value = newModel;
    // Silenced model change log.
}

const props = defineProps<{
    threadId?: string;
    messageHistory?: ChatMessageType[];
    recentMessages?: ChatMessageType[];
    openingPending?: Promise<boolean | undefined>;
    paneId?: string; // forwarded so ChatInputDropper can register with bridge
    tabId?: string; // owns draft and scroll mementos, distinct from paneId
}>();

const emit = defineEmits<{
    (e: 'thread-selected', id: string, originTabId?: string): void;
    (e: 'compaction-committed', target: { threadId: string; messageId: string; originThreadId: string; generation: number }): void;
    (e: 'view-compaction-source', target: { threadId: string; messageId: string; originThreadId: string; scrollMessageId?: string; generation: number }): void;
    (e: 'view-related-thread', target: { threadId: string; originThreadId: string; anchorMessageId: string; generation: number }): void;
    (e: 'reached-top'): void;
    (e: 'reached-bottom'): void;
    (e: 'tab-status', status: WorkspaceTabStatus, tabId?: string): void;
}>();

// ── First-run welcome card ──────────────────────────────────────────────
// Shown only when the chat is empty AND the user has no usable OpenRouter
// key. Disappears automatically once a key exists; dismissal is persisted.
const welcomeCardRef = ref<InstanceType<typeof ChatWelcomeCard> | null>(null);
const WELCOME_DISMISS_KV_KEY = 'or3_welcome_card_dismissed';
// Teleports remain in body when KeepAlive caches their chat view. Presentation
// must follow the same activity boundary as the view's other UI work.
const viewActive = useCachedViewActivity();
const delegatedWorkspaceGeneration = ref(getWorkspaceGeneration());
const stopDelegatedWorkspace = subscribeActiveWorkspaceDb(event => { delegatedWorkspaceGeneration.value = event.generation; });
onBeforeUnmount(stopDelegatedWorkspace);
const runtimeConfig = useRuntimeConfig();
const route = useRoute();
const welcomePreviewRequested = computed(() => route.query.welcome === '1');
const welcomePreviewDismissed = ref(false);
// Managed Cloud must let an anonymous visitor reach the sign-in control before
// showing the OpenRouter first-run card. The shared auth-session state is
// populated by useSessionContext after sign-in; local/static builds have no
// auth gate and may show the card immediately.
const authSessionState = useLocalWorkspaceSession();
const welcomeContextReady = computed(() => {
    void delegatedWorkspaceGeneration.value;
    const session = authSessionState.value?.session;
    return runtimeConfig.public.ssrAuthEnabled !== true || session?.authenticated === true &&
        session.workspace?.id === getActiveWorkspaceId();
});
const { apiKey, connectionStatus } = useUserApiKey();
const keyStateReady = ref(false);
const welcomeDismissed = ref(true); // default hidden until hydrated
// Start the independent reads while this component is being set up. Commit only
// after mount so SSR and client hydration still begin with the same hidden card.
const welcomeWorkspaceGeneration = getWorkspaceGeneration();
const welcomeModels = useModelStore();
// A working OpenAI key needs no OpenRouter connection. Only local signals are read:
// the first-run card never fetches the model catalog.
async function hasOpenAiKey(): Promise<boolean> {
    if ((runtimeConfig.public as { openai?: { hasInstanceKey?: boolean } }).openai?.hasInstanceKey === true) return true;
    if (runtimeConfig.public.ssrAuthEnabled !== true && await readLocalOpenAiKey()) return true;
    return (await welcomeModels.loadCachedModels())?.some(entry => isOpenAiModel(entry.id)) ?? false;
}
const readWelcomeState = () => Promise.allSettled([
    hydrateUserApiKeyFromKv(),
    kv.get(WELCOME_DISMISS_KV_KEY),
    hasOpenAiKey(),
]);
const welcomeStateReady = import.meta.client ? readWelcomeState() : null;
const openAiUsable = ref(false);
const dashboardModalOpen = inject<Ref<boolean>>('or3:dashboard-modal-open', ref(false));
const openRouterAvailability = computed(() =>
    resolveOpenRouterKeyAvailability(runtimeConfig.public?.openRouter)
);

let welcomeReadyGeneration: number | undefined;
// A dismissal remains optimistic in its owning view while KV persistence finishes.
let welcomeDismissedGeneration: number | undefined;
const showWelcomeCard = computed(
    () =>
        runtimeConfig.public.pluginDevelopment !== true &&
        viewActive.value &&
        keyStateReady.value &&
        welcomeContextReady.value &&
        welcomeReadyGeneration === delegatedWorkspaceGeneration.value &&
        !dashboardModalOpen.value &&
        (welcomePreviewRequested.value
            ? !welcomePreviewDismissed.value
            : !welcomeDismissed.value &&
              openRouterAvailability.value.canAcceptUserKey &&
              connectionStatus.value === 'disconnected' &&
              !openRouterAvailability.value.hasUsableKey(apiKey.value) && !openAiUsable.value &&
              allMessages.value.length === 0)
);

function onWelcomeDismiss(): void {
    if (!viewActive.value || !welcomeContextReady.value || welcomeReadyGeneration !== getWorkspaceGeneration()) return;
    if (welcomePreviewRequested.value) {
        welcomePreviewDismissed.value = true;
        return;
    }
    welcomeDismissedGeneration = welcomeReadyGeneration;
    welcomeDismissed.value = true;
    kv.set(WELCOME_DISMISS_KV_KEY, 'true').catch(() => {
        // Persistence failure is non-critical; card just reappears next load.
    });
}

let welcomeMounted = false;
let welcomeHydrationRevision = 0;
async function hydrateWelcomeState(pending = readWelcomeState()): Promise<void> {
    const generation = getWorkspaceGeneration();
    const revision = ++welcomeHydrationRevision;
    keyStateReady.value = false;
    welcomeDismissed.value = true;
    const results = await pending;
    if (!welcomeMounted || !viewActive.value || !welcomeContextReady.value ||
        revision !== welcomeHydrationRevision || generation !== getWorkspaceGeneration()) return;
    const dismissal = results[1];
    welcomeDismissed.value = welcomeDismissedGeneration === generation ||
        dismissal?.status === 'fulfilled' && dismissal.value?.value === 'true';
    openAiUsable.value = results[2].status === 'fulfilled' && results[2].value === true;
    welcomeReadyGeneration = generation;
    keyStateReady.value = true;
}
onMounted(() => {
    welcomeMounted = true;
    if (viewActive.value && welcomeContextReady.value) void hydrateWelcomeState(
        welcomeWorkspaceGeneration === getWorkspaceGeneration() && welcomeStateReady ? welcomeStateReady : undefined,
    );
});
onBeforeUnmount(() => {
    welcomeMounted = false;
    welcomeHydrationRevision++;
});

// Register pane-close cleanup after Nuxt app context is available.
setupPanePromptCleanup();

// Initialize chat composable and make it refresh when threadId changes
// Initialized defensively (HMR can briefly leave it null in re-eval window)
// If pane has a pending prompt selection (chosen before thread exists) seed it
const promptOwnerId = computed(() => props.tabId ?? props.paneId);
if (promptOwnerId.value) {
    const pre = getPanePendingPrompt(promptOwnerId.value);
    if (pre) pendingPromptId.value = pre;
}
const panePendingPrompt = usePanePendingPrompt(promptOwnerId);
const chat = shallowRef<ChatInstance & { prewarmSendPipeline?: () => void }>(
    useChat(
        props.messageHistory,
        props.threadId,
        pendingPromptId.value || undefined,
        { historyAlreadyLoaded: true, openingPending: props.openingPending,
            toolDraftId: () => promptOwnerId.value, paneBindingOwnedByView: true }
    ) as ChatInstance
);
// The child runner owns its foreground stream independently of any pane.
// A pane viewing that thread projects the runner until its terminal DB write.
// Auth bootstrap can select a workspace after setup; cached chats also need
// the latest dismissal when reactivated. Keep stale reads from either path out.
watch([delegatedWorkspaceGeneration, viewActive, welcomeContextReady], () => {
    if (!welcomeMounted) return;
    if (viewActive.value && welcomeContextReady.value) void hydrateWelcomeState();
    else {
        welcomeHydrationRevision++;
        keyStateReady.value = false;
    }
});
const visibleChat = computed(() => {
    void delegatedWorkspaceGeneration.value;
    return delegatedChatController(props.threadId) ?? chat.value;
});
// Ensure history + background job reattachment on initial load
void chat.value?.ensureHistorySynced?.();
let deferredHistory: {
    messages: ChatMessageType[];
    replies: Map<string, string | undefined>;
    threadId: string | undefined;
} | undefined;

// Tab activation rebinds this pane before the incoming history has loaded.
// Reset the scroller when the shown conversation changes, together with its
// rows; resetting on the binding alone re-renders the outgoing history.
const scrollContentKey = ref(props.tabId ?? props.threadId ?? 'new-thread');
const paneRebinding = ref(false);
let paneRebindRevision = 0;

// Watch the thread and its history together. A pane replaces both at once when
// it switches conversations; that loaded history seeds the switch, so the list
// never empties while the composable reads the same rows again.
watch(
    [() => props.threadId, () => props.messageHistory, () => props.tabId],
    async ([newId, mh, newTabId], [oldId, oldHistory, oldTabId]) => {
        const historyChanged = mh !== oldHistory;
        if (newId === oldId && (newTabId === oldTabId || Boolean(newId))) {
            syncMessageHistory(mh);
            return;
        }
        deferredHistory = undefined;
        const currentId = chat.value?.threadId?.value;
        // Avoid re-initializing if the composable already set the same id (first-send case)
        if (newId && currentId && newId === currentId) {
            if (paneRebinding.value) {
                paneRebindRevision++;
                scrollContentKey.value = newTabId ?? newId;
                void chat.value?.switchThread?.(newId);
            }
            paneRebinding.value = false;
            if (historyChanged) syncMessageHistory(mh);
            return;
        }
        const rebindRevision = ++paneRebindRevision;
        scrollContentKey.value = newTabId ?? newId ?? 'new-thread';
        // Rebind in place — never call useChat() outside setup (inject warning).
        paneRebinding.value = true;
        // With the incoming rows in hand (seeded or a blank chat), show the pane
        // as soon as they replace the outgoing ones. Durable-job reattachment
        // and reconciliation only update those rows in place; an anchored
        // scroll restore hides the list itself (see restoreViewState).
        const releaseOnHistoryReady = !newId || historyChanged
            ? { onHistoryReady: () => { if (rebindRevision === paneRebindRevision) paneRebinding.value = false; } }
            : {};
        try {
            await chat.value?.switchThread?.(newId, {
                pendingPromptId: pendingPromptId.value || undefined,
                ...(newId && historyChanged
                    ? { seedMessages: mh ?? [], historyAlreadyLoaded: true }
                    : {}),
                ...releaseOnHistoryReady,
            });
        } catch (e) {
            if (import.meta.dev) {
                console.warn(
                    '[ChatContainer] switchThread failed during thread switch',
                    e
                );
            }
        } finally {
            if (rebindRevision === paneRebindRevision) paneRebinding.value = false;
        }
    }
);

// Keep composable messages in sync when parent provides an updated messageHistory
function syncMessageHistory(mh: ChatMessageType[] | undefined) {
    if (!chat.value) return;
    // While streaming, don't clobber the in-flight assistant placeholder with stale DB content
    if (chat.value.loading.value) {
        const replies = new Map(chat.value.messages.value
            .filter(message => message.role === 'assistant' && message.pending)
            .map(message => [message.id, message.stream_id] as const));
        const request = chat.value.requestState?.value;
        if (request?.status === 'streaming') {
            // Foreground replies live outside messages[], and pending is
            // cleared on the first token rather than at stream completion.
            replies.set(request.assistantMessageId, chat.value.streamId.value);
        } else {
            const tail = chat.value.tailAssistant?.value;
            if (tail?.stream_id && tail.stream_id === chat.value.streamId.value) {
                replies.set(tail.id, tail.stream_id);
            }
        }
        deferredHistory = {
            threadId: props.threadId,
            messages: mh || [],
            replies,
        };
        return;
    }
    deferredHistory = undefined;
    // A reload may see admission before the job ID arrives. That view has
    // no tracker to settle its placeholder; accept the synced terminal row.
    // A stale snapshot missing an unfinished reply must never erase it.
    const pending = chat.value.messages.value.filter(message => message.role === 'assistant' && message.pending);
    if (pending.length) {
        const saved = new Map((mh || []).map(message => [message.id, message]));
        if (pending.some(message => saved.get(message.id)?.pending !== false)) return;
    }
    chat.value.replaceCanonicalHistory?.(mh || []);
}

watch(() => chat.value.loading.value, loading => {
    if (loading || !deferredHistory) return;
    const deferred = deferredHistory;
    deferredHistory = undefined;
    // The final DB write can arrive before the local stream settles. Apply
    // that saved history afterward only if it contains our completed reply.
    const saved = new Map(deferred.messages.map(message => [message.id, message]));
    if (deferred.threadId === props.threadId && deferred.replies.size
        && [...deferred.replies].every(([id, streamId]) => {
            const reply = saved.get(id);
            return reply?.pending === false && (!streamId || reply.stream_id === streamId);
        })) {
        chat.value.replaceCanonicalHistory?.(deferred.messages);
    }
});

// When a new thread id is created internally (first send), propagate upward once
let newThreadOriginTabId: string | undefined;
watch(
    () => chat.value?.threadId?.value,
    (id, prev) => {
        if (!prev && id) {
            if (newThreadOriginTabId) emit('thread-selected', id, newThreadOriginTabId);
            else emit('thread-selected', id);
            // Clear pending prompt (and pane-level cached) since it's applied
            if (newThreadOriginTabId ?? promptOwnerId.value) clearPanePendingPrompt((newThreadOriginTabId ?? promptOwnerId.value)!);
            newThreadOriginTabId = undefined;
            pendingPromptId.value = null;
        }
    }
);

// Render messages with content narrowed to string for ChatMessage.vue
// messages already normalized to UiChatMessage with .text in useChat composable
// Filter out tool messages (internal implementation details shown inline in assistant messages)
// Render a cold tab's newest complete turns without making a partial
// transcript authoritative for generation, recovery or attachment selection.
const messages = computed<UiChatMessage[]>(() => {
    if (props.recentMessages && visibleChat.value === chat.value)
        return props.recentMessages.filter(row => row.role !== 'tool').map(ensureUiMessage);
    return visibleChat.value?.messages?.value || [];
});
const submission = shallowRef<{
    token: object;
    message: UiChatMessage;
    attachmentNames: string[];
    ownsView: () => boolean;
    finished: boolean;
}>();
const visibleSubmission = computed(() => submission.value?.ownsView() ? submission.value : undefined);
// Declare before every computed/watch that can run eagerly during setup.
// Vue evaluates immediate effects synchronously, so this must not sit below
// `workflowRunning` (which reads it during the first render).
const workflowStates = reactive(new Map<string, UiWorkflowState>());

const loading = computed(() => visibleChat.value?.loading?.value || false);
const { retryPending, actionPending, bindCompaction } = useChatActions(
    () => chat.value?.threadId.value,
    () => historyLoading.value || streamingActive.value || !!(visibleSubmission.value && !visibleSubmission.value.finished)
);
const backgroundJobId = computed(() =>
    unwrapRef(chat.value?.backgroundJobId ?? null)
);
const backgroundJobMode = computed(() =>
    unwrapRef(chat.value?.backgroundJobMode ?? 'none')
);
const backgroundStreaming = computed(
    () => Boolean(backgroundJobId.value) && backgroundJobMode.value !== 'none'
);
const workflowRunning = computed(() => {
    if (workflowStates.size === 0) return false;
    for (const msg of messages.value) {
        if (!msg.id) continue;
        const wf = workflowStates.get(msg.id);
        if (wf?.executionState === 'running') return true;
    }
    return false;
});
const streamingActive = computed(
    () => loading.value || workflowRunning.value || backgroundStreaming.value
);
// The preview can accept a draft before the controller has its canonical history.
const historyLoading = computed(() => !!props.recentMessages);
watch(
    [() => props.tabId, streamingActive, historyLoading],
    ([tabId, streaming, preview]) => {
        // The tab host owns 'loading' and its reload intent until the pane binds.
        if (tabId && !preview) emit('tab-status', streaming ? 'streaming' : 'idle', tabId);
    },
    { immediate: true }
);
const inputLoading = computed(
    () => actionPending.value || loading.value || backgroundStreaming.value
);

// Tail streaming now provided directly by useChat composable
// `useChat` returns many refs; unwrap common ones so computed values expose plain objects/primitives
function unwrapRef<T>(refOrValue: T | Ref<T>): T {
    return isRef(refOrValue) ? refOrValue.value : refOrValue;
}

const streamId = computed(() => unwrapRef(visibleChat.value?.streamId));
const streamState = computed<StreamState | null>(() => {
    const state = visibleChat.value?.streamState as
        | Ref<StreamState | null>
        | StreamState
        | null
        | undefined;
    return unwrapRef<StreamState | null>(state ?? null);
});
// Stream text + reasoning (from unified stream accumulator)
// Tail assistant from composable (kept out of history until next user send)
function readTailAssistant(): UiChatMessage | null {
    const t = visibleChat.value?.tailAssistant as
        | Ref<UiChatMessage | null>
        | UiChatMessage
        | null
        | undefined;
    return unwrapRef<UiChatMessage | null>(t ?? null);
}
// Live streaming deltas (while active) to overlay into tailAssistant
const streamReasoning = computed(() => streamState.value?.reasoningText || '');
const tailDisplay = computed(() => streamState.value?.text || '');
// Removed tail char delta logging.
// Current thread id for this container (reactive)
const currentThreadId = computed(() => chat.value?.threadId?.value);
provideChatProjectOwner(() => props.threadId ?? currentThreadId.value);
provideChatBranchAnchors(() => props.threadId ?? currentThreadId.value);
// Tail active means stream not finalized
const streamActive = computed(() => !(streamState.value?.finalized ?? false));
// Display logic: if tailAssistant exists, use it; merge live accumulator text while active.
const streamingMessage = computed<UiChatMessage | null>(() => {
    // Read the shallow ref directly so explicit metadata notifications reach
    // this projection even when the underlying object keeps its identity.
    const base = readTailAssistant();
    if (!base) return null;
    const active = streamActive.value && streamId.value;
    if (!active) {
        // Stop can finalize the accumulator before terminal persistence adds
        // the same object to history with its final error and tool state.
        return messages.value.find(row => toRaw(row) === base) ?? { ...base };
    }
    const text = tailDisplay.value || base.text;
    const reasoning = streamReasoning.value || base.reasoning_text || null;
    return {
        ...base,
        text,
        reasoning_text: reasoning,
        // First content hides the empty-response loader, but the stream still
        // owns this row until finalization. Keep parsing and actions pending.
        pending: true,
        stream_id: streamId.value, // Ensure stream_id is present for keying
    };
});

// A continuation can already be present in stable history.
const stableMessages = computed<UiChatMessage[]>(() => messages.value);

// Combine stable messages and streaming message for Or3Scroll
// Reactive bridge: track workflow states by message id
function isUiWorkflowState(v: unknown): v is UiWorkflowState {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const r = v as Record<string, unknown>;
    if (typeof r.workflowId !== 'string') return false;
    if (typeof r.workflowName !== 'string') return false;
    if (typeof r.executionState !== 'string') return false;
    if (!Array.isArray(r.executionOrder)) return false;
    if (r.currentNodeId !== null && typeof r.currentNodeId !== 'string')
        return false;
    if (typeof r.nodeStates !== 'object' || r.nodeStates === null) return false;
    return true;
}

// Seed workflow state map from loaded messages so reloads show correct status
watch(
    () => messages.value,
    (list) => {
        if (!Array.isArray(list)) return;
        const visibleIds = workflowStates.size ? new Set<string>() : undefined;
        for (const msg of toRaw(list)) {
            if (msg.id) visibleIds?.add(msg.id);
            const wf = msg.workflowState;
            if (!isUiWorkflowState(wf)) continue;
            const existing = workflowStates.get(msg.id);
            const existingVersion = existing?.version ?? -1;
            const nextVersion = wf.version ?? 0;
            if (!existing || nextVersion > existingVersion) {
                workflowStates.set(msg.id, wf);
            }
        }
        if (!visibleIds) return;
        for (const id of Array.from(workflowStates.keys())) {
            if (!visibleIds.has(id)) {
                workflowStates.delete(id);
            }
        }
    },
    { immediate: true }
);

watch(
    () => props.threadId,
    () => {
        workflowStates.clear();
    }
);

function deriveWorkflowText(wf: UiWorkflowState): string {
    if (!wf) return '';
    // Only return finalOutput - never show intermediate node outputs
    // The installed workflow renderer uses finalOutput for its result box.
    if (wf.finalOutput) return wf.finalOutput;
    return '';
}

function mergeWorkflowState(msg: UiChatMessage) {
    const wf = workflowStates.get(msg.id);
    if (!wf) return msg;
    const version = wf.version ?? 0; // Depend on version for reactivity
    const workflowText = deriveWorkflowText(wf);
    const pending = wf.executionState === 'running';
    return {
        ...msg,
        isWorkflow: true,
        workflowState: wf,
        text: workflowText, // never fall back to original message content
        pending,
        _wfVersion: version,
    };
}

// Stable history and workflow projection only recompute when history or workflow
// state changes. Streaming token updates patch the single tail slot in place.
const stableMessagesWithWorkflow = computed(() =>
    workflowStates.size ? stableMessages.value.map(mergeWorkflowState) : [...stableMessages.value]
);
// Token updates can change the tail every frame. Only build an index
// when a tail or optimistic send needs to be reconciled with saved rows.
const needsIdentities = computed(() => Boolean(streamingMessage.value || visibleSubmission.value));
const stableMessageIdentities = computed(() => {
    const identities = new Map<string, number>();
    if (!needsIdentities.value) return identities;
    for (const [index, message] of stableMessages.value.entries()) {
        if (message.id) identities.set(`id:${message.id}`, index);
        if (message.stream_id) identities.set(`stream:${message.stream_id}`, index);
    }
    return identities;
});
const allMessages = shallowRef<UiChatMessage[]>([]);
const enteringMessageKeys = shallowRef<ReadonlySet<string>>(new Set());
let messageEntryTimer: ReturnType<typeof setTimeout> | undefined;

function animateMessages(keys: string[]) {
    if (!keys.length) return;
    const duration = disclosureMotionDuration();
    if (!duration) return;
    clearTimeout(messageEntryTimer);
    enteringMessageKeys.value = new Set([...enteringMessageKeys.value, ...keys]);
    // The first turn may have to mount the virtual scroller before it paints.
    messageEntryTimer = setTimeout(() => {
        enteringMessageKeys.value = new Set();
    }, duration + 1_000);
}

function onMessageArrivalEnd(event: AnimationEvent, message: UiChatMessage) {
    if (event.animationName !== 'or3-content-enter') return;
    const key = messageKey(message);
    if (!enteringMessageKeys.value.has(key)) return;
    const remaining = new Set(enteringMessageKeys.value);
    remaining.delete(key);
    enteringMessageKeys.value = remaining;
}

watch([currentThreadId, allMessages], ([threadId, rows], [previousThread, previous]) => {
    // The first send binds the draft pane to its newly created thread. Its
    // submitted row keeps entering; only a real conversation change resets.
    if (threadId !== previousThread && (previousThread || !inputLoading.value)) {
        clearTimeout(messageEntryTimer);
        enteringMessageKeys.value = new Set();
        return;
    }
    const oldTail = previous.at(-1);
    const anchor = oldTail ? rows.findLastIndex(row => messageKey(row) === messageKey(oldTail)) : -1;
    if (oldTail && anchor < 0) return;
    if (!oldTail && !inputLoading.value && !streamingActive.value) return;
    animateMessages(rows.slice(anchor + 1).map(messageKey));
});
onBeforeUnmount(() => clearTimeout(messageEntryTimer));
const retryTargetId = computed(() => {
    const rows = allMessages.value;
    const latest = rows.findLastIndex(row => row.role === 'user');
    const prompt = rows[latest];
    if (!prompt || (prompt.sourceThreadId && prompt.sourceThreadId !== currentThreadId.value)) return;
    const answer = rows.findLast((row, index) => row.role === 'assistant'
        && (!row.sourceThreadId || row.sourceThreadId === currentThreadId.value)
        && (row.parentTurnId ? row.parentTurnId === (prompt.turnId || prompt.id) : index > latest));
    const submitting = visibleSubmission.value;
    return answer?.id ?? (submitting?.message.id === prompt.id && !submitting.finished ? undefined : prompt.id);
});
// Only the scroller subscribes to tail slot writes. Its resize observer
// measures height changes without synchronously measuring every mounted row.
const scrollItems = shallowRef(shallowReactive(allMessages.value));
function messageKey(message: UiChatMessage) {
    return message.answerVersions ? `answer-version:${message.answerVersions.groupId}` : message.id || message.stream_id || '';
}
const compactionPreferences = useAiSettings();
const compactionModels = useModelStore();
const historyRegistry = useToolRegistryRead();
const chatTools = useChatToolPreferences({ threadId: () => currentThreadId.value, draftId: () => promptOwnerId.value });
const historyRetrievalAvailable = computed(() => {
    const metadata = compactionModels.resolveKnownModel(model.value).model;
    return metadata?.supported_parameters?.includes('tools') === true && historyRegistry.getEnabledDefinitions({
        workspaceId: getActiveWorkspaceId() ?? 'local', threadId: currentThreadId.value ?? null,
    }, chatTools.preferences.value).some((tool) => tool.function.name === 'get_message');
});
const { compaction, busy, begin } = bindCompaction({ threadId: currentThreadId, model,
    apiKey: () => apiKey.value, isCurrent: () => props.threadId === currentThreadId.value,
    getPreferences: async () => { await compactionPreferences.ensureLoaded(); return { ...compactionPreferences.settings.value }; },
    resolveModelMetadata: async (selected) => {
        const result = await compactionModels.resolveContextModel(selected);
        return result.ok ? result.metadata : undefined;
    },
    getTaskSystemPrompt: (threadId) => resolveSystemPromptText({ threadId, activePromptContent: null }),
    onCommitted: (result) => {
        const originThreadId = result.thread.parent_thread_id;
        if (!originThreadId) throw new Error('The saved compacted conversation has no source.');
        emit('compaction-committed', { threadId: result.thread.id, messageId: result.summary.id,
            originThreadId, generation: getWorkspaceGeneration() });
    },
});
async function compactThread(anchorMessageId?: string) {
    if (busy.value) return;
    const result = await compaction.start(anchorMessageId);
    if (!result.ok && result.code !== 'cancelled') toast.add({ title: 'Unable to compact', description: result.message, color: 'warning' });
}
const localCompactionIds = shallowRef<Set<string>>();
// A workspace notification can arrive before the shell replaces the props.
const paneSnapshot = computed(() => ({
    history: props.messageHistory, threadId: props.threadId, generation: getWorkspaceGeneration(),
}));
let compactionOwnerSubscription: Subscription | undefined;
let compactionOwnerRevision = 0;
function bindCompactionOwners() {
    compactionOwnerSubscription?.unsubscribe(); localCompactionIds.value = undefined;
    const token = ++compactionOwnerRevision; const db = getDb(); const generation = getWorkspaceGeneration(); const source = currentThreadId.value;
    if (!source || historyLoading.value) return;
    // A pane's live history already contains the saved rows for exactly
    // this thread. Standalone controllers still need the ownership query.
    const snapshot = paneSnapshot.value;
    if (source === snapshot.threadId && snapshot.history && snapshot.generation === generation) {
        const ids = new Set<string>();
        for (const row of snapshot.history) if (row.id) ids.add(row.id);
        localCompactionIds.value = ids;
        return;
    }
    compactionOwnerSubscription = liveQuery(() => db.messages.where('thread_id').equals(source).primaryKeys()).subscribe({
        next: (ids) => { if (token === compactionOwnerRevision && db === getDb() && generation === getWorkspaceGeneration()) localCompactionIds.value = new Set(ids); },
        error: () => { if (token === compactionOwnerRevision) localCompactionIds.value = undefined; },
    });
}
watch([currentThreadId, paneSnapshot, historyLoading], bindCompactionOwners, { immediate: true });
const stopCompactionOwners = subscribeActiveWorkspaceDb(bindCompactionOwners);
onBeforeUnmount(() => { compactionOwnerRevision++; compactionOwnerSubscription?.unsubscribe(); stopCompactionOwners(); });
const pendingCompactionWork = computed(() => allMessages.value.some(row =>
    row.pending || row.toolCalls?.some(call => !['complete', 'error'].includes(call.status))));
// Only the prefix before the second completed exchange is ineligible by
// position. Resolve ownership and busy state for displayed actions on demand.
const earlyCompactionIds = computed(() => {
    const ids = new Set<string>();
    let turns = 0;
    let pendingUser = false;
    for (const row of allMessages.value) {
        if (row.role === 'user') pendingUser = true;
        if (pendingUser && row.role === 'assistant' && row.text.trim()) {
            if (++turns === 2) break;
            pendingUser = false;
        }
        ids.add(row.id);
    }
    return ids;
});
function anchorCompactionReason(id: string) {
    if (compaction.blockedReason.value) return compaction.blockedReason.value;
    if (pendingCompactionWork.value) return 'Wait for pending generation and tools to settle.';
    if (!localCompactionIds.value) return 'Checking saved messages.';
    if (!localCompactionIds.value.has(id)) return 'Open the original conversation to summarize this message.';
    if (earlyCompactionIds.value.has(id)) return 'Exchange at least two messages and replies before summarizing.';
}
// These finite host-authored reasons share the same controller callback. Keep
// their action objects stable for this pane's lifetime: a fresh object would
// make every mounted message render again on each streaming/scroll revision.
const compactionActions = new Map<string | undefined, {
    start: typeof compactThread;
    blockedReason: string | undefined;
}>();
function compactionActionFor(message: UiChatMessage) {
    const blockedReason = anchorCompactionReason(message.id);
    let action = compactionActions.get(blockedReason);
    if (!action) {
        action = { start: compactThread, blockedReason };
        compactionActions.set(blockedReason, action);
    }
    return action;
}
const threadCompactionBlockedReason = computed(() => {
    if (compaction.blockedReason.value) return compaction.blockedReason.value;
    const anchor = allMessages.value.findLast(row => localCompactionIds.value?.has(row.id));
    return anchor ? anchorCompactionReason(anchor.id) : 'Choose a saved conversation with completed replies.';
});
watch(
    [stableMessagesWithWorkflow, stableMessageIdentities, streamingMessage, visibleSubmission],
    ([stable, identities, tail, send], [previousStable, , previousTail, previousSend]) => {
        const idIndex = tail ? identities.get(`id:${tail.id}`) : undefined;
        const index = idIndex ?? (tail?.stream_id ? identities.get(`stream:${tail.stream_id}`) : undefined);
        // A stream may have acquired a canonical id. Keep that row's key
        // and saved content until the first accumulator frame arrives.
        const canonical = idIndex === undefined && index !== undefined ? stable[index] : undefined;
        const overlay = canonical && tail
            ? { ...canonical, ...tail, id: canonical.id, text: tailDisplay.value || canonical.text }
            : tail;
        const mergedTail = overlay ? mergeWorkflowState(overlay) : null;
        const submission = send && !send.finished && !identities.has(`id:${send.message.id}`)
            ? send.message : null;
        if (mergedTail && stable === previousStable && tail?.id === previousTail?.id &&
            tail?.stream_id === previousTail?.stream_id && send === previousSend) {
            scrollItems.value[index ?? stable.length] = mergedTail;
            return;
        }

        const rows = mergedTail || submission ? [...stable] : stable;
        if (mergedTail) rows[index ?? stable.length] = mergedTail;
        if (submission) rows.push(submission);
        // Share one owned array, with slot-level notifications only for the
        // scroller. History consumers subscribe to structural replacements.
        allMessages.value = rows;
        scrollItems.value = shallowReactive(rows);
    },
    { immediate: true }
);

// Mount extra pixels above and below the viewport for fast touch flings
// so image-heavy rows have more time to render before they come into view.
const finePointer = useMediaQuery('(hover: hover) and (pointer: fine)');
const chatOverscan = computed(() => finePointer.value ? 700 : 1200);

// A short thread fits the initial estimated window, but measuring tall images
// can evict the very rows we just loaded. Keep their DOM nodes through a fling.
// Never pin a long history, a video player, or an unbounded set of images,
// whether they came from an image tool or inline from the model.
const retainedImageRows = computed(() => {
    const rows = scrollItems.value;
    if (finePointer.value || rows.length > 12) return 0;
    let images = 0;
    let hasSavedImage = false;
    for (const row of rows) {
        if (row.role === 'assistant' && row.file_hashes?.length) {
            images += row.file_hashes.length;
            if (images > 6) return 0;
            if (!row.pending) hasSavedImage = true;
        }
        for (const call of row.toolCalls ?? []) {
            const kind = mediaKindForTool(call.name);
            if (kind === 'video') return 0;
            if (kind !== 'image') continue;
            if (++images > 6) return 0;
            if (call.status === 'complete') hasSavedImage = true;
        }
    }
    return hasSavedImage ? rows.length : 0;
});

// Media prefetch looks farther ahead than the mounted row buffer.
const mediaPrefetch = createMessageMediaPrefetchController({ concurrency: 4 });

function onPrefetchRange(range: Or3ScrollPrefetchRange) {
    if (!viewActive.value) return;
    mediaPrefetch.updateRange(allMessages.value, range);
    void warmImageSizes(allMessages.value, range);
    if (paneRebinding.value) return;
    markdownPrefetchRange = range;
    scheduleMarkdownPrefetch();
}

watch(
    () => props.threadId,
    () => mediaPrefetch.reset()
);

onBeforeUnmount(() => mediaPrefetch.dispose());

// Scroll handling centralized in VirtualMessageList
// Ref is now the VirtualMessageList component instance, not a raw element
type ScrollViewState = {
    version: 1;
    contentKey?: string | number;
    mode: 'bottom' | 'anchor';
    anchors?: Array<{
        key: string | number;
        withinItem: number;
        index: number;
    }>;
    scrollTop: number;
};

type ScrollApi = {
    scrollToBottom?: (opts?: { smooth?: boolean }) => void;
    scrollToItemKey?: (key: string, opts?: { align?: 'start' | 'center' | 'end'; smooth?: boolean }) => void;
    captureScrollState?: () => ScrollViewState;
    restoreScrollState?: (state?: ScrollViewState) => Promise<void>;
    refreshMeasurements?: () => void;
};
const scroller = ref<ScrollApi | null>(null);
type MessageScrollTarget = { threadId: string; messageId: string; generation: number };
const compactionNavigation = shallowRef<MessageScrollTarget & { origin: string | undefined; tabId: string | undefined }>();
function onViewRelatedThread(message: UiChatMessage, target: { threadId: string; originThreadId: string; anchorMessageId: string; generation: number }) {
    if (currentThreadId.value !== target.originThreadId || props.threadId !== target.originThreadId
        || getWorkspaceGeneration() !== target.generation
        || message.id !== target.anchorMessageId && !message.toolResultMessageIds?.includes(target.anchorMessageId)
        || !allMessages.value.some((row) => row.id === message.id)) return;
    emit('view-related-thread', target);
}
function onViewCompactionSource(message: UiChatMessage, target: { threadId: string; messageId: string; originThreadId: string; scrollMessageId?: string }) {
    const data = message.compaction;
    if (currentThreadId.value !== target.originThreadId || props.threadId !== target.originThreadId) return;
    if (!data || !allMessages.value.some((row) => row.id === message.id)) return;
    const allowed = data.source_thread_id === target.threadId && data.anchor_message_id === target.messageId
        || data.landmarks.some((landmark) => landmark.thread_id === target.threadId && landmark.message_id === target.messageId);
    if (!allowed) return;
    emit('view-compaction-source', { ...target, generation: getWorkspaceGeneration() });
}
// PageShell calls the destination pane after its normal resource activation.
// The source identity remains in the event; this command uses the visible row.
function scrollToMessage(target: MessageScrollTarget) {
    if (!viewActive.value || getWorkspaceGeneration() !== target.generation || props.threadId !== target.threadId) return;
    compactionNavigation.value = { ...target, origin: currentThreadId.value, tabId: props.tabId };
}
watch([currentThreadId, allMessages, loading, compactionNavigation, scroller, viewActive,
    () => props.threadId, () => props.tabId, delegatedWorkspaceGeneration], async () => {
    const target = compactionNavigation.value;
    if (!target) return;
    const ownsView = () => viewActive.value && getWorkspaceGeneration() === target.generation
        && props.threadId === target.threadId && props.tabId === target.tabId;
    if (!ownsView() || currentThreadId.value !== target.threadId && currentThreadId.value !== target.origin) {
        compactionNavigation.value = undefined;
        return;
    }
    const rows = allMessages.value;
    if (!scroller.value || loading.value || currentThreadId.value !== target.threadId || !rows.some((row) => row.id === target.messageId)) return;
    await nextTick();
    const viewport = scroller.value;
    if (!viewport || compactionNavigation.value !== target || !ownsView() || currentThreadId.value !== target.threadId
        || loading.value || allMessages.value !== rows) return;
    // A newly opened list may still be estimating heights for its mounted
    // rows. Measure before the jump and let it supersede any saved scroll.
    cancelScrollRestore();
    viewport.refreshMeasurements?.();
    historyNavigation.value = true;
    viewport.scrollToItemKey?.(target.messageId, { align: 'center', smooth: false });
    compactionNavigation.value = undefined;
});

// Track editing state across child messages for scroll suppression (Task 5.2.2)
const editingIds = ref<Set<string>>(new Set());
const anyEditing = computed(() => editingIds.value.size > 0);
function onBeginEdit(id: string) {
    if (!id) return;
    if (!editingIds.value.has(id)) {
        editingIds.value = new Set(editingIds.value).add(id);
    }
}
function onEndEdit(id: string) {
    if (!id) return;
    if (editingIds.value.has(id)) {
        const next = new Set(editingIds.value);
        next.delete(id);
        editingIds.value = next;
    }
}
// Scroll state from VirtualMessageList (Task 5.1.2)
const atBottom = ref(true);
// Initial row measurement and anchoring can emit scroll events. Offer the
// shortcut once the reader navigates the list or returns to a saved position.
const historyNavigation = ref(false);
const distanceFromBottom = ref(0);
const isScrollable = ref(false);
const hasScrolledPastTop = ref(false);
let lastScrollTop = 0;
let lastScrollActivityAt = 0;
const iconScrollToBottom = useIcon('chat.scrollToBottom');

const scrollToBottomOverrides = useThemeOverrides({
    component: 'button',
    context: 'chat',
    identifier: 'chat.scroll-to-bottom',
    isNuxtUI: true,
});

const scrollToBottomButtonProps = computed(() => ({
    icon: iconScrollToBottom.value || 'heroicons:arrow-down-20-solid',
    size: 'sm' as const,
    color: 'primary' as const,
    variant: 'solid' as const,
    ui: { base: 'rounded-[var(--app-radius-pill,9999px)]' },
    class: 'shadow-lg',
    ...scrollToBottomOverrides.value,
}));

const scrollToBottomVisible = computed(() =>
    historyNavigation.value && !atBottom.value && isScrollable.value &&
    // Traversing the trailing padding still leaves the latest message visible.
    distanceFromBottom.value > bottomPad.value - effectiveInputHeight.value
);
const scrollToBottomOpacity = computed(() => {
    // DOM height can grow before the virtualizer's measurement catches up.
    // Its bottom state remains authoritative while following that growth.
    if (atBottom.value) return 0;
    return Math.min(1, Math.max(0, distanceFromBottom.value) / 150);
});

function scrollToBottom() {
    scroller.value?.scrollToBottom?.({ smooth: disclosureMotionDuration() > 0 });
}

function onScroll(payload: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    isAtBottom: boolean;
}) {
    // Once the cached view's DOM is detached the scroller reports zeros;
    // keep the last real position for reactivation.
    if (!viewActive.value || !(scroller.value as { $el?: HTMLElement } | null)?.$el?.isConnected) return;
    lastScrollActivityAt = Date.now();
    lastScrollTop = payload.scrollTop;
    hasScrolledPastTop.value = payload.scrollTop > 0 && payload.scrollHeight > payload.clientHeight;
    atBottom.value = payload.isAtBottom;
    const nextDistance = payload.scrollHeight - payload.scrollTop - payload.clientHeight;
    if (atBottom.value || distanceFromBottom.value <= 200 || nextDistance <= 200) {
        distanceFromBottom.value = nextDistance;
    }
    isScrollable.value = payload.scrollHeight > payload.clientHeight;
}

function captureViewState() {
    const scrollState = scroller.value?.captureScrollState?.();
    return {
        scroll: {
            version: 1 as const,
            contentKey:
                scrollState?.contentKey !== undefined
                    ? String(scrollState.contentKey)
                    : props.tabId ?? props.threadId,
            mode:
                scrollState?.mode ??
                (atBottom.value ? ('bottom' as const) : ('anchor' as const)),
            anchors: scrollState?.anchors?.map((anchor) => ({
                key: String(anchor.key),
                withinItem: anchor.withinItem,
                fallbackIndex: anchor.index,
            })),
            scrollTop: scrollState?.scrollTop ?? lastScrollTop,
        } satisfies WorkspaceTabScrollState,
    };
}

async function restoreViewState(saved?: ReturnType<typeof captureViewState>) {
    // A cached view that is putting back its exact pixel position wins over
    // the tab's anchor memento, which cannot re-anchor reattached rows.
    if (!saved?.scroll || keptViewRestored) return;
    const revision = scrollRestoreRevision;
    await nextTick();
    if (revision !== scrollRestoreRevision || keptViewRestored || themeEmptyAppearance.value || activeWorkspaceHome.value) return;
    if (!scroller.value) {
        await new Promise<void>((resolve) => {
            const stop = watch(scroller, (mountedScroller) => {
                if (mountedScroller) finish();
            }, { flush: 'post' });
            function finish() {
                stop();
                pendingScrollRestores.delete(finish);
                resolve();
            }
            pendingScrollRestores.add(finish);
        });
    }
    if (revision !== scrollRestoreRevision || keptViewRestored) return;
    if (saved.scroll.mode === 'bottom') {
        scroller.value?.scrollToBottom?.({ smooth: false });
        return;
    }
    historyNavigation.value = true;
    // As on reactivation: hide the list until the anchor is back in place, so
    // an uncached tab never paints at the bottom first and then jumps.
    const restoringScroller = scroller.value;
    const root = (restoringScroller as { $el?: HTMLElement } | null)?.$el;
    let reveal: (() => void) | undefined;
    if (root && !revealRestoringScroll.value) {
        const previousVisibility = root.style.visibility;
        reveal = () => { root.style.visibility = previousVisibility; };
        revealRestoringScroll.value = reveal;
        root.style.visibility = 'hidden';
    }
    try {
        if (restoringScroller?.restoreScrollState) {
            await restoringScroller.restoreScrollState({
                version: 1,
                contentKey: saved.scroll.contentKey,
                mode: saved.scroll.mode,
                anchors: saved.scroll.anchors?.map((anchor) => ({
                    key: anchor.key,
                    withinItem: anchor.withinItem,
                    index: anchor.fallbackIndex,
                })),
                scrollTop: saved.scroll.scrollTop,
            });
            return;
        }
        // Compatibility fallback for a host that still provides an older scroll API.
        if (root) root.scrollTop = Math.max(0, saved.scroll.scrollTop);
    } finally {
        // A newer restore or navigation already revealed it (cancelScrollRestore).
        if (reveal && revealRestoringScroll.value === reveal) {
            reveal();
            revealRestoringScroll.value = undefined;
        }
    }
}

// (8.4) Auto-scroll already consolidated; tail growth handled via version watcher
// Chat send abstraction (Req 3.5)
const toast = useToast();

function collectRecentHashes(limit = getMaxMessageFileHashes()): string[] {
    const msgs = chat.value?.messages?.value || [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (let i = msgs.length - 1; i >= 0 && out.length < limit; i--) {
        const m = msgs[i];
        if (!m || !Array.isArray(m.file_hashes)) continue;
        for (const h of m.file_hashes) {
            if (!h || seen.has(h)) continue;
            seen.add(h);
            out.push(h);
            if (out.length >= limit) break;
        }
    }
    return out;
}

function waitForDurableSendAcceptance(
    activeChat: ChatInstance,
    terminal: Promise<SendResult>
): Promise<SendResult> {
    const stateRef = activeChat.requestState;
    if (!isRef(stateRef)) return terminal;

    const initial = stateRef.value as ChatRequestState;
    if (initial.status === 'idle' || initial.status === 'terminal') {
        return terminal;
    }
    const requestId = initial.requestId;

    return new Promise<SendResult>((resolve, reject) => {
        let settled = false;
        let stopWatcher: (() => void) | null = null;
        const finish = (result: SendResult) => {
            if (settled) return;
            settled = true;
            stopWatcher?.();
            resolve(result);
        };
        const inspect = (state: ChatRequestState) => {
            if (state.status === 'idle' || state.requestId !== requestId) return;
            // Saving the outgoing turn accepts the draft; provider latency or a
            // later refusal must not keep that same message in the composer.
            // Retry on the saved turn owns its recovery.
            if (state.status === 'persisted' || state.status === 'streaming') {
                finish({
                    status: 'accepted',
                    requestId,
                    userMessageId: state.userMessageId,
                    ...(state.status === 'streaming'
                        ? { assistantMessageId: state.assistantMessageId }
                        : {}),
                });
            }
            // Finalization publishes an intermediate terminal projection.
            // The send promise owns the final reason and any lossy preview.
        };

        stopWatcher = watch(stateRef, inspect, { immediate: true });
        if (settled) stopWatcher();
        void terminal.then(finish, (error) => {
            if (settled) return;
            settled = true;
            stopWatcher?.();
            reject(error);
        });
    });
}

const cardComposer = ref<{ captureDraft?: () => void; getSendOptions?: () => {
    model: string;
    modelVariant: import('~~/shared/openrouter/model-variants').OpenRouterModelVariant;
    thinking: boolean;
    reasoningEffort: string | null;
} }>();
const cardBridge = createToolCardChatBridge({
    threadId: computed(() => historyLoading.value ? props.threadId || null : currentThreadId.value || null),
    busy,
    async send(text, origin) {
        const activeChat = chat.value;
        if (!activeChat)
            return pluginError('unsupported', 'Chat is unavailable');
        const result = activeChat.send({
            content: text,
            model: model.value,
            ...cardComposer.value?.getSendOptions?.(),
            cardOrigin: origin,
            files: [],
            file_hashes: [],
        });
        try {
            const accepted = await waitForDurableSendAcceptance(
                activeChat,
                result
            );
            if ((accepted.status === 'accepted' || accepted.status === 'complete') && accepted.userMessageId)
                return pluginOk(undefined);
            return pluginError('conflict', 'Message was not accepted', {
                retryable: true,
            });
        } catch {
            return pluginError('internal', 'Message could not be saved');
        }
    },
});
provideToolCardChatBridge(cardBridge);
provideChatPreviews(cardBridge.threadId);
provide(mediaPaneKey, () => viewActive.value && props.paneId
    ? { paneId: props.paneId, tabId: props.tabId } : null);
provideToolCardFrameBudget();
const flushCardState = () => {
    void cardBridge.flush();
};
onMounted(() => window.addEventListener('pagehide', flushCardState));
onBeforeUnmount(() => {
    window.removeEventListener('pagehide', flushCardState);
    flushCardState();
});

const tabSendTokens = new Map<string, object>();

function onSend(payload: ChatInputSendPayload) {
    if (busy.value) return;
    model.value = appendModelVariant(stripLegacyThinkingSuffix(payload.model || model.value), payload.modelVariant ?? 'off');
    const attachments = payload.attachments ?? payload.images ?? [];
    const readyImages = attachments.filter(img => img?.status === 'ready');

    if (
        !guardPendingAttachmentSend(attachments, toast, {
            description: 'Please wait for attachments to finish.',
            duration: 2400,
        })
    ) {
        return;
    }
    const carryHashes = readyImages.length === 0 ? collectRecentHashes() : [];
    const files = readyImages
        .map((img) => {
            const url = img.hash || img.url;
            if (!url) return null;
            return {
                type: img.file?.type || img.mime || 'image/png',
                url,
                ...(img.hash ? { name: img.name } : {}),
            };
        })
        .filter(file => file !== null);
    const file_hashes = readyImages
        .map((img) => img.hash)
        .filter((h): h is string => typeof h === 'string');
    const context_hashes = carryHashes.filter(
        (h): h is string => typeof h === 'string'
    );
    const extraTextParts =
        payload.largeTexts
            ?.map(t => t.text)
            .filter(Boolean) ?? [];

    // Send message via useChat composable
    const activeChat = chat.value;
    if (!activeChat) return;
    const originTabId = props.tabId;
    const originThreadId = activeChat.threadId.value;
    const originWorkspace = delegatedWorkspaceGeneration.value;
    const originRebind = paneRebindRevision;
    const sendToken = {};
    const ownsView = () => props.tabId === originTabId && delegatedWorkspaceGeneration.value === originWorkspace &&
        paneRebindRevision === originRebind && (!originThreadId || originThreadId === activeChat.threadId.value);
    const ownsSendMotion = () => viewActive.value && ownsView();
    if (originTabId) tabSendTokens.set(originTabId, sendToken);
    if (!originThreadId) newThreadOriginTabId = originTabId;
    const messageId = payload.inspectLossyRequest ? undefined : newId();
    if (messageId) {
        primeSentAttachmentThumbnails(readyImages);
        submission.value = {
            token: sendToken,
            message: ensureUiMessage({
                id: messageId,
                role: 'user',
                content: [payload.text, ...extraTextParts].filter(text => text.trim()).join('\n\n'),
                data: { attachments: files },
                file_hashes,
                pending: true,
            }),
            attachmentNames: readyImages.map(image => image.name || 'Attachment'),
            ownsView,
            finished: false,
        };
        // Set the virtualizer back to following the bottom once, after the
        // submitted row enters its DOM. Subsequent scrolling is user-owned.
        void nextTick(() => {
            if (ownsSendMotion() && submission.value?.token === sendToken) {
                scroller.value?.scrollToBottom?.({ smooth: false });
            }
        });
    }
    const request = {
        [COMPOSER_MESSAGE_ID]: messageId,
        editorDoc: payload.editorDoc,
        content: payload.text,
        model: payload.model || model.value,
        files,
        file_hashes,
        extraTextParts,
        modelVariant: payload.modelVariant ?? 'off',
        thinking: !!payload.thinkingEnabled,
        reasoningEffort: payload.reasoningEffort ?? null,
        context_hashes,
        inspectLossyRequest: payload.inspectLossyRequest,
        lossyConfirmation: payload.lossyConfirmation,
    };
    const result = activeChat.send(request);
    const acceptance = waitForDurableSendAcceptance(activeChat, result);
    payload.registerResult(result, acceptance);
    void acceptance.then((accepted) => {
        if (!ownsSendMotion() || (accepted.status !== 'accepted' && accepted.status !== 'complete')) return;
        const id = accepted.assistantMessageId;
        if (!id) return;
        const row = allMessages.value.find(message => message.id === id);
        animateMessages([row ? messageKey(row) : id]);
    }, () => {
        // The send result and composer own error handling.
    });
    const finishTabSend = (outcome?: SendResult) => {
        const sent = submission.value;
        if (sent?.token === sendToken) {
            const rendererLoad = messageRendererLoad.value;
            if (outcome && hasDurableSendAcceptance(outcome) && rendererLoad && !readyMessageRenderer.value) {
                submission.value = { ...sent, finished: true };
                void rendererLoad.then(() => {
                    if (submission.value?.token === sendToken) submission.value = undefined;
                });
            } else submission.value = undefined;
        }
        if (!activeChat.threadId.value && ownsView()) newThreadOriginTabId = undefined;
        if (!originTabId || tabSendTokens.get(originTabId) !== sendToken) return;
        tabSendTokens.delete(originTabId);
        if (props.tabId !== originTabId) emit('tab-status', 'idle', originTabId);
    };
    void result
        .then((outcome) => {
            finishTabSend(outcome);
            // Ensure layout is stable after sending (input shrink + new message)
            if (ownsSendMotion()) void nextTick(() => scroller.value?.refreshMeasurements?.());
        }, () => finishTabSend());
}

async function refreshAnswerHistory(activeChat: ChatInstance, threadId: string, ownsView: () => boolean) {
    const { ensureThreadHistoryLoaded } = await import('~/utils/chat/history');
    const history = ref<ChatMessageType[]>([]);
    if (await ensureThreadHistoryLoaded(ref(threadId), ref<string | null>(null), history)
        && ownsView() && !activeChat.loading.value) {
        activeChat.flushTailAssistant?.();
        activeChat.replaceCanonicalHistory?.(history.value);
    }
}

function onConnectorReadRecovered(threadId: string) {
    const activeChat = chat.value;
    const rebind = paneRebindRevision;
    return refreshAnswerHistory(activeChat, threadId, () =>
        paneRebindRevision === rebind && activeChat.threadId.value === threadId);
}

async function onSelectAnswerVersion(currentId: string, targetId: string) {
    const activeChat = chat.value;
    const threadId = activeChat.threadId.value;
    if (!threadId) return;
    const finish = begin('revision');
    if (!finish) return;
    const rebind = paneRebindRevision;
    try {
        const scope = captureWorkspaceOperation({
            threadId, workspaceId: getActiveWorkspaceId() ?? 'local',
            messageId: currentId, callId: 'answer-version', requestId: 'answer-version',
            subject: null, abortSignal: new AbortController().signal,
        });
        const { selectAnswerVersion } = await import('~/db/answer-revisions');
        const changed = await selectAnswerVersion(scope, threadId, currentId, targetId);
        await refreshAnswerHistory(activeChat, threadId, () =>
            paneRebindRevision === rebind && activeChat.threadId.value === threadId
            && getDb() === scope.db && getWorkspaceGeneration() === scope.generation);
        if (!changed) toast.add({ title: 'Answer version changed', color: 'warning' });
    } catch (error) {
        toast.add({ title: 'Answer version unavailable', description: presentError(error).message, color: 'warning' });
    } finally {
        finish();
        nextTick(() => scroller.value?.refreshMeasurements?.());
    }
}

async function onRetry(messageId: string) {
    const activeChat = chat.value;
    const finish = begin('retry');
    if (!finish) return;
    const threadId = activeChat.threadId.value;
    const rebind = paneRebindRevision;
    const database = getDb();
    const generation = getWorkspaceGeneration();
    const isCurrent = () => paneRebindRevision === rebind && activeChat.threadId.value === threadId
        && getDb() === database && getWorkspaceGeneration() === generation;
    try {
        const selectedModel = model.value;
        const options = currentReasoning();
        // A retry is appended after the remaining conversation. Move the
        // viewport there immediately instead of leaving it at the old turn.
        await nextTick();
        if (!isCurrent()) return;
        scroller.value?.scrollToBottom?.({ smooth: false });
        const result = await activeChat.retryMessage(messageId, selectedModel, options);
        if (threadId && result && result.status !== 'detached' && hasDurableSendAcceptance(result)) {
            await refreshAnswerHistory(activeChat, threadId, isCurrent);
        }
        if (!isCurrent()) return;
        if (!result || result.status === 'rejected' || result.status === 'failed' && result.reason === 'unavailable') {
            toast.add({
                title: 'Retry did not start',
                description: result && 'error' in result && result.error || 'Your conversation is unchanged. Please try again.',
                color: 'warning',
                duration: 3500,
            });
        }
    } catch (error) {
        if (!isCurrent()) return;
        toast.add({
            title: 'Retry failed',
            description: presentError(error, { fallbackMessage: 'Please try again.' }).message,
            color: 'error',
            duration: 3500,
        });
    } finally {
        finish();
        await nextTick();
        scroller.value?.refreshMeasurements?.();
    }
}

function currentReasoning() {
    const options = cardComposer.value?.getSendOptions?.();
    return options && { thinking: options.thinking, reasoningEffort: options.reasoningEffort };
}

async function onContinue(messageId: string) {
    const finish = begin('continue');
    if (!finish) {
        toast.add({ title: 'Wait for the current chat action to finish.', color: 'warning' });
        return;
    }
    const rebind = paneRebindRevision;
    try {
        const result = await chat.value.continueMessage?.(messageId, model.value, currentReasoning());
        if (rebind === paneRebindRevision && (!result || result.status === 'failed' || result.status === 'rejected'))
            toast.add({ title: 'Could not continue this reply', color: 'warning' });
    } catch (error) {
        if (rebind === paneRebindRevision)
            toast.add({ title: 'Continue failed', description: presentError(error).message, color: 'error' });
    } finally {
        finish();
        nextTick(() => scroller.value?.refreshMeasurements?.());
    }
}

function onBranch(newThreadId: string, source?: { originThreadId: string; anchorMessageId: string; generation: number }) {
    if (!newThreadId) return;
    const originThreadId = source?.originThreadId ?? currentThreadId.value;
    const generation = source?.generation ?? getWorkspaceGeneration();
    if (!originThreadId || originThreadId !== currentThreadId.value || generation !== getWorkspaceGeneration()) return;
    emit('view-related-thread', { threadId: newThreadId, originThreadId, anchorMessageId: source?.anchorMessageId ?? '', generation });
}

function onEdited(payload: { id: string; content: string }) {
    if (!chat.value) return;
    const applied =
        typeof chat.value.applyLocalEdit === 'function'
            ? chat.value.applyLocalEdit(payload.id, payload.content)
            : false;
    if (applied) nextTick(() => scroller.value?.refreshMeasurements?.());
}

function onPendingPromptSelected(promptId: string | null) {
    if (pendingPromptId.value === promptId) return;
    pendingPromptId.value = promptId;
    // Store tab-level until thread creation. Legacy panes use the pane ID.
    if (promptOwnerId.value) {
        setPanePendingPrompt(promptOwnerId.value, promptId);
    }
    // Update in place — never call useChat() outside setup (inject warning).
    chat.value?.setPendingPrompt?.(promptId);
}

watch(panePendingPrompt, (promptId) => {
    onPendingPromptSelected(promptId ?? null);
});

function onStopStream() {
    try {
        // A foreground chat stream owns the composer stop control even when an
        // older workflow is still running in this thread.
        if (typeof window !== 'undefined' && !loading.value) {
            const workflowMessage = [...messages.value]
                .reverse()
                .find((message) => {
                    if (!message.id) return false;
                    const executionState = workflowStates.get(message.id)
                        ?.executionState;
                    return executionState === 'running';
                });
            if (workflowMessage?.id) {
                window.dispatchEvent(
                    new CustomEvent('workflow:stop', {
                        detail: { messageId: workflowMessage.id },
                    })
                );
                return;
            }
        }
    } catch (e) {
        if (import.meta.dev) {
            console.warn('[ChatContainer] workflow stop dispatch failed', e);
        }
    }
    try {
        visibleChat.value?.abort?.();
    } catch (e) {
        if (import.meta.dev) {
            console.warn('[ChatContainer] abort failed', e);
        }
    }
}

// Theme overrides
const containerProps = useThemeOverrides({
    component: 'div',
    context: 'chat',
    identifier: 'chat.container',
    isNuxtUI: false,
});


const inputWrapperProps = useThemeOverrides({
    component: 'div',
    context: 'chat',
    identifier: 'chat.input-wrapper',
    isNuxtUI: false,
});

const innerInputContainerProps = useThemeOverrides({
    component: 'div',
    context: 'chat',
    identifier: 'chat.inner-input-container',
    isNuxtUI: false,
});

const hooks = useHooks();
const cleanupWorkflowHook = hooks.on(
    'workflow.execution:action:state_update',
    (payload: { messageId: string; state: unknown }) => {
        if (!isUiWorkflowState(payload.state)) return;
        const activeIds = new Set(
            messages.value
                .map((m) => m.id)
                .filter((id): id is string => typeof id === 'string' && id.length > 0)
        );
        if (!activeIds.has(payload.messageId)) return;
        // Only set if not already the same reference (avoid unnecessary reactivity triggers)
        const existing = workflowStates.get(payload.messageId);
        const incomingVersion = payload.state.version ?? 0;
        const existingVersion = existing?.version ?? -1;
        if (existing !== payload.state && incomingVersion >= existingVersion) {
            workflowStates.set(payload.messageId, payload.state);
        }
        // If same reference, Vue reactivity will pick up internal state changes via version
    }
);

onBeforeUnmount(() => {
    cleanupWorkflowHook();
    try {
        chat.value?.dispose?.();
    } catch {}
});

const emptyActionHost = useEmptyChatActionHost();
const { signInRequired: emptySignInRequired, promptSignIn: promptEmptySignIn } = useSignInGate();
const emptyTheme = useNuxtApp().$theme;
const messageRenderer = computed(() =>
    emptyTheme.activeComponents.value['chat-message'] ?? CORE_APP_COMPONENT_DEFAULTS['chat-message']
);
const customChatInput = computed(() => {
    const input = emptyTheme.activeComponents.value['chat-input'];
    return input !== CORE_APP_COMPONENT_DEFAULTS['chat-input'] ? input : null;
});
const composerShell = computed(() => getComposerShell(emptyTheme.activeTheme.value));
const composerBindings = computed(() => ({
    historyLoading: historyLoading.value,
    loading: inputLoading.value || compaction.active.value,
    streaming: streamingActive.value,
    threadId: currentThreadId.value,
    paneId: props.paneId,
    tabId: props.tabId,
    contextRevision: allMessages.value,
    compactThread,
    compactionBlockedReason: threadCompactionBlockedReason.value,
    compactionState: compaction.state.value,
    onCancelCompaction: () => compaction.cancel(),
    onConnectorReadRecovered,
    onSend,
    onModelChange,
    onStopStream,
    onPendingPromptSelected,
    onResize: onInputResize,
}));
let markdownPrefetchRange: Or3ScrollPrefetchRange | undefined;
let markdownPrefetchRunning = false;
let cancelScheduledMarkdownPrefetch: (() => void) | undefined;
let markdownPrefetchGeneration = 0;
let prefetchMarkdown: typeof import('./ChatMessage.vue')['prefetchChatMessageMarkdown'] | undefined;
const prefetchedMarkdown = new Set<UiChatMessage>();
const MAX_MARKDOWN_PREFETCH_LENGTH = 20_000;
const MARKDOWN_PREFETCH_ROWS = 24;
const MARKDOWN_PREFETCH_SCROLL_COOLDOWN = 400;
const MARKDOWN_PREFETCH_RETRY_DELAY = 150;
let dialogDelay = MARKDOWN_PREFETCH_RETRY_DELAY;

function canPrefetchMarkdown() {
    return !import.meta.server && viewActive.value && !paneRebinding.value &&
        !streamingActive.value && !loading.value &&
        messageRenderer.value === CORE_APP_COMPONENT_DEFAULTS['chat-message'];
}

function markdownPrefetchDelay() {
    const cooldown = MARKDOWN_PREFETCH_SCROLL_COOLDOWN - (Date.now() - lastScrollActivityAt);
    if (cooldown > 0) return cooldown;
    if (document.querySelector('[role="dialog"]')) {
        const delay = dialogDelay;
        dialogDelay = Math.min(dialogDelay * 2, 3000);
        return delay;
    }
    dialogDelay = MARKDOWN_PREFETCH_RETRY_DELAY;
    return 0;
}

function scheduleMarkdownPrefetch() {
    if (cancelScheduledMarkdownPrefetch || markdownPrefetchRunning || !canPrefetchMarkdown() || !allMessages.value.length) return;
    const generation = markdownPrefetchGeneration;
    const delay = markdownPrefetchDelay();
    if (delay) {
        const timer = setTimeout(() => {
            cancelScheduledMarkdownPrefetch = undefined;
            scheduleMarkdownPrefetch();
        }, delay);
        cancelScheduledMarkdownPrefetch = () => clearTimeout(timer);
        return;
    }

    const run = async (deadline?: IdleDeadline) => {
        if (generation !== markdownPrefetchGeneration) return;
        cancelScheduledMarkdownPrefetch = undefined;
        if (!canPrefetchMarkdown()) return;
        if (markdownPrefetchDelay()) {
            scheduleMarkdownPrefetch();
            return;
        }

        const range = atBottom.value ? undefined : markdownPrefetchRange;
        const messages = allMessages.value;
        const end = Math.min(range?.endIndex ?? messages.length - 1, messages.length - 1);
        const start = Math.min(range?.startIndex ?? 0, end);
        // History opens at the bottom. Once the virtualizer reports a range,
        // warm the area around its center (or the newest rows at the bottom).
        const center = end === messages.length - 1 ? end : Math.floor((start + end) / 2);
        const windowStart = Math.max(start, Math.min(center - MARKDOWN_PREFETCH_ROWS / 2, end + 1 - MARKDOWN_PREFETCH_ROWS));
        const rows = messages.slice(windowStart, Math.min(end + 1, windowStart + MARKDOWN_PREFETCH_ROWS));

        // Keep only the current neighborhood so a return visit can warm rows
        // whose completed Markdown has since been evicted.
        for (const row of prefetchedMarkdown) {
            if (!rows.includes(row)) prefetchedMarkdown.delete(row);
        }
        const [candidate] = rows.map((row, index) => ({ row, distance: Math.abs(windowStart + index - center) }))
            .filter(({ row }) => row.role === 'assistant' && !row.pending && !row.isWorkflow &&
                row.text && row.text.length <= MAX_MARKDOWN_PREFETCH_LENGTH && !prefetchedMarkdown.has(row))
            .sort((a, b) => a.distance - b.distance);
        if (!candidate) return;
        if (deadline && !deadline.didTimeout && deadline.timeRemaining() <= 8) {
            scheduleMarkdownPrefetch();
            return;
        }

        markdownPrefetchRunning = true;
        try {
            if (prefetchMarkdown) {
                const theme = emptyTheme.current.value.startsWith('dark') ? 'github-dark' : 'github-light';
                prefetchedMarkdown.add(candidate.row);
                try {
                    await prefetchMarkdown(candidate.row, theme);
                } catch {
                    // Markdown and syntax highlighting still load when the row mounts.
                }
            } else {
                // Start the first message in a fresh idle callback after the import settles.
                prefetchMarkdown = (await import('./ChatMessage.vue')).prefetchChatMessageMarkdown;
            }
        } catch {
            // The renderer handles its own loading errors. Avoid repeated import retries.
            return;
        } finally {
            if (generation === markdownPrefetchGeneration) markdownPrefetchRunning = false;
        }
        if (generation === markdownPrefetchGeneration) scheduleMarkdownPrefetch();
    };
    if (typeof window.requestIdleCallback === 'function') {
        const idle = window.requestIdleCallback(run, { timeout: 1200 });
        cancelScheduledMarkdownPrefetch = () => window.cancelIdleCallback(idle);
    } else {
        const timer = setTimeout(run, MARKDOWN_PREFETCH_RETRY_DELAY);
        cancelScheduledMarkdownPrefetch = () => clearTimeout(timer);
    }
}

function resetMarkdownPrefetch() {
    markdownPrefetchGeneration++;
    prefetchedMarkdown.clear();
    cancelScheduledMarkdownPrefetch?.();
    cancelScheduledMarkdownPrefetch = undefined;
    markdownPrefetchRunning = false;
}
watch(scrollContentKey, () => {
    markdownPrefetchRange = undefined;
    resetMarkdownPrefetch();
}, { flush: 'sync' });
watch(viewActive, (active) => {
    if (!active) resetMarkdownPrefetch();
}, { flush: 'sync' });
watch([messageRenderer, emptyTheme.current], () => {
    resetMarkdownPrefetch();
    scheduleMarkdownPrefetch();
});
watch([allMessages, viewActive, paneRebinding, atBottom, streamingActive], scheduleMarkdownPrefetch, { immediate: true, flush: 'post' });
onBeforeUnmount(resetMarkdownPrefetch);

const readyMessageRenderer = shallowRef<Component>();
const sharedMessageTheme = useChatMessageSharedTheme();
const noActionIconClasses: ReadonlyMap<string, string> = new Map();
const actionIconClasses = computed(() => readyMessageRenderer.value === CORE_APP_COMPONENT_DEFAULTS['chat-message'] && allMessages.value.length
    ? sharedMessageTheme.actionIconClasses.value
    : noActionIconClasses);
provide(chatMessageViewKey, { actionIconClasses, toast });
function prewarmComposer() {
    chat.value.prewarmSendPipeline?.();
    if (!readyMessageRenderer.value && !messageRendererLoad.value)
        void loadAsyncComponent(messageRenderer.value).catch(() => {});
}
const messageRendererLoad = shallowRef<Promise<void> | null>(null);
if (!import.meta.server) {
    watch(
        [messageRenderer, () => Boolean(props.threadId || currentThreadId.value || allMessages.value.length)],
        ([renderer, needsRenderer], _, onCleanup) => {
            const asyncRenderer = renderer as Component & { __asyncLoader?: unknown; __asyncResolved?: Component };
            if (!asyncRenderer.__asyncLoader || asyncRenderer.__asyncResolved) {
                readyMessageRenderer.value = renderer;
                messageRendererLoad.value = null;
                return;
            }
            if (!needsRenderer) {
                readyMessageRenderer.value = undefined;
                messageRendererLoad.value = null;
                return;
            }

            // Hold the skeleton on first mount and keep existing rows during a theme switch.
            let current = true;
            onCleanup(() => { current = false; });
            const finish = () => {
                if (!current) return;
                readyMessageRenderer.value = renderer;
                messageRendererLoad.value = null;
            };
            // Let Vue handle rendering errors if a preload fails.
            messageRendererLoad.value = loadAsyncComponent(renderer).then(finish, finish);
        },
        { immediate: true }
    );
}
// The server cannot read a localStorage color preference. Hydrate text with
// its emitted mode; paired public artwork follows the pre-paint CSS mode.
const mounted = ref(false);
const emptyInitialMode = useState('chat-empty-initial-mode', () => emptyTheme.current.value);
const emptyMode = computed(() => mounted.value ? emptyTheme.current.value : emptyInitialMode.value);
onMounted(() => { mounted.value = true; });
const { appearance: emptyAppearance, mediaVariants: emptyMediaVariants, themeLayout: emptyThemeLayout } = useWorkspaceChatHomeTheme(emptyMode);
const emptyChatEligible = computed(() =>
    !props.threadId && !currentThreadId.value && !allMessages.value.length
    && !inputLoading.value && !streamingActive.value && !compaction.active.value,
);
const showMobileNavigation = computed(() =>
    mobileNav && mounted.value && isMobile.value && !workspaceHomeEditorOpen.value,
);
// Blurring the editor reveals the phone navigation bar. Let the click land
// before moving the button, including for mouse events synthesized after a tap.
function deferMobileButtonFocus(event: MouseEvent) {
    if (!showMobileNavigation.value || event.button !== 0 || !event.detail) return;
    const field = document.activeElement;
    if (!field?.matches('[contenteditable="true"], textarea, input') ||
        !(event.currentTarget instanceof HTMLElement) || !event.currentTarget.contains(field)) return;
    const button = event.target instanceof Element ? event.target.closest('button') : null;
    if (!button || button.disabled || button.closest('[data-quote-control]')) return;
    if (event.type === 'mousedown') event.preventDefault();
    else button.focus({ preventScroll: true });
}

const workspaceHomeSessionReady = computed(() => {
    void delegatedWorkspaceGeneration.value;
    const session = authSessionState.value?.session;
    return runtimeConfig.public.ssrAuthEnabled !== true
        || authSessionState.value !== null && (
            !session?.authenticated || !import.meta.client
            || session.workspace?.id === getActiveWorkspaceId()
        );
});
const workspaceHome = computed(() => workspaceHomeSessionReady.value ? authSessionState.value?.workspaceHome : undefined);
const activeWorkspaceHome = computed(() =>
    emptyChatEligible.value ? homeForPane(workspaceHome.value?.layout, viewActive.value, mounted.value && isMobile.value) : null,
);
const activeWorkspaceHomeId = computed(() => authSessionState.value?.session?.workspace?.id);
const canCustomizeWorkspaceHome = computed(() => workspaceHome.value?.canEdit === true
    || (workspaceHome.value?.readFailed === true && authSessionState.value?.session?.role === 'owner'));
// Home props can change during draft restoration and responsive startup.
// Hydrate this already-loaded component with its parent to avoid invalidating
// a queued lazy hydration before it starts.
const WorkspaceChatHomeView = WorkspaceChatHome;
const WorkspaceChatHomeEditor = defineAsyncComponent(() => import('./home/WorkspaceChatHomeEditor.vue'));
const workspaceHomeEditorOpen = ref(false);
const homePublished = ref(false);
const { start: dismissPublished } = useTimeoutFn(() => { homePublished.value = false; }, 4000, { immediate: false });
function showPublishedNotice() {
    homePublished.value = true;
    dismissPublished();
}
const themeEmptyAppearance = computed(() =>
    emptyChatEligible.value && !activeWorkspaceHome.value
        ? emptyAppearance.value : null,
);
const emptyScreen = computed(() =>
    workspaceHomeEditorOpen.value || Boolean(activeWorkspaceHome.value || themeEmptyAppearance.value));
// A first send leaves the empty state before its thread exists. Hold the last
// home (hidden) until the send settles or creates its thread, so a rejected
// send reveals that same instance instead of remounting its loading skeletons.
const sendHoldingHome = computed(() => !props.threadId && !currentThreadId.value
    && Boolean(visibleSubmission.value && !visibleSubmission.value.finished));
type ShownHome = { home: typeof activeWorkspaceHome.value; theme: typeof themeEmptyAppearance.value };
const heldHome = shallowRef<ShownHome>();
watch([emptyScreen, activeWorkspaceHome, themeEmptyAppearance, sendHoldingHome],
    ([empty, home, theme, holding]) => {
        if (empty) heldHome.value = { home, theme };
        else if (!holding) heldHome.value = undefined;
    }, { immediate: true, flush: 'sync' });
const homeHeldForSend = computed(() => !emptyScreen.value && sendHoldingHome.value
    && Boolean(heldHome.value?.home || heldHome.value?.theme));
const shownHome = computed<ShownHome>(() => emptyScreen.value
    ? { home: activeWorkspaceHome.value, theme: themeEmptyAppearance.value }
    : homeHeldForSend.value && heldHome.value ? heldHome.value : { home: null, theme: null });
const workspaceHomeWidgetEdit = shallowRef<{ blockId: string; action: 'replace' | 'remove' | 'select' }>();
const customizeButton = ref<{ $el: HTMLElement }>();
let workspaceHomeOpener: HTMLElement | null = null;
function customizeFromHome(id?: string) {
    if (!canCustomizeWorkspaceHome.value || !emptyChatEligible.value || !viewActive.value) return;
    workspaceHomeWidgetEdit.value = id ? { blockId: id, action: 'select' } : undefined;
    homePublished.value = false;
    workspaceHomeEditorOpen.value = true;
}
async function createHomeWidget(prompt: string) {
    const pane = props.paneId, tab = props.tabId, workspace = activeWorkspaceHomeId.value;
    await nextTick();
    if (pane && pane === props.paneId && tab === props.tabId && workspace === activeWorkspaceHomeId.value && viewActive.value)
        appendHomePrompt(pane, tab, prompt);
}
function openWorkspaceHomeEditor(event: MouseEvent) {
    workspaceHomeWidgetEdit.value = undefined;
    showWorkspaceHomeEditor(event);
}
function editUnavailableWorkspaceWidget(request: NonNullable<typeof workspaceHomeWidgetEdit.value>, event: MouseEvent) {
    workspaceHomeWidgetEdit.value = request;
    showWorkspaceHomeEditor(event);
}
function showWorkspaceHomeEditor(event: MouseEvent) {
    homePublished.value = false;
    workspaceHomeOpener = event.currentTarget as HTMLElement;
    workspaceHomeEditorOpen.value = true;
}
watch([activeWorkspaceHomeId, canCustomizeWorkspaceHome, viewActive, emptyChatEligible], () => {
    homePublished.value = false;
    workspaceHomeOpener = null;
    workspaceHomeEditorOpen.value = false;
    workspaceHomeWidgetEdit.value = undefined;
});
watch(workspaceHomeEditorOpen, async (open) => {
    if (open) return;
    await nextTick();
    if (workspaceHomeOpener?.isConnected) workspaceHomeOpener.focus();
    // Customize is remounted on close. Focusing the composer here opens
    // the iOS keyboard over the very layout the owner is checking.
    else if (workspaceHomeOpener && customizeButton.value) customizeButton.value.$el.focus({ preventScroll: true });
    else if (workspaceHomeOpener && props.paneId && viewActive.value) focusPaneInput(props.paneId);
    workspaceHomeOpener = null;
});
// Workspace settings asks the active empty chat to enter edit mode in place.
const workspaceHomeEditRequest = useState<{ id: number; claimed: boolean }>('workspace-home-edit-request', () => ({ id: 0, claimed: true }));
watch(() => workspaceHomeEditRequest.value.id, () => {
    const request = workspaceHomeEditRequest.value;
    if (request.claimed || !canCustomizeWorkspaceHome.value || !emptyChatEligible.value || !viewActive.value) return;
    request.claimed = true;
    workspaceHomeOpener = null;
    workspaceHomeWidgetEdit.value = undefined;
    workspaceHomeEditorOpen.value = true;
});
// Built-in themes render their start screen through the editable workspace
// home, which ships in this chunk. A theme may still replace it with its own.
const customEmptyState = computed(() => {
    const component = emptyTheme.activeComponents.value['chat-empty-state'];
    return component && component !== CORE_APP_COMPONENT_DEFAULTS['chat-empty-state'] ? component : null;
});
const emptyMediaKey = computed(() => emptyTheme.activeTheme.value + ':' + emptyMode.value);
// Snapshot the server's actions in the payload so the first client render
// matches SSR even if workspace preferences hydrate before this async component.
// In Cloud mode the server render already holds the session, so its role
// decides the creation actions without waiting for the client to mount.
const emptyInitialActions = useState<readonly EmptyChatActionId[]>(
    'chat-empty-initial-actions',
    () => [...(emptyActionHost?.available.value ?? ['start-chat'])],
);
const availableEmptyActionIds = computed<readonly EmptyChatActionId[]>(() => {
    const available = mounted.value ? emptyActionHost?.available.value : emptyInitialActions.value;
    return available?.includes('start-chat') ? available : ['start-chat', ...(available ?? [])];
});
const emptyActions = computed(() => themeEmptyAppearance.value?.actions.filter(action =>
    availableEmptyActionIds.value.includes(action.id)) ?? []);

async function onEmptyChatAction(id: EmptyChatActionId) {
    // Let the pane click/focus handler select an inactive split before dispatch.
    await nextTick();
    if (!emptyChatEligible.value || !props.paneId) return;
    if (activeWorkspaceHome.value
        ? !availableEmptyActionIds.value.includes(id)
        : !emptyActions.value.some(action => action.id === id)) return;
    if (emptySignInRequired.value || (id !== 'start-chat' && runtimeConfig.public.ssrAuthEnabled === true
        && authSessionState.value !== null && authSessionState.value.session?.authenticated !== true)) {
        promptEmptySignIn();
        return;
    }
    if (id === 'start-chat') focusPaneInput(props.paneId);
    else emptyActionHost?.request(id, { paneId: props.paneId, tabId: props.tabId });
}

// The shell caches this view while a document tab shows in its pane. Moving
// the DOM out and back resets its scroll, and the scroller cannot re-anchor
// after the move. The messages are unchanged, so restore the last pixel
// position seen by the scroll handler. A different thread is restored by its tab.
let hiddenView: { threadId?: string; tabId?: string; top: number; bottom: boolean } | null = null;
// The scroller's own event is not emitted for every scroll; read the element
// directly while it is attached, before deactivation moves it out.
let attachedScrollTop = 0;
let attachedAtBottom = true;
// Set while a reactivated view shows its own retained position, so the tab's
// anchor memento (which cannot re-anchor reattached rows) does not move it.
let keptViewRestored = false;
let retainedScroller: ScrollApi | null = null;
useEventListener(() => (scroller.value as { $el?: HTMLElement } | null)?.$el, 'scroll', (event: Event) => {
    const root = event.currentTarget as HTMLElement;
    if (!root.isConnected) return;
    lastScrollActivityAt = Date.now();
    attachedScrollTop = root.scrollTop;
    attachedAtBottom = root.scrollHeight - root.scrollTop - root.clientHeight <= 2;
}, { passive: true });
let scrollRestoreRevision = 0;
const pendingScrollRestores = new Set<() => void>();
const revealRestoringScroll = shallowRef<() => void>();
function cancelScrollRestore() {
    scrollRestoreRevision++;
    for (const finish of pendingScrollRestores) finish();
    revealRestoringScroll.value?.();
    revealRestoringScroll.value = undefined;
}
watch([() => props.threadId, () => props.tabId, scrollContentKey], () => {
    historyNavigation.value = false;
    keptViewRestored = false;
    retainedScroller = null;
    cancelScrollRestore();
}, { flush: 'sync' });
watch(viewActive, (active) => {
    if (!active) {
        cancelScrollRestore();
        retainedScroller = scroller.value;
    } else {
        // The tab pool leaves the virtualizer and its scroll position intact.
        keptViewRestored = retainedScroller !== null && retainedScroller === scroller.value;
        retainedScroller = null;
    }
}, { flush: 'sync' });
onBeforeUnmount(cancelScrollRestore);
onDeactivated(() => {
    cancelScrollRestore();
    keptViewRestored = false;
    hiddenView = { threadId: props.threadId, tabId: props.tabId, top: attachedScrollTop, bottom: attachedAtBottom };
});
onActivated(async () => {
    cancelScrollRestore();
    const revision = scrollRestoreRevision;
    const view = hiddenView;
    hiddenView = null;
    if (!view || view.threadId !== props.threadId || view.tabId !== props.tabId) return;
    keptViewRestored = true;
    historyNavigation.value = !view.bottom;
    // Hide the list until it is back in place, so the top of the thread does
    // not flash while rows re-measure (activation runs before paint).
    const root = (scroller.value as { $el?: HTMLElement } | null)?.$el;
    if (!root) return;
    const previousVisibility = root.style.visibility;
    const restoringScroller = scroller.value;
    revealRestoringScroll.value = () => { root.style.visibility = previousVisibility; };
    root.style.visibility = 'hidden';
    const isCurrent = () => revision === scrollRestoreRevision
        && props.threadId === view.threadId && props.tabId === view.tabId
        && viewActive.value && root.isConnected && scroller.value === restoringScroller;
    try {
        await nextTick();
        if (view.bottom) {
            if (isCurrent()) restoringScroller?.scrollToBottom?.({ smooth: false });
            return;
        }
        // Retry until the list is tall enough to hold the position (≤ ~0.5s).
        for (let attempt = 0; attempt < 30 && isCurrent(); attempt++) {
            root.scrollTop = view.top;
            if (Math.abs(root.scrollTop - view.top) < 2) break;
            await new Promise(resolve => setTimeout(resolve, 16));
        }
    } finally {
        if (revision === scrollRestoreRevision) cancelScrollRestore();
    }
});

// The virtualizer can mount with only the first row while it measures a new
// list. Keep the drawer covering that frame when opening at the latest turn.
const lastRowElement = shallowRef<HTMLElement | null>(null);
function setLastRowElement(element: Element | ComponentPublicInstance | null) {
    lastRowElement.value = element instanceof HTMLElement ? element : null;
}
const visibleThreadId = computed(() => {
    if (!mounted.value || !viewActive.value || paneRebinding.value || revealRestoringScroll.value) return undefined;
    const threadId = props.threadId ?? '';
    if ((currentThreadId.value ?? '') !== threadId || (!scroller.value && !themeEmptyAppearance.value && !activeWorkspaceHome.value)) return undefined;
    const lastMessage = allMessages.value.at(-1);
    if (lastMessage && !historyNavigation.value && lastRowElement.value?.dataset.msgId !== lastMessage.id) return undefined;
    return threadId;
});

defineExpose({ visibleThreadId, captureViewState, restoreViewState, scrollToMessage, compactThread,
    captureDraft: () => cardComposer.value?.captureDraft?.(),
});
</script>

<style>
/* The server cannot read the viewport. Give the empty slot and live
   navigation the same footprint at the useResponsiveState breakpoint. */
@media (width < 768px) {
    .chat-mobile-nav {
        height: 68px;
        flex-shrink: 0;
    }
    #page-container:not([data-keyboard-open]) :is(.pane-mobile-footer, .chat-input-wrapper:has(.chat-mobile-nav)) {
        padding-bottom: max(var(--mobile-nav-bottom, 28px), env(safe-area-inset-bottom, 0px)) !important;
    }
    #page-container .chat-inner-input-container:has(> .chat-mobile-nav) {
        flex-direction: column;
        padding-bottom: 0 !important;
    }
}
@media (width >= 768px) {
    .chat-mobile-nav[aria-hidden] { display: none; }
}
@media (display-mode: standalone) {
    #page-container { --mobile-nav-bottom: 34px; }
}

@media (max-width: 767px) and (prefers-reduced-motion: no-preference) {
    .chat-welcome-enter-active, .chat-welcome-leave-active {
        transition: opacity 190ms ease;
    }
    .chat-welcome-enter-from, .chat-welcome-leave-to {
        opacity: 0;
        --welcome-slide: 100%;
    }
    [data-welcome-backdrop]:not(.chat-welcome-leave-active) > .welcome-dragging {
        transition: none;
    }
}

.chat-inner-input-container:has(:is([contenteditable="true"], textarea, input):focus) > .chat-mobile-nav {
    display: none;
}

.chat-container--rebinding > :not(.chat-rebinding-status) { visibility: hidden; }
/* PageShell's pre-paint script sets this while a saved tab is about to replace
   the server-rendered blank chat, so its artwork never flashes first. */
html[data-or3-tab-restore] .chat-container--empty > * { visibility: hidden; }
.chat-rebinding-status {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: var(--md-on-surface-variant);
}
/* With a stable window the slice never moves to recycle rows. Let WebKit
   paint it with the native scroll content instead of promoting the whole thread. */
.chat-message-list.chat-stable-rows .or3-scroll-slice {
    will-change: auto;
}

/* Mask the scrolling content so the pane's image stays visible behind the composer. */
.chat-message-list {
    --or3-composer-fade: linear-gradient(to bottom,
        var(--or3-chat-top-stops, black 0px),
        black calc(100% - var(--composer-height, 0px) - 12px),
        transparent calc(100% - var(--composer-height, 0px)));
    mask-image: var(--app-chat-list-mask, none);
}
/* A soft, blurred surface ring keeps the control readable over message text,
   including translucent theme buttons. */
.chat-scroll-to-bottom-backdrop {
    padding: 4px;
    border-radius: var(--app-radius-pill, 9999px);
    background: color-mix(in srgb, var(--md-surface) 72%, transparent);
    -webkit-backdrop-filter: blur(10px);
    backdrop-filter: blur(10px);
}
@media (prefers-reduced-transparency: reduce) {
    .chat-scroll-to-bottom-backdrop {
        background: var(--md-surface);
        -webkit-backdrop-filter: none;
        backdrop-filter: none;
    }
}
.home-published {
    position: absolute;
    z-index: 41;
    inset: 10px auto auto 14px;
    max-width: min(360px, calc(100% - 158px));
    padding: 10px 14px;
    border-radius: var(--md-border-radius-large, 16px);
    background: var(--md-surface);
    color: var(--md-on-surface);
    box-shadow: var(--app-elevation-medium, 0 4px 16px #0002);
    font-size: 13px;
    pointer-events: none;
}
@container chat-pane (width < 520px) {
    .home-published { max-width: calc(100% - 90px); }
}
.workspace-chat-home-customize {
    position: absolute;
    z-index: 41;
    inset: 10px 14px auto auto;
    border-radius: 999px;
    background: color-mix(in srgb, var(--md-surface) 85%, transparent);
    backdrop-filter: blur(10px);
}
@container chat-pane (width < 520px) {
    .workspace-chat-home-customize-label { display: none; }
}
@container app-viewport (height < 140px) {
    #page-container[data-keyboard-open] .workspace-chat-home-customize {
        display: none;
    }
}
/* Host layout must load even when a theme replaces ChatEmptyState. */
.chat-container--empty .chat-empty-background {
    position: absolute;
    inset: 0;
    z-index: 0;
    pointer-events: none;
}
.chat-container--empty .chat-input-wrapper {
    position: relative;
    inset: auto;
    flex: 1;
    width: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: safe center;
    gap: 28px;
    overflow: auto;
    padding: 24px 24px max(24px, env(safe-area-inset-bottom)) !important;
    pointer-events: auto;
    contain: none !important;
}
.chat-container--empty .chat-inner-input-container {
    flex: 0 0 auto;
    width: 100%;
    padding: 0;
}
.chat-container--empty .chat-empty-state {
    flex: 0 0 auto;
}
/* A start screen taller than the pane scrolls whole; the composer stays in view. */
.chat-container--empty .chat-input-wrapper .chat-empty-state:is(.workspace-chat-home, .home-edit)[data-layout] {
    min-height: auto;
}
/* Give the home its own scrollport. The available width comes from the
   pane alone, and loading or stacking another row cannot move the composer. */
@media (width >= 768px) {
    .chat-container--empty:not(.chat-container--mobile-home) .chat-input-wrapper:has(.home-desktop-scroll) {
        overflow: hidden;
        gap: 16px;
        padding: 0 16px var(--chat-composer-bottom, 24px) !important;
    }
}
.home-desktop-scroll {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: safe center;
    flex: 1 1 0;
    min-height: 0;
    width: calc(100% + 32px);
    padding: 52px 16px 10px;
    overflow: auto;
    /* Stacking can remove overflow. Keep the measured width stable either way. */
    scrollbar-gutter: stable both-edges;
    overscroll-behavior: contain;
}
.home-desktop-scroll:has(.workspace-chat-home--widgets) {
    justify-content: flex-start;
}
.chat-container--empty .chat-inner-input-container {
    position: sticky;
    bottom: 0;
    z-index: 1;
}
.chat-container--home-editing .chat-input-wrapper > .chat-inner-input-container {
    position: relative;
}
/* The editor's toolbar and settings stay pinned to this pane while it scrolls. */
.chat-container--home-editing {
    contain: layout;
}
@container chat-pane (max-width: 440px) {
    .chat-container--empty .chat-input-wrapper {
        padding: 16px 12px !important;
        gap: 18px;
    }
}
@container chat-pane (max-height: 660px) {
    .chat-container--empty .chat-input-wrapper {
        gap: 16px;
        padding-block: 12px !important;
    }
}
@container chat-pane (max-height: 420px) {
    .chat-container--empty .chat-input-wrapper {
        gap: 10px;
        padding-block: 8px !important;
    }
}

/* The same viewport holds both the live grid and the editor. Only its
   contents scroll. Keep the compose controls and shell outside the scroller. */
/* Before hydration the inner wrapper owns scrolling. Match the phone
   scrollport from first paint, including the space for Customize. */
@media (width < 768px) {
    .home-desktop-scroll {
        justify-content: flex-start;
        padding-block: 48px 18px;
        scrollbar-gutter: auto;
    }
    .chat-container--empty .chat-input-wrapper:has(.home-desktop-scroll) {
        padding-top: 0 !important;
        gap: 0;
    }
}
.chat-container--mobile-home.chat-container--empty .chat-input-wrapper {
    overflow: hidden;
    padding-top: 0 !important;
    gap: 0;
}
.home-mobile-scroll {
    flex: 1 1 0;
    min-height: 0;
    /* Keep Safari's sideways bounce out of the canvas. The grid handles
       horizontal movement itself once a tile has been picked up. */
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: none contain;
    touch-action: pan-y pinch-zoom;
    padding-block: 48px 18px;
    /* Leave room at the sides for the grip and selected tile outline. */
    margin-inline: -12px;
    width: calc(100% + 24px);
    padding-inline: 12px;
}
.home-mobile-scroll .chat-empty-state[data-layout] {
    margin-inline: auto;
    max-width: none !important;
    min-height: auto;
    justify-content: flex-start;
}
.chat-container--mobile-home .chat-inner-input-container { position: relative; }

/* Hide only for actual composer typing. Visibility preserves grid positions,
   widget instances and scroll offset through keyboard open/close. */
.chat-container--mobile-home:not(.chat-container--home-editing):has(.chat-inner-input-container :is([contenteditable="true"], textarea, input):focus)
    :is(.home-mobile-scroll, .workspace-chat-home-customize, .home-published) {
    visibility: hidden;
    pointer-events: none;
}

/* When the keyboard leaves almost no room, keep the composer reachable. */
@container app-viewport (height < 140px) {
    #page-container[data-keyboard-open] .chat-container--empty .chat-empty-state {
        display: none !important;
    }
    #page-container[data-keyboard-open] .chat-container--empty .chat-input-wrapper {
        padding: 0 !important;
        gap: 0 !important;
    }
}

@media (max-width: 767px), (pointer: coarse) {
    /* The application frame already ends above Safari's keyboard. Collapse
       theme/home-indicator spacing to one small gap while it is visible. */
    #page-container[data-keyboard-open] .chat-input-wrapper {
        min-height: 0 !important;
        padding-bottom: 8px !important;
    }

    #page-container[data-keyboard-open] .chat-inner-input-container {
        padding-bottom: 0 !important;
    }

    #page-container[data-keyboard-open] .chat-input-wrapper .chat-input-main[data-chat-input] {
        margin-bottom: 0 !important;
    }
}
</style>
