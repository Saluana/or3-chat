import { DEFAULT_CHAT_MODEL } from '~~/shared/ai/chat-model';
/** Public chat facade: composes view, preparation, execution, and durable request owners. */
import { ref, shallowRef, shallowReactive, triggerRef, computed, watch, onScopeDispose, getCurrentScope } from 'vue';
import { useToast, useAppConfig, useRuntimeConfig, useUserApiKey, useActivePrompt, useHooks } from '#imports';
import { newId } from '~/db/util';
import { getDb, getActiveWorkspaceId, getWorkspaceGeneration } from '~/db/client';
import { parseHashes } from '~/utils/files/attachments';
import { COMPOSER_MESSAGE_ID, type ContentPart, type ChatMessage, type SendMessageParams, type SendResult, type ChatRequestState } from '~/utils/chat/types';
import { ensureUiMessage, type UiChatMessage } from '~/utils/chat/uiMessages';
import { deriveMessageContent } from '~/utils/chat/messages';
import { associateUiToolResultMessages } from '~/utils/chat/transcript';
import { latestRetryUser, messagesByThread } from '~/db/messages';
import { discardStaleRecovery } from '~/utils/chat/native-recovery';
import { cloudMode } from '~/utils/connectors/cloud-mode';
import { ensureDeferredBootGroup } from '~/utils/deferred-boot';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import { reportError, err } from '~/utils/errors';
import { errorDiagnostics } from '~~/shared/errors';
import { ToolIterationLimitError } from '~~/shared/chat/stream-errors';
import { DEFAULT_CHAT_LIMITS, configuredToolRoundLimit } from '~~/shared/chat/chat-limits';
import { resolveWorkspaceChatLimits } from '~/utils/chat/workspace-chat-limits';
import { MAX_CANONICAL_MESSAGE_OUTPUT_BYTES } from '~~/shared/chat/tool-limits';
import { ChatContextAdmissionError, contextAdmissionFailureReason } from '~~/shared/chat/context-budget';
import { redactDiagnosticDetails } from '~~/shared/logging/sensitive-metadata';
import { CONVEX_PROVIDER_ID } from '~~/shared/cloud/provider-ids';
import { getBackgroundClientToolCapability, isBackgroundStreamingEnabled } from '~/utils/chat/background-job-transport';
import { createStreamAccumulator } from '~/composables/chat/useStreamAccumulator';
import { useOpenRouterAuth } from '~/core/auth/useOpenrouter';
import { resolveOpenRouterKeyAvailability } from '~/core/auth/openRouterKeyAvailability';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { useModelStore } from '~/composables/chat/useModelStore';
import { resolveNotificationUserId } from '~/core/notifications/notification-user';
import { useOfflineWorkspace } from '~/composables/auth/offline-workspace';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { state } from '~/state/global';
import type { PaneContext } from '../../../types/chat-internal';
import type { UseMultiPaneApi } from '~/composables/core/useMultiPane';
import type { StoredMessage } from '~/utils/chat/useAi-internal/nativeExecutionTypes';
import { resolveSystemPromptText } from '~/utils/chat/useAi-internal/messageBuild';
import type { createBackgroundAttachmentCoordinator } from '~/utils/chat/useAi-internal/backgroundAttachment';
import type { createNativeRecoveryCandidates } from '~/utils/chat/useAi-internal/nativeRecovery';
import type { createTurnPreparation } from '~/utils/chat/useAi-internal/turnPreparation';
import type { createTurnDispatch } from '~/utils/chat/useAi-internal/turnDispatch';
import type { acceptUserTurn } from '~/utils/chat/useAi-internal/turnAcceptance';
import { createHistorySynchronizer } from '~/utils/chat/useAi-internal/historySync';
import { createChatViewProjection } from '~/utils/chat/useAi-internal/viewProjection';
import { createChatRequest, cancelRequest, finalizeRequest, retryRequestFinalization, publishRequest,
    projectTerminalMessages, settleRequest, type ChatRequest as ChatRequestScope,
    type RequestFinalization } from '~/utils/chat/useAi-internal/requestController';


type GlobalWithPaneApi = typeof globalThis & {
    __or3MultiPaneApi?: UseMultiPaneApi;
};

// Per-instance streaming tail state

/**
 * Purpose:
 * Provides reactive chat state and operations for a single thread.
 * Handles message creation, streaming, background jobs, and lifecycle cleanup.
 *
 * Behavior:
 * - Appends user messages to IndexedDB and UI state
 * - Streams assistant responses with tool execution support
 * - Supports background streaming when enabled and safe
 * - Emits hook actions and filters during key phases
 * - Aborts in-flight streams on request and preserves partial output
 *
 * Constraints:
 * - Must be used within a Vue setup scope
 * - Thread id must be set before sending messages
 * - Background streaming only enabled for text-only requests
 *
 * Non-Goals:
 * - Does not manage navigation or routing
 * - Does not expose provider secrets in client state
 */
export function useChat(
    msgs: ChatMessage[] = [],
    initialThreadId?: string,
    pendingPromptId?: string,
    options: { historyAlreadyLoaded?: boolean; openingPending?: Promise<boolean | undefined>; forceForeground?: boolean; excludedTools?: readonly string[]; toolDraftId?: () => string | undefined; paneBindingOwnedByView?: boolean } = {}
) {
    // Messages and basic state
    const { messages, rawMessages, tailAssistant, flushTailAssistant, resolveUiMessage,
        syncTailAccumulator, applyLocalEdit, replaceCanonicalHistory } = createChatViewProjection(msgs, () => streamAcc);
    const visibleRequest = shallowRef<ChatRequestScope | null>(null);
    const backgroundRequestScopes = shallowReactive(
        new Map<string, ChatRequestScope>()
    );
    const activeRequestId = ref<string | null>(null);
    const loading = computed(
        () =>
            activeRequestId.value !== null ||
            Boolean(
                visibleRequest.value?.attached.value &&
                visibleRequest.value.phase.value !== 'terminal'
            ) ||
            Array.from(backgroundRequestScopes.values()).some(
                (request) =>
                    request.phase.value !== 'terminal' && request.ownsView()
            )
    );
    const requestState = computed<ChatRequestState>(
        () => visibleRequest.value?.publicState.value ?? { status: 'idle' }
    );
    const abortController = ref<AbortController | null>(null);
    // Cancellation may change while an awaited operation is pending.
    const isRequestCancelled = (scope: ChatRequestScope): boolean => scope.cancelled;
    const aborted = ref<boolean>(false);
    const { apiKey, connected, setKey } = useUserApiKey();
    const runtimeConfig = useRuntimeConfig();
    const publicChatConfig: { chatToolIterations?: number; chatGeneratedImages?: number } = runtimeConfig.public;
    const resolveChatLimits = async (workspaceId: string, signal?: AbortSignal) => runtimeConfig.public.ssrAuthEnabled === true && runtimeConfig.public.sync.enabled && workspaceId !== 'local'
        ? await resolveWorkspaceChatLimits(workspaceId,
            // Keep Nitro's inference scoped to this route before validating the result.
            loadSignal => $fetch<unknown, '/api/chat/limits'>('/api/chat/limits', { query: { workspaceId }, signal: loadSignal }), signal)
        : { toolIterations: configuredToolRoundLimit(publicChatConfig.chatToolIterations),
            generatedImages: publicChatConfig.chatGeneratedImages ?? DEFAULT_CHAT_LIMITS.generatedImages };
    // Nuxt UI resolves its toast service through Vue injection. Capture it
    // while useChat is still running inside setup; calling useToast() later
    // from an async send handler triggers Vue's "inject() can only be used
    // inside setup()" warning.
    const toast = useToast();
    const appConfig = useAppConfig() as {
        errors?: { showAbortInfo?: boolean };
    };
    const openRouterAuth = useOpenRouterAuth();
    const syncConfig = runtimeConfig.public.sync;
    /**
     * When canonical sync history exists, generated output is bounded before
     * emission so a completed answer can always be committed. Local-only
     * workspaces keep the larger in-memory stream cap.
     */
    const canonicalOutputLimitBytes =
        runtimeConfig.public.ssrAuthEnabled === true &&
        syncConfig.enabled === true
            ? MAX_CANONICAL_MESSAGE_OUTPUT_BYTES
            : undefined;
    const serverNotificationsEnabled = computed(
        () =>
            runtimeConfig.public.ssrAuthEnabled === true &&
            syncConfig.enabled === true &&
            syncConfig.provider === CONVEX_PROVIDER_ID &&
            Boolean(syncConfig.convexUrl)
    );
    const sessionContext =
        runtimeConfig.public.ssrAuthEnabled === true
            ? useSessionContext()
            : null;
    const offlineWorkspace = useOfflineWorkspace();
    // Keep the originating view attached while the server session is revalidated.
    const notificationUserId = computed(() =>
        offlineWorkspace.value?.userId ?? resolveNotificationUserId(sessionContext?.data.value?.session)
    );
    const openRouterAvailability = computed(() => resolveOpenRouterKeyAvailability(runtimeConfig.public.openRouter));
    const allowUserOverride = computed(() => openRouterAvailability.value.allowUserOverride);
    const hasInstanceKey = computed(() => openRouterAvailability.value.hasInstanceKey);
    const effectiveApiKey = computed(() =>
        allowUserOverride.value ? apiKey.value : null
    );
    const guestAccessEnabled = computed(
        () => runtimeConfig.public.guestAccessEnabled === true
    );
    const limitsConfig = computed(() => runtimeConfig.public.limits);
    const hooks = useHooks();
    const { activePromptContent } = useActivePrompt();
    const threadIdRef = ref<string | undefined>(initialThreadId);
    // Mutable so ChatContainer can update without re-calling useChat() outside setup.
    const pendingPromptIdRef = ref<string | undefined>(pendingPromptId);
    const historyLoadedFor = ref<string | null>(
        options.historyAlreadyLoaded && initialThreadId ? initialThreadId : null
    );
    const cleanupFns: Array<() => void> = [];
    const backgroundStreamDebugEnabled = (): boolean => {
        if (import.meta.dev) return true;
        if (typeof localStorage === 'undefined') return false;
        try {
            return (
                localStorage.getItem('or3:debug:background-stream') === 'true'
            );
        } catch {
            return false;
        }
    };
    const logBgStream = (
        stage: string,
        details?: Record<string, unknown>
    ): void => {
        if (!backgroundStreamDebugEnabled()) return;
        console.debug('[bg-stream]', stage, redactDiagnosticDetails(details));
    };
    const warnBgStream = (
        stage: string,
        details?: Record<string, unknown>
    ): void => {
        if (!backgroundStreamDebugEnabled()) return;
        console.warn('[bg-stream]', stage, redactDiagnosticDetails(details));
    };

    if (import.meta.dev) {
        if (state.value.openrouterKey && apiKey.value) {
            setKey(state.value.openrouterKey);
        }
    }

    const streamAcc = createStreamAccumulator();
    const streamState = streamAcc.state;
    const streamId = ref<string | undefined>(undefined);
    let activeRequestScope: ChatRequestScope | null = null;
    function admitRequest(
        kind: ChatRequestScope['kind'],
        threadId = threadIdRef.value,
        originDb = getDb(),
        workspaceId = getActiveWorkspaceId() ?? 'local'
    ): ChatRequestScope {
        const admissionRevision = navigationRevision;
        const scope = createChatRequest({
            requestId: newId(),
            kind,
            threadId,
            originDb,
            workspaceId,
            originUserId: notificationUserId.value,
            accumulator:
                kind === 'reattach' ? createStreamAccumulator() : streamAcc,
        });
        scope.ownsView = () =>
            visibleRequest.value === scope &&
            scope.attached.value &&
            !detached.value &&
            navigationRevision === admissionRevision &&
            notificationUserId.value === scope.originUserId &&
            getDb() === scope.originDb &&
            threadIdRef.value === scope.threadId;
        scope.projectTerminal = (result) =>
            projectRequestTerminal(scope, result);
        const saveNoticeId = `terminal-local-save:${scope.requestId}`;
        scope.onFinalizationResult = (result) => {
            if (!result.persistenceError || result.superseded || result.terminal.persistence === 'canonical' || result.terminal.persistence === 'tracker') { toast.remove(saveNoticeId); return; }
            toast.add({ id: saveNoticeId, title: 'Response could not be saved locally',
                description: 'The final response is still held in this browser and local saving is being retried. Keep this page open until it saves.',
                color: 'warning', duration: 0,
                actions: [{ label: 'Retry local save', onClick: () => { void retryRequestFinalization(scope); } }],
            });
        };
        visibleRequest.value = scope;
        return scope;
    }
    function projectRequestTerminal(
        scope: ChatRequestScope,
        result: RequestFinalization
    ): void {
        projectTerminalMessages(scope, result, {
            messages,
            rawMessages,
            tailAssistant,
        });
        if (
            scope.accumulator !== streamAcc &&
            tailAssistant.value?.id === scope.assistantMessageId
        ) {
            streamAcc.finalize({
                aborted: result.terminal.outcome === 'aborted',
                error:
                    result.terminal.outcome === 'failed' ||
                    result.persistenceError
                        ? (result.terminal.error ??
                          new Error(
                              String(
                                  result.persistenceError ??
                                      result.terminal.messageError ??
                                      'Chat request failed'
                              )
                          ))
                        : undefined,
            });
        }
        releaseBackgroundControls(scope);
    }
    function releaseBackgroundControls(scope: ChatRequestScope): void {
        if (!scope.jobId || backgroundJobId.value === scope.jobId) {
            const next = Array.from(backgroundRequestScopes.values()).find(
                (request) =>
                    request !== scope &&
                    request.phase.value === 'streaming' &&
                    request.ownsView()
            );
            if (next?.jobId && next.threadId && next.assistantMessageId) {
                visibleRequest.value = next;
                backgroundJobId.value = next.jobId;
                backgroundJobMode.value = 'background';
                backgroundJobInfo.value = {
                    jobId: next.jobId,
                    threadId: next.threadId,
                    messageId: next.assistantMessageId,
                };
                return;
            }
            backgroundJobId.value = null;
            backgroundJobMode.value = 'none';
            backgroundJobInfo.value = null;
        }
    }
    function reportFinalization(result: RequestFinalization): void {
        const failure = result.persistenceError ?? result.effectError;
        if (failure)
            reportError(
                err(
                    result.persistenceError
                        ? 'ERR_DB_WRITE_FAILED'
                        : 'ERR_HOOK_FAILURE',
                    'Failed to finalize the chat request.',
                    {
                        cause: failure,
                        tags: { domain: 'chat', stage: 'finalize' },
                    }
                ),
                { silent: true }
            );
    }
    /**
     * Monotonic navigation counter. Long-running async work (reattachment,
     * recovery) snapshots this before awaiting and validates it afterwards so
     * an A -> B -> A switch cannot be mistaken for "still on the same thread".
     */
    let navigationRevision = 0;
    function bumpNavigationRevision(): void {
        navigationRevision += 1;
        clearForegroundReconcileTimers();
    }
    // Account switches invalidate in-flight view ownership even when the
    // workspace database and thread happen to stay the same.
    let accountRevision = 0;
    watch(notificationUserId, () => { accountRevision++; bumpNavigationRevision(); }, { flush: 'sync' });
    /**
     * True only while this request still owns the visible conversation. Used to
     * guard every asynchronous mutation of shared UI state (loading, tail,
     * background controls, accumulator presentation).
     */
    function ownsCurrentView(scope: ChatRequestScope): boolean {
        return (
            !scope.cancelled &&
            scope.ownsView() &&
            Boolean(scope.threadId) &&
            threadIdRef.value === scope.threadId
        );
    }
    type WorkflowMessageScope = Pick<
        ChatRequestScope,
        'originDb' | 'workspaceId' | 'threadId'
    >;
    // Workflow execution is detached from sendMessage, so its terminal hook
    // can run after activeRequestScope has been cleared. Keep only the
    // immutable DB/workspace/thread authority needed to hydrate that result.
    const workflowMessageScopes = new Map<string, WorkflowMessageScope>();
    const backgroundJobId = ref<string | null>(null);
    const backgroundJobMode = ref<'none' | 'background'>('none');
    const backgroundJobInfo = ref<{
        jobId: string;
        threadId: string;
        messageId: string;
    } | null>(null);
    const detached = ref<boolean>(false);
    const isDetached = () => detached.value;
    /**
     * Purpose:
     * Resets per-request stream state and clears the active stream id.
     *
     * Behavior:
     * - Clears stream accumulator buffers
     * - Clears the public `streamId` ref
     *
     * Constraints:
     * - Safe to call multiple times
     */
    function resetStream() {
        streamAcc.reset();
        streamId.value = undefined;
    }

    const backgroundStreamingConfig = computed(
        () =>
            (
                runtimeConfig.public as {
                    backgroundStreaming?: {
                        enabled?: boolean;
                    };
                }
            ).backgroundStreaming
    );
    const backgroundStreamingAllowed = computed(() => {
        if (runtimeConfig.public.ssrAuthEnabled !== true) return false;
        if (syncConfig.enabled !== true) return false;
        if (backgroundStreamingConfig.value?.enabled !== true) return false;
        if (
            !isBackgroundStreamingEnabled(
                backgroundStreamingConfig.value.enabled
            )
        )
            return false;
        const session = sessionContext
            ? (sessionContext.data.value?.session ?? null)
            : null;
        if (!session) return false;
        return Boolean(session.authenticated && session.workspace?.id);
    });

    /**
     * Purpose:
     * Enforces local client-side limits for conversations and daily messages.
     *
     * Behavior:
     * - Checks max conversation count for new threads
     * - Checks daily message quota
     * - Emits toast warnings when limits are exceeded
     *
     * Constraints:
     * - This is a client-side guard only, not an authorization layer
     */
    async function enforceClientLimits(isNewThread: boolean): Promise<boolean> {
        const limits = limitsConfig.value;
        if (limits.enabled === false) return true;

        const maxConversations =
            typeof limits.maxConversations === 'number'
                ? limits.maxConversations
                : 0;
        if (isNewThread && maxConversations > 0) {
            const threadCount = await getDb()
                .threads.filter((thread) => thread.deleted !== true)
                .count();
            if (threadCount >= maxConversations) {
                toast.add({
                    title: 'Conversation limit reached',
                    description:
                        'You have reached the maximum number of conversations allowed for this instance.',
                    color: 'warning',
                    duration: 4000,
                });
                return false;
            }
        }

        const maxMessagesPerDay =
            typeof limits.maxMessagesPerDay === 'number'
                ? limits.maxMessagesPerDay
                : 0;
        if (maxMessagesPerDay > 0) {
            const startOfDay = new Date();
            startOfDay.setHours(0, 0, 0, 0);
            const startOfDaySec = Math.floor(startOfDay.getTime() / 1000);
            const messageCount = await getDb()
                .messages.where('created_at')
                .aboveOrEqual(startOfDaySec)
                .and((msg) => msg.deleted !== true)
                .count();
            if (messageCount >= maxMessagesPerDay) {
                toast.add({
                    title: 'Daily message limit reached',
                    description:
                        'You have reached the maximum messages per day for this instance.',
                    color: 'warning',
                    duration: 4000,
                });
                return false;
            }
        }

        return true;
    }

    /**
     * Purpose:
     * Resolves the effective system prompt content for the current thread.
     *
     * Behavior:
     * - Prefers thread-bound prompt if present
     * - Falls back to active prompt content
     *
     * Constraints:
     * - Returns null when no prompt content is available
     */
    async function getSystemPromptContent(): Promise<string | null> {
        return resolveSystemPromptText({
            threadId: threadIdRef.value,
            activePromptContent: activePromptContent.value,
        });
    }

    // Helpers to reduce duplication and improve clarity/perf
    /**
     * Purpose:
     * Finds the active chat pane context when multi-pane is enabled.
     *
     * Behavior:
     * - Locates the pane bound to the current thread
     * - Returns pane and index for hook emission
     *
     * Constraints:
     * - Returns null when no active pane is available
     */
    function getActivePaneContext(): PaneContext | null {
        try {
            const mpApi = (globalThis as GlobalWithPaneApi).__or3MultiPaneApi;
            if (!mpApi?.panes.value) return null;
            const pane = mpApi.panes.value.find(
                (p) => p.mode === 'chat' && p.threadId === threadIdRef.value
            );
            if (!pane) return null;
            const paneIndex = mpApi.panes.value.indexOf(pane);
            return { mpApi, pane, paneIndex };
        } catch {
            return null;
        }
    }

    /**
     * Purpose:
     * Applies workflow output to UI and raw message state when AI is bypassed.
     *
     * Behavior:
     * - Updates in-memory message arrays when possible
     * - Falls back to Dexie read to reconstruct missing entries
     *
     * Constraints:
     * - No-op when message id or output is missing
     */
    async function applyWorkflowResultToMessages(
        messageId: string,
        finalOutput: string
    ) {
        if (!messageId || !finalOutput) return;

        const workflowScope = workflowMessageScopes.get(messageId);
        // A terminal event is global. Never fall back to the currently active
        // request: a late event for an old message could otherwise mutate a
        // different request or workspace that reused its id.
        if (!workflowScope) return;
        const originDb = workflowScope.originDb;
        const originWorkspaceId = workflowScope.workspaceId;
        const originThreadId = workflowScope.threadId;
        if (!originThreadId || threadIdRef.value !== originThreadId) return;

        const ownsCurrentView = () =>
            threadIdRef.value === originThreadId &&
            getDb() === originDb &&
            (getActiveWorkspaceId() ?? 'local') === originWorkspaceId;

        // Read the persisted row before changing either projection. Generated
        // workflow images append their hashes in this row after the workflow
        // message placeholder was rendered.
        let persistedRow: StoredMessage | null = null;
        try {
            const row = (await originDb.messages.get(messageId)) as
                | StoredMessage
                | undefined;
            if (row && row.thread_id !== originThreadId) return;
            persistedRow = row ?? null;
        } catch {
            // Preserve the existing live text update when a read is
            // temporarily unavailable; the durable row remains authoritative.
        }
        if (!ownsCurrentView()) return;

        const persistedFileHashes =
            persistedRow?.file_hashes !== null &&
            persistedRow?.file_hashes !== undefined
                ? persistedRow.file_hashes
                : undefined;
        let updated = false;

        const rawIdx = rawMessages.value.findIndex((m) => m.id === messageId);
        const existingRaw = rawIdx !== -1 ? rawMessages.value[rawIdx] : null;
        if (existingRaw) {
            const next: ChatMessage = {
                ...existingRaw,
                role: existingRaw.role,
                content: finalOutput,
                file_hashes: persistedFileHashes ?? existingRaw.file_hashes,
            };
            rawMessages.value.splice(rawIdx, 1, next);
            updated = true;
        }

        const uiIdx = messages.value.findIndex((m) => m.id === messageId);
        const existingUi = uiIdx !== -1 ? messages.value[uiIdx] : null;
        if (existingUi) {
            const liveFileHashes =
                persistedFileHashes ?? existingRaw?.file_hashes;
            const next: UiChatMessage = {
                ...existingUi,
                text: finalOutput,
                file_hashes:
                    liveFileHashes !== null && liveFileHashes !== undefined
                        ? parseHashes(liveFileHashes)
                        : existingUi.file_hashes,
            };
            messages.value.splice(uiIdx, 1, next);
            updated = true;
        }

        if (!updated && persistedRow) {
            try {
                const row = persistedRow;
                if (row.thread_id === originThreadId) {
                    const data =
                        (row.data as Record<string, unknown> | null) || null;
                    const content =
                        deriveMessageContent({
                            content: (
                                row as {
                                    content?: string | ContentPart[] | null;
                                }
                            ).content,
                            data,
                        }) || finalOutput;
                    const chatMsg: ChatMessage = {
                        role: row.role as ChatMessage['role'],
                        content,
                        id: row.id,
                        stream_id: row.stream_id ?? undefined,
                        file_hashes: row.file_hashes ?? undefined,
                        reasoning_text:
                            data &&
                            typeof data === 'object' &&
                            typeof (data as { reasoning_text?: unknown })
                                .reasoning_text === 'string'
                                ? (data as { reasoning_text: string })
                                      .reasoning_text
                                : null,
                        data: data || null,
                        index:
                            typeof row.index === 'number'
                                ? row.index
                                : typeof row.index === 'string'
                                  ? Number(row.index) || null
                                  : null,
                        created_at:
                            typeof row.created_at === 'number'
                                ? row.created_at
                                : null,
                    };
                    rawMessages.value.push(chatMsg);
                    messages.value.push(
                        ensureUiMessage({
                            ...chatMsg,
                            data,
                        })
                    );
                }
            } catch {
                /* intentionally empty */
            }
        }
    }

    cleanupFns.push(
        hooks.on(
            'workflow.execution:action:state_update',
            (payload: { messageId: string; state: unknown }) => {
                const state =
                    payload.state !== null && typeof payload.state === 'object'
                        ? (payload.state as Record<string, unknown>)
                        : {};
                const executionState = state.executionState;
                const isDone =
                    typeof executionState === 'string' &&
                    executionState !== 'running' &&
                    executionState !== 'idle';
                const finalOutput =
                    typeof state.finalOutput === 'string'
                        ? state.finalOutput
                        : '';
                if (!isDone) return;
                if (!finalOutput) {
                    workflowMessageScopes.delete(payload.messageId);
                    return;
                }
                void applyWorkflowResultToMessages(
                    payload.messageId,
                    finalOutput
                ).finally(() => {
                    workflowMessageScopes.delete(payload.messageId);
                });
            }
        )
    );

    function isStaleDevModuleError(error: unknown): boolean {
        const message = error instanceof Error ? error.message : String(error);
        return /failed to fetch dynamically imported module/i.test(message);
    }

    type BackgroundAttachmentApi = ReturnType<typeof createBackgroundAttachmentCoordinator>;
    let backgroundAttachment: BackgroundAttachmentApi | null = null;
    let backgroundAttachmentPromise: Promise<BackgroundAttachmentApi> | null = null;

    function ensureBackgroundAttachment(): Promise<BackgroundAttachmentApi> {
        if (backgroundAttachment) return Promise.resolve(backgroundAttachment);
        if (!backgroundAttachmentPromise) {
            backgroundAttachmentPromise = import('~/utils/chat/useAi-internal/backgroundAttachment').then(
                ({ createBackgroundAttachmentCoordinator }) => {
                    backgroundAttachment = createBackgroundAttachmentCoordinator({
                        view: { messages, rawMessages, tailAssistant }, threadIdRef, loading,
                        backgroundStreamingAllowed, notificationUserId, detached, backgroundJobId, backgroundJobMode,
                        backgroundJobInfo, navigationRevision: () => navigationRevision,
                        disposed: () => disposed, reportFinalization, logBgStream, warnBgStream,
                        backgroundRequestScopes, visibleRequest, serverNotificationsEnabled, streamAcc,
                        resolveUiMessage, syncTailAccumulator, admitRequest, releaseBackgroundControls,
                    });
                    return backgroundAttachment;
                }
            ).catch(error => {
                backgroundAttachmentPromise = null;
                throw error;
            });
        }
        return backgroundAttachmentPromise;
    }

    let historyRead: { thread: string; revision: number; pending: Promise<boolean> } | undefined;
    async function hasPendingHistoryMessages(): Promise<boolean> {
        if (
            rawMessages.value.some((message) => message.pending === true) ||
            messages.value.some((message) => message.pending === true)
        ) {
            return true;
        }
        const target = threadIdRef.value;
        if (!target) return false;
        if (historyRead?.thread === target && historyRead.revision === navigationRevision) return historyRead.pending;
        const pending = messagesByThread(target)
            .then(rows => Array.isArray(rows) && rows.some(row => row.pending === true))
            .finally(() => { if (historyRead?.pending === pending) historyRead = undefined; });
        historyRead = { thread: target, revision: navigationRevision, pending };
        return pending;
    }

    async function reattachBackgroundJobs(): Promise<void> {
        if (!backgroundAttachment && !backgroundStreamingAllowed.value && !(await hasPendingHistoryMessages())) return;
        const api = await ensureBackgroundAttachment();
        if (disposed) return;
        await api.reattachBackgroundJobs();
    }

    async function reconcileForegroundGenerations(): Promise<void> {
        if (!backgroundAttachment && !(await hasPendingHistoryMessages())) return;
        const api = await ensureBackgroundAttachment();
        if (disposed) return;
        await api.reconcileForegroundGenerations();
    }

    function clearForegroundReconcileTimers(): void {
        backgroundAttachment?.clearForegroundReconcileTimers();
    }

    function clearBackgroundJobSubscriptions(opts?: { keepTracking?: boolean }): void {
        backgroundAttachment?.clearBackgroundJobSubscriptions(opts);
    }

    function attachedCount(): number {
        return backgroundAttachment?.attachedCount() ?? 0;
    }
    cleanupFns.push(clearForegroundReconcileTimers);

    const ensureHistorySynced = createHistorySynchronizer({
        threadId: threadIdRef, loadedFor: historyLoadedFor, detached,
        disposed: () => disposed,
        captureOwner: target => {
            const db = getDb(); const generation = getWorkspaceGeneration();
            const userId = notificationUserId.value; const revision = navigationRevision;
            return () => !disposed && navigationRevision === revision && notificationUserId.value === userId
                && getDb() === db && getWorkspaceGeneration() === generation && threadIdRef.value === target;
        },
        publish: (history, target) => {
            rawMessages.value = history;
            historyLoadedFor.value = target;
            messages.value = associateUiToolResultMessages(history.filter(message => message.role !== 'tool')
                .map(message => ensureUiMessage(message)), history);
        },
        attach: reattachBackgroundJobs,
        reconcile: reconcileForegroundGenerations,
        counts: () => ({ rawCount: rawMessages.value.length, uiCount: messages.value.length,
            attachedJobs: attachedCount() }),
        log: logBgStream,
    });

    /**
     * Purpose:
     * Sends a user message, performs validation, and streams an assistant response.
     *
     * Behavior:
     * - Validates API key and client-side limits
     * - Persists user message and builds model input
     * - Orchestrates foreground or background streaming
     *
     * Constraints:
     * - Returns early when message is filtered or blocked
     * - Requires thread id to be initialized before send
     */
    async function sendMessage(
        contentOrParams: string | (SendMessageParams & { content: string }),
        maybeParams?: SendMessageParams
    ): Promise<SendResult> {
        if (disposed) return { status: 'rejected', reason: 'unavailable' };
        if (activeRequestId.value || loading.value)
            return { status: 'rejected', reason: 'busy' };
        const requestScope = admitRequest('send');
        const requestId = requestScope.requestId;
        activeRequestId.value = requestId;
        activeRequestScope = requestScope;
        requestScope.accumulator.reset();
        let result: SendResult = {
            status: 'failed',
            requestId,
            reason: 'stream_error',
            error: 'Chat request ended before returning a terminal result.',
        };
        try {
            result = await executeSendMessage(
                requestScope,
                contentOrParams,
                maybeParams
            );
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error);
            // IndexedDB transaction aborts also use AbortError. Only request
            // cancellation may suppress a failed-save notice before admission.
            const stopped = requestScope.cancelled || requestScope.abortController?.signal.aborted === true;
            result = stopped ? { status: 'aborted', requestId, reason: 'aborted',
                ...(requestScope.userMessageId ? { userMessageId: requestScope.userMessageId } : {}),
                ...(requestScope.assistantMessageId ? { assistantMessageId: requestScope.assistantMessageId } : {}),
            } : {
                status: error instanceof ChatContextAdmissionError && !requestScope.userMessageId ? 'rejected' : 'failed',
                requestId,
                reason:
                    contextAdmissionFailureReason(error) ?? (error instanceof ToolIterationLimitError
                        ? 'tool_iteration_limit'
                        : 'stream_error'),
                error: message,
                ...(requestScope.userMessageId ? { userMessageId: requestScope.userMessageId } : {}),
                ...(requestScope.assistantMessageId ? { assistantMessageId: requestScope.assistantMessageId } : {}),
            };
            if (!stopped && import.meta.dev) {
                console.warn('[useChat] sendMessage threw', errorDiagnostics(error));
            }
            if (!stopped && !contextAdmissionFailureReason(error)) reportError(error, {
                severity: 'error',
                tags: { domain: 'chat', stage: 'send' },
                operation: requestScope.userMessageId ? 'chat_reply' : 'chat_send',
                diagnostic: { checkpoint: requestScope.diagnosticCheckpoint, localRequestId: requestId },
                toast: true,
            });
        } finally {
            if (result.status !== 'detached') requestScope.abortController?.abort();
            if (!requestScope.finalization && result.status !== 'detached') {
                const finalization = await finalizeRequest(requestScope, {
                    outcome:
                        result.status === 'aborted'
                            ? 'aborted'
                            : result.status === 'complete'
                              ? 'completed'
                              : 'failed',
                    error:
                        'error' in result && result.error
                            ? new Error(result.error)
                            : undefined,
                    messageError:
                        result.status === 'aborted'
                            ? 'stopped'
                            : 'error' in result
                              ? result.error
                              : undefined,
                    deleteEmpty: result.status === 'aborted',
                    persistence: requestScope.jobId ? 'tracker' : 'request',
                    failureReason: 'reason' in result ? result.reason : undefined,
                });
                reportFinalization(finalization);
            }
            if (turnPipeline?.nativeRecoveryCandidates.shouldCleanup(requestScope, result)) {
                await turnPipeline.nativeRecoveryCandidates.cleanup(requestScope, result);
            }
            if (activeRequestId.value === requestId) activeRequestId.value = null;
            if (activeRequestScope === requestScope) {
                activeRequestScope = null;
                abortController.value = null;
            }
            settleRequest(requestScope, result);
            if (
                result.status !== 'detached' &&
                requestScope.workflowMessageId
            ) {
                workflowMessageScopes.delete(requestScope.workflowMessageId);
            }
        }
        return result;
    }

    async function executeSendMessage(
        requestScope: ChatRequestScope,
        contentOrParams: string | (SendMessageParams & { content: string }),
        maybeParams?: SendMessageParams
    ): Promise<SendResult> {
        let composerMessageId: string | undefined;
        if (typeof contentOrParams !== 'string' && COMPOSER_MESSAGE_ID in contentOrParams) {
            const { [COMPOSER_MESSAGE_ID]: id, ...params } = contentOrParams;
            if (typeof id === 'string') composerMessageId = id;
            contentOrParams = params;
        }
        const pipeline = await ensureTurnPipeline();
        const preparation = await pipeline.prepareTurn(requestScope, contentOrParams, maybeParams);
        if (preparation.done) return preparation.result;
        // Only a fully prepared native background turn can outlive navigation.
        // Account/workspace changes still fence admission, even if they change
        // away and back before the asynchronous work resumes.
        const admittedAccountRevision = accountRevision;
        const admittedWorkspaceGeneration = getWorkspaceGeneration();
        if (preparation.model.allowBackgroundStreaming && !preparation.model.prepared.delegation
            && !preparation.project.initialProjectId) {
            requestScope.ownsDetachedAdmission = () => !disposed && !requestScope.cancelled
                && !requestScope.abortController?.signal.aborted
                && accountRevision === admittedAccountRevision
                && notificationUserId.value === requestScope.originUserId
                && getDb() === requestScope.originDb
                && getWorkspaceGeneration() === admittedWorkspaceGeneration;
        }
        const { content, sendMessagesParams, workspaceGeneration, toolDraftId, reviewedToolRevision, preparationSignal,
            newPromptSelection, firstTurnPromptId, outgoing, admissionThreadId, files, file_hashes, parts,
            persistedUserText, contextOmission } = preparation.turn;
        const { resolveChatProject, initialProjectId, projectAttachmentScope, projectExtractionScope } = preparation.project;
        const { chatToolPreferences } = preparation.model;
        const cloud = cloudMode.value;
        requestScope.diagnosticCheckpoint = 'save_message';
        const accepted = await pipeline.acceptUserTurn({ requestScope, content, outgoing, sendMessagesParams,
            uploadInfo: preparation.turn.uploadInfo,
            admissionThreadId, newPromptSelection, firstTurnPromptId, toolDraftId, reviewedToolRevision, chatToolPreferences, workspaceGeneration, preparationSignal,
            cloud, hasSavedThreadToolPreferences: preparation.model.hasSavedThreadToolPreferences,
            persistedUserText, parts, files, file_hashes, contextOmission, initialProjectId, composerMessageId,
            projectAttachmentScope, projectExtractionScope, resolveChatProject }, {
            view: { messages, rawMessages }, threadIdRef, hooks, limits: runtimeConfig.public.limits,
            getActivePaneContext, paneBindingOwnedByView: options.paneBindingOwnedByView,
        }).catch(error => {
            preparation.model.pendingDecision?.abort();
            throw error;
        });
        if ('result' in accepted) {
            preparation.model.pendingDecision?.abort();
            return accepted.result;
        }
        if (accepted.connectorDraftTransferred === false) {
            for (const key of ['advertisedToolDefs', 'enabledToolDefs', 'foregroundToolDefs'] as const) {
                preparation.model[key] = preparation.model[key].filter(tool => !isConnectorToolName(tool.function.name));
            }
        }
        const { userDbMsg, assistantDbMsg, requestThreadId, stopAcceptanceHeartbeat } = accepted;
        requestScope.diagnosticCheckpoint = 'start_reply';
        try {
            return await pipeline.dispatchTurn(requestScope, preparation, userDbMsg, assistantDbMsg, requestThreadId,
                stopAcceptanceHeartbeat, cloud && accepted.connectorDraftTransferred === true);
        } finally { stopAcceptanceHeartbeat(); }
    }

    type TurnPipeline = {
        prepareTurn: ReturnType<typeof createTurnPreparation>;
        dispatchTurn: ReturnType<typeof createTurnDispatch>;
        acceptUserTurn: typeof acceptUserTurn;
        nativeRecoveryCandidates: ReturnType<typeof createNativeRecoveryCandidates>;
    };
    let turnPipeline: TurnPipeline | null = null;
    let turnPipelinePromise: Promise<TurnPipeline> | null = null;

    function ensureTurnPipeline(): Promise<TurnPipeline> {
        if (turnPipeline) return Promise.resolve(turnPipeline);
        if (!turnPipelinePromise) {
            turnPipelinePromise = Promise.all([
                ensureDeferredBootGroup('tools'),
                ensureBackgroundAttachment(),
                import('~/utils/chat/useAi-internal/turnPreparation'),
                import('~/utils/chat/useAi-internal/turnDispatch'),
                import('~/utils/chat/useAi-internal/nativeExecution'),
                import('~/utils/chat/useAi-internal/nativeRecovery'),
                import('~/utils/chat/useAi-internal/turnAcceptance'),
            ]).then(([
                ,
                bg,
                { createTurnPreparation },
                { createTurnDispatch },
                { createNativeExecution },
                { createNativeRecovery, createNativeRecoveryCandidates },
                { acceptUserTurn },
            ]) => {
                const nativeRecoveryCandidates = createNativeRecoveryCandidates();
                const runPreparedNative = createNativeExecution({
                    view: { rawMessages, tailAssistant, resolveUiMessage, threadIdRef, visibleRequest,
                        abortController, loading, activeRequest: () => activeRequestScope, isDetached, resetStream,
                        getActivePaneContext },
                    background: { backgroundStreamingAllowed, serverNotificationsEnabled, backgroundJobId,
                        backgroundJobMode, backgroundJobInfo,
                        attachBackgroundJobToUi: bg.attachBackgroundJobToUi,
                        ensureScopedBackgroundTracker: bg.ensureScopedBackgroundTracker,
                        normalizeBackgroundToolCalls: bg.normalizeBackgroundToolCalls,
                        notifyBackgroundAdmissionUncertain, logBgStream, warnBgStream },
                    hooks, nativeRecoveryCandidates, effectiveApiKey, resolveChatLimits, taskPrompt: () => activePromptContent.value,
                    canonicalOutputLimitBytes, ownsCurrentView, reportFinalization, isStaleDevModuleError,
                });
                const recoverNativeTurn = createNativeRecovery({
                    defaultModel: DEFAULT_CHAT_MODEL, forceForeground: options.forceForeground, excludedTools: options.excludedTools,
                    backgroundAllowed: () => backgroundStreamingAllowed.value, taskPrompt: () => activePromptContent.value, hooks,
                    onAdmitted: (requestScope, userId, assistantId, newStreamId) => {
                        requestScope.streamId = newStreamId; streamId.value = newStreamId;
                        rawMessages.value = rawMessages.value.filter(row => row.id !== assistantId);
                        messages.value = messages.value.filter(row => row.id !== assistantId);
                        if (tailAssistant.value?.id === assistantId) tailAssistant.value = null;
                        publishRequest(requestScope, { status: 'streaming', requestId: requestScope.requestId,
                            userMessageId: userId, assistantMessageId: assistantId });
                    },
                    execute: input => runPreparedNative(input),
                });
                const prepareTurn = createTurnPreparation({
                    view: { messages, rawMessages, threadIdRef, pendingPromptIdRef, abortController }, options, hooks, toast,
                    defaultModel: DEFAULT_CHAT_MODEL, connected, allowUserOverride, effectiveApiKey, hasInstanceKey,
                    cloudStorage: runtimeConfig.public.ssrAuthEnabled === true ? runtimeConfig.public.storage : undefined,
                    guestAccessEnabled, backgroundStreamingAllowed, ssrAuthEnabled: () => runtimeConfig.public.ssrAuthEnabled === true,
                    startLogin: () => { void openRouterAuth.startLogin(); }, taskPrompt: () => activePromptContent.value,
                    enforceClientLimits, recoverNativeTurn: (...args) => recoverNativeTurn(...args),
                    flushForSend: flushTailAssistant,
                });
                const dispatchTurn = createTurnDispatch({
                    view: { messages, rawMessages, tailAssistant, resolveUiMessage, visibleRequest, abortController,
                        loading, streamId, aborted, detached, activeRequest: () => activeRequestScope, isDetached, resetStream },
                    backgroundJobId, backgroundJobMode, backgroundJobInfo, workflowMessageScopes, hooks, toast,
                    executeNative: runPreparedNative, reportFinalization, isStaleDevModuleError,
                });
                turnPipeline = { prepareTurn, dispatchTurn, acceptUserTurn, nativeRecoveryCandidates };
                return turnPipeline;
            }).catch(error => {
                turnPipelinePromise = null;
                throw error;
            });
        }
        return turnPipelinePromise;
    }


    let warmedAt = -Infinity;
    let warmedGeneration = -1;
    let warmedAccount = -1;
    function prewarmSendPipeline() {
        if (disposed || import.meta.server) return;
        const generation = getWorkspaceGeneration();
        if (generation === warmedGeneration && warmedAccount === accountRevision &&
            performance.now() - warmedAt < 60_000) return;
        warmedGeneration = generation;
        warmedAccount = accountRevision;
        warmedAt = performance.now();
        // Intent only. A failed preload must leave the real send free to retry.
        void Promise.allSettled([
            ensureTurnPipeline(),
            import('~/utils/chat/useAi-internal/foregroundStream'),
            import('~/core/auth/openrouter-build'),
            import('~/db/project-workspace'),
            resolveChatLimits(getActiveWorkspaceId() ?? 'local'),
            !options.forceForeground && backgroundStreamingAllowed.value && getBackgroundClientToolCapability(),
        ]);
    }

    // END sendMessage

    /** Retry the latest turn, reusing a valid saved provider request when available. */
    async function retryMessage(messageId: string, modelOverride?: string) {
        if (disposed || loading.value || activeRequestId.value)
            return { status: 'rejected' as const, reason: disposed ? 'unavailable' as const : 'busy' as const };
        const threadId = threadIdRef.value;
        if (!threadId) return;
        const retryRevision = navigationRevision;
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const ownsRetry = () => !disposed && retryRevision === navigationRevision && threadIdRef.value === threadId
            && getDb() === db && getWorkspaceGeneration() === generation;
        const checkpoint = await db.chat_request_recoveries.get(threadId);
        const unavailable = { status: 'rejected', reason: 'unavailable' } as const;
        if (!ownsRetry()) return unavailable;
        if (checkpoint && [checkpoint.user_message_id, checkpoint.assistant_message_id].includes(messageId)) {
            const latest = await latestRetryUser(db, threadId);
            if (!ownsRetry() || latest?.id !== checkpoint.user_message_id) return unavailable;
            const discarded = await discardStaleRecovery(db, checkpoint);
            if (!ownsRetry()) return unavailable;
            if (!discarded) {
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- A durable checkpoint can be written by a newer client.
                if (checkpoint.version !== 1)
                    return { status: 'rejected' as const, reason: 'unavailable' as const,
                        error: 'This saved attempt uses an unsupported recovery version. Update the app or edit the draft to prepare a new request.' };
                return sendMessage({ ...checkpoint.input, model: modelOverride || checkpoint.input.model, retryRecoveryRequestId: checkpoint.request_id });
            }
        }
        const { retryMessageImpl } = await import('~/utils/chat/useAi-internal/retry');
        if (!ownsRetry()) return unavailable;
        return retryMessageImpl(
            {
                ownsView: ownsRetry,
                loading,
                threadIdRef,
                hooks,
                sendMessage,
                replaceCanonicalHistory,
                defaultModelId: DEFAULT_CHAT_MODEL,
            },
            messageId,
            modelOverride
        );
    }

    /**
     * Purpose:
     * Continues a partially generated assistant message.
     *
     * Behavior:
     * - Builds a continuation prompt from recent assistant output
     * - Streams new content into the existing assistant message
     *
     * Constraints:
     * - Requires an existing assistant message id
     */
    let activeContinuationScope: ChatRequestScope | null = null;
    function getContinuationScope(): ChatRequestScope | null { return activeContinuationScope; }
    async function continueMessage(messageId: string, modelOverride?: string) {
        if (disposed || loading.value || activeRequestId.value) return;
        const request = admitRequest('continue');
        const requestId = request.requestId;
        activeContinuationScope = request;
        const continuationGeneration = getWorkspaceGeneration();
        try {
            const [{ continueMessageImpl }, bg] = await Promise.all([
                import('~/utils/chat/useAi-internal/continue'),
                ensureBackgroundAttachment(),
            ]);
            if (isRequestCancelled(request) || getDb() !== request.originDb
                || getWorkspaceGeneration() !== continuationGeneration) return;
            await continueMessageImpl(
                {
                    request,
                    loading,
                    aborted,
                    abortController,
                    threadIdRef,
                    tailAssistant,
                    rawMessages,
                    messages,
                    streamId,
                    streamAcc,
                    streamState,
                    hooks,
                    cloudStorage: runtimeConfig.public.ssrAuthEnabled === true ? runtimeConfig.public.storage : undefined,
                    effectiveApiKey,
                    hasInstanceKey,
                    hasUserKey: computed(() => allowUserOverride.value && connected.value),
                    defaultModelId: DEFAULT_CHAT_MODEL,
                    getSystemPromptContent,
                    useAiSettings,
                    resolveChatLimits: (signal) => resolveChatLimits(request.workspaceId, signal),
                    resolveContextPolicy: async (selectedModelId, signal) => {
                        const preference = await useAiSettings().captureContextPreference();
                        const model = await useModelStore().resolveContextModel(selectedModelId, { signal });
                        if (!model.ok) throw new ChatContextAdmissionError(model);
                        return Object.freeze({ model: model.metadata, source: model.source,
                            userMaxContextTokens: preference.maxContextTokens });
                    },
                    catalogModel: (selectedModelId) => useModelStore().resolveKnownModel(selectedModelId).model,
                    backgroundStreamingAllowed:
                        backgroundStreamingAllowed.value,
                    workspaceId: request.workspaceId,
                    userId: request.originUserId!,
                    onBackgroundAdmissionUncertain: () => {
                        if (request.ownsView()) notifyBackgroundAdmissionUncertain();
                    },
                    beginBackgroundAdmission: (admissionId, assistantId) => {
                        backgroundJobMode.value = 'background';
                        const continuationScope = activeContinuationScope;
                        if (continuationScope?.requestId === requestId) {
                            continuationScope.backgroundAdmissionId =
                                admissionId;
                            continuationScope.assistantMessageId =
                                assistantId;
                        }
                    },
                    attachBackgroundJob: (params) => {
                        const ownsVisibleThread = request.ownsView();
                        if (ownsVisibleThread) {
                            backgroundJobId.value = params.jobId;
                            backgroundJobInfo.value = {
                                jobId: params.jobId,
                                threadId: params.threadId,
                                messageId: params.messageId,
                            };
                            return bg.attachBackgroundJobToUi({
                                ...params,
                                userId: request.originUserId!,
                                workspaceId: params.workspaceId,
                                canonicalHistory: true,
                                useSse: backgroundStreamingAllowed.value,
                                request,
                            });
                        }
                        return bg.ensureScopedBackgroundTracker({
                            ...params,
                            userId: request.originUserId!,
                            workspaceId: params.workspaceId,
                            canonicalHistory: true,
                            preferServerNotifications:
                                serverNotificationsEnabled.value,
                            useSse: false,
                        });
                    },
                    resetStream,
                },
                messageId,
                modelOverride
            );
        } finally {
            if (!request.finalization && request.attached.value)
                reportFinalization(
                    await finalizeRequest(request, {
                        outcome: request.cancelled ? 'aborted' : 'failed',
                        messageError: request.cancelled
                            ? 'stopped'
                            : 'stream_interrupted',
                    })
                );
            if (request.finalization) await request.finalization;
            const finalState = request.publicState.value;
            settleRequest(
                request,
                finalState.status === 'terminal'
                    ? finalState.result
                    : {
                          status: 'detached',
                          requestId,
                          reason: 'detached',
                          assistantMessageId: request.assistantMessageId,
                      }
            );
            const continuationScope = getContinuationScope();
            if (continuationScope?.requestId === requestId) {
                activeContinuationScope = null;
            }
        }
    }

    /**
     * Purpose:
     * Clears local chat state and tears down subscriptions.
     *
     * Behavior:
     * - Aborts active streams when safe
     * - Clears UI and raw message arrays
     * - Disposes hook listeners and background job subscriptions
     *
     * Constraints:
     * - In background mode, detaches without stopping the job
     */
    let disposed = false;

    function disposeHooks() {
        if (!cleanupFns.length) return;
        for (const dispose of cleanupFns.splice(0, cleanupFns.length)) {
            try {
                dispose();
            } catch {
                /* intentionally empty */
            }
        }
    }

    /** Release listeners/subscriptions without mutating conversation state. */
    function dispose() {
        if (disposed) return;
        disposed = true;
        workflowMessageScopes.clear();
        const keepTracking = Boolean(
            backgroundJobId.value ||
            backgroundJobMode.value !== 'none' ||
            (loading.value && abortController.value)
        );
        if (keepTracking) detached.value = true;
        if (visibleRequest.value) visibleRequest.value.attached.value = false;
        clearBackgroundJobSubscriptions({ keepTracking });
        disposeHooks();
    }

    /** Clear only in-memory conversation projections; durable rows are preserved. */
    function clearConversation(options: { persistence?: 'preserve' } = {}) {
        if (((options as { persistence?: unknown }).persistence ?? 'preserve') !== 'preserve') {
            throw new Error('Only persistence: "preserve" is supported');
        }
        rawMessages.value = [];
        messages.value = [];
        streamAcc.reset();
    }

    function setPendingPrompt(promptId: string | null | undefined) {
        pendingPromptIdRef.value = promptId || undefined;
    }

    /**
     * Rebind this instance to another thread without re-entering setup-only
     * composables (useToast/useHooks/useSessionContext).
     */
    let threadSwitchRevision = 0;
    async function switchThread(
        nextThreadId: string | undefined,
        switchOptions: {
            seedMessages?: ChatMessage[];
            pendingPromptId?: string | null;
            historyAlreadyLoaded?: boolean;
            /**
             * Called at most once, when the incoming history has replaced the
             * outgoing rows (before durable-job reattachment settles).
             */
            onHistoryReady?: () => void;
        } = {}
    ): Promise<void> {
        if (disposed) {
            throw new Error(
                'Cannot switchThread on a disposed useChat instance'
            );
        }

        const switchRevision = ++threadSwitchRevision;
        const switchDb = getDb();
        const switchGeneration = getWorkspaceGeneration();
        const switchAccount = accountRevision;
        const ownsSwitch = () => !disposed && switchRevision === threadSwitchRevision
            && switchDb === getDb() && switchGeneration === getWorkspaceGeneration() && switchAccount === accountRevision;
        const currentId = threadIdRef.value;
        if (nextThreadId && currentId && nextThreadId === currentId) {
            if (activeRequestScope) activeRequestScope.navigationPendingBeforeSave = false;
            if (switchOptions.pendingPromptId !== undefined) {
                setPendingPrompt(switchOptions.pendingPromptId);
            }
            return;
        }

        const preparing = activeRequestScope;
        if (preparing?.kind === 'send' && !preparing.userMessageId
            && !preparing.cancelled && !preparing.expectedProjectId && backgroundStreamingAllowed.value) {
            // Keep the originating controller alive until the atomic turn is
            // saved. Its request-scoped admission can then detach normally.
            const startingAccount = accountRevision;
            const startingWorkspace = getWorkspaceGeneration();
            preparing.navigationPendingBeforeSave = true;
            await new Promise<void>((resolve) => {
                let finished = false;
                let stop = () => {};
                const finish = () => { if (!finished) { finished = true; stop(); resolve(); } };
                stop = watch([preparing.phase, notificationUserId], () => {
                    if (preparing.userMessageId || preparing.phase.value === 'terminal'
                        || accountRevision !== startingAccount) finish();
                }, { flush: 'sync' });
                void preparing.settled.then(finish);
                if (preparing.userMessageId || preparing.phase.value === 'terminal'
                    || accountRevision !== startingAccount) finish();
            });
            if (!ownsSwitch()) return;
            preparing.navigationPendingBeforeSave = false;
            if (accountRevision !== startingAccount || getWorkspaceGeneration() !== startingWorkspace) return;
        }

        // Invalidate in-flight navigation-scoped work (e.g. reattachment)
        // before awaiting anything below.
        bumpNavigationRevision();

        const isBackgroundActive =
            backgroundStreamingAllowed.value &&
            (backgroundJobId.value || backgroundJobMode.value !== 'none');
        const isForegroundStreamActive =
            loading.value &&
            !backgroundJobId.value &&
            backgroundJobMode.value === 'none' &&
            Boolean(abortController.value);

        const canDetachAdmission = Boolean(activeRequestScope?.userMessageId
            && activeRequestScope.ownsDetachedAdmission?.());
        if (canDetachAdmission && activeRequestScope) {
            // The turn is already durable and has a captured request body.
            // Its remaining admission uses request-scoped ownership, not the
            // newly selected conversation's view or controls.
            activeRequestScope.detachAdmissionOnNavigation = true;
            activeRequestScope.attached.value = false;
            if (abortController.value === activeRequestScope.abortController)
                abortController.value = null;
            clearBackgroundJobSubscriptions({ keepTracking: true });
        } else if (isBackgroundActive) {
            // Background jobs are durable, so detach only their UI bindings.
            detached.value = true;
            if (visibleRequest.value)
                visibleRequest.value.attached.value = false;
            clearBackgroundJobSubscriptions({ keepTracking: true });
        } else if (isForegroundStreamActive) {
            // Abort and fully settle a foreground stream before changing the
            // reactive thread. Its streaming callbacks share these refs, so
            // swapping first could append an old response to the new chat.
            // Continuations own the shared controller the same way but have no
            // send-message scope; await their settlement too.
            const foregroundScope = activeRequestScope;
            const continuationScope = activeContinuationScope;
            try {
                if (foregroundScope) cancelRequest(foregroundScope);
                if (continuationScope) cancelRequest(continuationScope);
            } catch {
                /* intentionally empty */
            }
            if (foregroundScope) await foregroundScope.settled;
            if (continuationScope) await continuationScope.settled;
        } else if (abortController.value) {
            aborted.value = true;
            try {
                abortController.value.abort();
            } catch {
                /* intentionally empty */
            }
            streamAcc.finalize({ aborted: true });
            abortController.value = null;
            clearBackgroundJobSubscriptions({ keepTracking: false });
        } else {
            // An admission can still be awaiting a filter, file hydration, or
            // new-thread creation before it has an AbortController. Fence it
            // so it cannot resume into the newly selected thread. A setup-phase
            // continuation has no shared controller yet either; its ownership
            // checks stop it, but await settlement before swapping refs.
            if (activeRequestScope) activeRequestScope.cancelled = true;
            const continuationScope = activeContinuationScope;
            if (continuationScope) cancelRequest(continuationScope);
            if (continuationScope) await continuationScope.settled;
            clearBackgroundJobSubscriptions({ keepTracking: false });
        }

        if (!ownsSwitch()) return;
        threadIdRef.value = nextThreadId;
        if (switchOptions.pendingPromptId !== undefined) {
            setPendingPrompt(switchOptions.pendingPromptId);
        }
        historyLoadedFor.value =
            switchOptions.historyAlreadyLoaded && nextThreadId
                ? nextThreadId
                : null;
        backgroundJobId.value = null;
        backgroundJobMode.value = 'none';
        backgroundJobInfo.value = null;

        visibleRequest.value = null;
        if (!isForegroundStreamActive || canDetachAdmission) {
            activeRequestId.value = null;
            activeRequestScope = null;
        }
        aborted.value = false;
        streamId.value = undefined;
        tailAssistant.value = null;
        if (!isForegroundStreamActive || canDetachAdmission) streamAcc.reset();
        detached.value = false;

        if (switchOptions.seedMessages) {
            replaceCanonicalHistory(switchOptions.seedMessages);
        } else {
            clearConversation({ persistence: 'preserve' });
        }

        // Tell the view once the incoming rows have replaced the outgoing ones.
        // Reattachment and reconciliation below only update those rows in place.
        const onHistoryReady = switchOptions.onHistoryReady;
        let historyReadyNotified = false;
        const notifyHistoryReady = () => {
            if (historyReadyNotified || !ownsSwitch()) return;
            historyReadyNotified = true;
            onHistoryReady?.();
        };
        let stopHistoryReadyWatch: (() => void) | undefined;
        if (onHistoryReady) {
            if (!nextThreadId || historyLoadedFor.value === nextThreadId) notifyHistoryReady();
            else stopHistoryReadyWatch = watch(historyLoadedFor, (loadedFor) => {
                if (loadedFor === nextThreadId && threadIdRef.value === nextThreadId) notifyHistoryReady();
            }, { flush: 'sync' });
        }

        try {
            // A loaded seed skips the history reload, which is what reattaches
            // durable generations; reattach them as a new controller does.
            if (historyLoadedFor.value) await reattachBackgroundJobs();
            await ensureHistorySynced();
        } finally {
            stopHistoryReadyWatch?.();
        }
    }

    function clear() {
        const isBackgroundActive =
            backgroundStreamingAllowed.value &&
            (backgroundJobId.value || backgroundJobMode.value !== 'none');
        // Component disposal detaches the visible request before scope cleanup.
        // Its durable generation remains active after loading becomes false.
        const isForegroundStreamActive =
            Boolean(activeRequestScope && activeRequestScope.phase.value !== 'terminal') &&
            !backgroundJobId.value &&
            backgroundJobMode.value === 'none' &&
            Boolean(abortController.value);

        if (isBackgroundActive || isForegroundStreamActive) {
            logBgStream('clear-detach-active-stream', {
                threadId: threadIdRef.value || null,
                isBackgroundActive,
                isForegroundStreamActive,
                backgroundJobId: backgroundJobId.value,
                backgroundJobMode: backgroundJobMode.value,
                loading: loading.value,
            });
            detached.value = true;
            dispose();
            // Do NOT reset backgroundJobId, backgroundJobMode, or backgroundJobInfo
            // This allows reattachment or background processing to continue.
            // Foreground streams are also detached here so they can finish when
            // users switch threads/routes mid-stream.
            return;
        }
        if (abortController.value) {
            // CRITICAL: Abort any active stream before clearing to prevent memory leaks
            aborted.value = true;
            try {
                abortController.value.abort();
            } catch (e) {
                if (import.meta.dev) {
                    console.warn(
                        '[useChat] abort controller cleanup failed',
                        errorDiagnostics(e)
                    );
                }
            }
            streamAcc.finalize({ aborted: true });
            abortController.value = null;
        }

        dispose();
        clearConversation({ persistence: 'preserve' });
        logBgStream('clear-full-reset', {
            threadId: threadIdRef.value || null,
        });
    }

    // Recovery reads browser-local storage. Direct chat routes also create this
    // controller during SSR, where IndexedDB is unavailable.
    let attachRecoveryPromise: Promise<void> | null = null;
    if (typeof window !== 'undefined') {
        // A preview mounts before the pane finishes its full database read.
        // Share only its pending flag, never the display rows. Keep the normal
        // filtered recovery reads for pending, failed and plugin-filtered loads.
        const recoverOnAttach = async () => {
            if (options.openingPending) {
                const revision = navigationRevision;
                const generation = getWorkspaceGeneration();
                const pending = await options.openingPending.catch(() => undefined);
                if (disposed || navigationRevision !== revision || getWorkspaceGeneration() !== generation ||
                    threadIdRef.value !== initialThreadId) return;
                if (pending === false && !hooks.hasFilter('db.messages.byThread:filter:output')) return;
            }
            void reattachBackgroundJobs();
            // Seeded histories skip ensureHistorySynced; recover foreground
            // generations on attach (e.g. refresh mid-stream).
            if (threadIdRef.value) await reconcileForegroundGenerations();
        };
        if (threadIdRef.value) {
            attachRecoveryPromise = recoverOnAttach()
                .catch((error) => {
                    if (import.meta.dev) {
                        console.warn('[useChat] attach-time recovery failed', errorDiagnostics(error));
                    }
                })
                .finally(() => {
                    attachRecoveryPromise = null;
                });
        } else {
            void reattachBackgroundJobs();
        }
    }

    let stoppingJobId: string | undefined;
    const clearStopNotice = () => {
        if (stoppingJobId) toast.remove(`background-stop:${stoppingJobId}`);
        stoppingJobId = undefined;
    };
    watch(backgroundJobId, jobId => { if (jobId !== stoppingJobId) clearStopNotice(); });
    if (getCurrentScope()) {
        onScopeDispose(() => {
            clearStopNotice();
            clear();
        });
    }

    /**
     * Purpose:
     * Aborts any active streaming request and finalizes state.
     *
     * Behavior:
     * - Aborts foreground streams or background jobs
     * - Marks partial messages as stopped
     * - Emits abort error telemetry when configured
     *
     * Constraints:
     * - No-op if no active stream is present
     */
    function notifyBackgroundAdmissionUncertain(): void {
        toast.add({
            title: 'Still working',
            description: 'Your reply may take a little longer. Please wait before sending again.',
            color: 'warning',
            duration: 8000,
        });
    }

    const backgroundStopsInFlight = new Set<string>();

    /**
     * Projects a confirmed stop into UI and durable state. Only call after the
     * server confirmed the job was aborted. Shared UI
     * state is only touched while the stopped job/admission still owns the
     * visible view, so a late confirmation cannot abort a newer request.
     */
    async function markBackgroundStopped(
        request: ChatRequestScope | undefined
    ): Promise<void> {
        if (!request) return;
        if (request.ownsView()) {
            request.message = request.assistantMessageId
                ? (resolveUiMessage(request.assistantMessageId) ??
                  request.message)
                : request.message;
            aborted.value = true;
        }
        cancelRequest(request);
        reportFinalization(
            await finalizeRequest(request, {
                outcome: 'aborted',
                messageError: 'stopped',
                persistence: 'canonical',
            })
        );
    }

    async function confirmBackgroundStop(
        jobId: string,
        info: { messageId?: string } | null
    ): Promise<void> {
        if (backgroundStopsInFlight.has(jobId)) return;
        backgroundStopsInFlight.add(jobId);
        const request = backgroundRequestScopes.get(jobId);
        logBgStream('abort-background-request', {
            jobId,
            messageId: info?.messageId ?? null,
        });
        try {
            const { abortBackgroundJob, pollJobStatus } = await import('../../utils/chat/openrouterStream');
            const outcome = { stopping: false };
            const aborted = await abortBackgroundJob(jobId, (state) => {
                outcome.stopping = state === 'cancel_requested';
                logBgStream('abort-background-outcome', { jobId, state });
            });
            if (aborted) {
                logBgStream('abort-background-confirmed', { jobId });
                await markBackgroundStopped(request);
                return;
            }
            if (outcome.stopping) {
                if (backgroundJobId.value === jobId && stoppingJobId !== jobId) {
                    stoppingJobId = jobId;
                    toast.add({ id: `background-stop:${jobId}`, title: 'Stopping response…', color: 'info', duration: 0 });
                }
                return; // The attached tracker receives the saved terminal snapshot.
            }
            // The server did not confirm cancellation. Never label the row
            // stopped without evidence: reconcile the actual terminal state.
            const status = await pollJobStatus(jobId).catch(() => null);
            if (status && status.status !== 'streaming') {
                logBgStream('abort-background-already-terminal', {
                    jobId,
                    status: status.status,
                });
                return;
            }
            logBgStream('abort-background-unconfirmed', { jobId });
            toast.add({
                title: 'Stop not confirmed',
                description:
                    'The server did not confirm cancellation. The response may still be running.',
                color: 'warning',
                duration: 4000,
            });
        } catch (error) {
            logBgStream('abort-background-request-failed', {
                jobId,
                error: error instanceof Error ? error.message : String(error),
            });
            toast.add({
                title: 'Stop request failed',
                description:
                    'Could not reach the server to confirm cancellation. The response may still be running.',
                color: 'warning',
                duration: 4000,
            });
        } finally {
            backgroundStopsInFlight.delete(jobId);
        }
    }

    async function confirmAdmissionStop(admissionId: string): Promise<boolean> {
        if (backgroundStopsInFlight.has(admissionId)) return false;
        backgroundStopsInFlight.add(admissionId);
        const scope =
            activeRequestScope?.backgroundAdmissionId === admissionId
                ? activeRequestScope
                : null;
        const continuation =
            activeContinuationScope?.backgroundAdmissionId === admissionId
                ? activeContinuationScope
                : null;
        const messageId =
            scope?.assistantMessageId ?? continuation?.assistantMessageId;
        logBgStream('abort-admission-request', {
            admissionId,
            messageId: messageId ?? null,
        });
        // Cancel our own in-flight admission request immediately; the server
        // request below ensures a job that committed anyway gets cancelled.
        try {
            const request = scope ?? continuation;
            if (request) cancelRequest(request);
        } catch {
            /* intentionally empty */
        }
        try {
            const { abortBackgroundAdmission } = await import('../../utils/chat/openrouterStream');
            const result = await abortBackgroundAdmission(admissionId, scope?.workspaceId ?? continuation?.workspaceId);
            if (result.aborted && (!result.state || result.state === 'aborted')) {
                await markBackgroundStopped(scope ?? continuation ?? undefined);
                logBgStream('abort-admission-confirmed', {
                    admissionId,
                    aborted: result.aborted,
                    pending: result.pending,
                    jobId: result.jobId ?? null,
                });
                return true;
            }
            if (result.pending || result.state === 'cancel_requested') {
                logBgStream('abort-admission-requested', { admissionId, state: result.state, jobId: result.jobId });
                toast.add({
                    title: 'Stop requested',
                    description: 'Cancellation was recorded. The server has not confirmed that execution stopped.',
                    color: 'warning',
                    duration: 4000,
                });
                // Keep canonical history authoritative; a pending marker alone
                // must not finalize the assistant row as aborted.
                return false;
            }
            logBgStream('abort-admission-unconfirmed', { admissionId, state: result.state });
            toast.add({
                title: 'Stop not confirmed',
                description:
                    'The server did not confirm cancellation. The response may still be running.',
                color: 'warning',
                duration: 4000,
            });
        } catch (error) {
            logBgStream('abort-admission-request-failed', {
                admissionId,
                error: error instanceof Error ? error.message : String(error),
            });
            toast.add({
                title: 'Stop request failed',
                description:
                    'Could not reach the server to confirm cancellation. The response may still be running.',
                color: 'warning',
                duration: 4000,
            });
        } finally {
            backgroundStopsInFlight.delete(admissionId);
        }
        return false;
    }

    function abortChat() {
        if (backgroundJobId.value) {
            // Confirmation-first: the row is only marked stopped after the
            // server acknowledges cancellation.
            void confirmBackgroundStop(
                backgroundJobId.value,
                backgroundJobInfo.value
            );
            return;
        }
        const pendingAdmissionId =
            activeRequestScope?.backgroundAdmissionId ??
            activeContinuationScope?.backgroundAdmissionId;
        if (backgroundJobMode.value === 'background' && pendingAdmissionId) {
            const request = activeRequestScope ?? activeContinuationScope;
            if (request && !request.stopConfirmation)
                request.stopConfirmation =
                    confirmAdmissionStop(pendingAdmissionId);
            return;
        }

        const requestScope =
            activeRequestScope ??
            activeContinuationScope ??
            visibleRequest.value;
        if (!loading.value || !requestScope) {
            logBgStream('abort-ignored-no-active-foreground', {
                loading: loading.value,
                hasAbortController: Boolean(abortController.value),
                threadId: threadIdRef.value || null,
            });
            return;
        }
        logBgStream('abort-foreground-stream', {
            threadId: threadIdRef.value || null,
            streamId: streamId.value || null,
        });
        aborted.value = true;
        try {
            cancelRequest(requestScope);
        } catch {
            /* intentionally empty */
        }
        requestScope.accumulator.finalize({ aborted: true });
        if (tailAssistant.value?.pending) {
            tailAssistant.value.pending = false;
            triggerRef(tailAssistant);
        }
        try {
            const showAbort =
                typeof appConfig.errors === 'object' &&
                appConfig.errors.showAbortInfo === true;
            reportError(
                err('ERR_STREAM_ABORTED', 'Generation aborted', {
                    severity: 'info',
                    tags: {
                        domain: 'chat',
                        threadId: threadIdRef.value || '',
                        streamId: streamId.value || '',
                        stage: 'abort',
                    },
                }),
                { code: 'ERR_STREAM_ABORTED', toast: showAbort }
            );
        } catch {
            /* intentionally empty */
        }
    }

    return {
        messages,
        rawMessages,
        sendMessage,
        send: sendMessage,
        prewarmSendPipeline,
        retryMessage,
        continueMessage,
        loading,
        requestState,
        backgroundJobId,
        backgroundJobMode,
        threadId: threadIdRef,
        streamId,
        resetStream,
        streamState,
        tailAssistant,
        flushTailAssistant,
        applyLocalEdit,
        replaceCanonicalHistory,
        ensureHistorySynced: async () => {
            // Mount also requests a sync. A seeded preview is already doing
            // this reconciliation; only this initial owner can join it.
            if (options.openingPending && attachRecoveryPromise && navigationRevision === 0 &&
                threadIdRef.value === initialThreadId && historyLoadedFor.value === initialThreadId) {
                return attachRecoveryPromise;
            }
            await ensureHistorySynced();
            if (attachRecoveryPromise) await attachRecoveryPromise;
        },
        abort: abortChat,
        clear,
        clearConversation,
        dispose,
        switchThread,
        setPendingPrompt,
    };
}
