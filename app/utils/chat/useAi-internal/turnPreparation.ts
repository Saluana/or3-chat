import { filterTurnCatalog } from '~/core/hooks/workspace-actions';
import { workspaceFilesAvailable } from '~/utils/chat/workspace-access';
import { getFileMentionPreparer } from '~/utils/chat/mention-filter-identity';
import { collectMentions } from '~/utils/chat/mention-references';
import { prepareUploadHints } from '~/utils/chat/upload-hints';
import { mediaAttachmentPlan, retryMediaFiles } from '~/utils/or-media/composer';
import { hasMediaGeneration } from '~~/shared/or-media/types';
import { maxChatModelImages } from '~~/shared/chat/attachment-limits';
import type { Ref } from 'vue';
import type { useToast } from '#imports';
import type { TypedHookEngine } from '~/core/hooks/typed-hooks';
import { consumeChatSendHandled, isChatSendHandled } from '~/utils/chat/send-interception';
import type { ExtendedSendMessageParams } from '~~/types/chat-internal';
import type { ChatMessage, ContentPart, SendMessageParams, SendResult, ToolDefinition } from '~/utils/chat/types';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import type { prepareLossyRequest, confirmLossyRequest } from '~/utils/chat/lossy-request';
import { getDb, getWorkspaceGeneration } from '~/db/client';
import { getThreadSystemPrompt } from '~/db/threads';
import { newId } from '~/db/util';
import { serializeFileHashes } from '~/db/files-util';
import { normalizeFileUrl } from './files';
import { parseHashes, mergeAssistantFileHashes } from '~/utils/files/attachments';
import { resolveThreadProjection, requestHistoryFingerprint } from '~/utils/chat/compaction/history';
import { recoveryInputFingerprint, discardStaleRecovery, type NativeSendMessageParams } from '~/utils/chat/native-recovery';
import { isReadOnlyTool } from '~~/shared/chat/tool-policy';
import { projectProviderHistory, requestHistoryRows } from '~/utils/chat/transcript';
import { waitForTranscriptToolResultSync } from '~/utils/chat/tool-result-sync';
import { buildParts, shouldKeepAssistantMessage, getChatModalities } from '~/utils/chat/messages';
import { prepareOpenRouterRequest, getBackgroundClientToolCapability } from '~/utils/chat/openrouterStream';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { CHAT_CONFIGURATION_CHANGED, hasConnectorGrant, readChatToolPreferences, readChatToolPreferenceSnapshot } from '~/utils/chat/tool-preferences';
import { placeHistoryTools } from '~/utils/chat/history-placement';
import { inferMimeFromUrl } from '~/utils/chat/files';
import { acceptsAudioInput, acceptsVideoInput, acceptsImageInput, unsupportedImageInputMessage } from '~/utils/modelCatalog';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { loadNavigationCode } from '~/utils/navigation-load';
import { captureTurnReads, readTurnInput } from './turnReads';
import { startToolDecision } from '~/utils/chat/tool-routing';
import { toolsWithToolRouting } from '~~/shared/chat/tool-routing';
import { missingConnectorKeys, withDefaultDraftConnectorGrants } from '~/composables/connectors/useConnectors';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import { useModelStore } from '~/composables/chat/useModelStore';
import { LAST_MODEL_KEY, resolveChatDefault } from '~/utils/chat/default-model';
import { getCachedWorkspaceModels } from '~/composables/chat/useWorkspaceModels';
import { DEFAULT_PROMPT_SELECTION } from '~/utils/chat/prompt-utils';
import { selectFirstMessagePrompt } from '~/utils/chat/prompt-routing';
import { presentError } from '~~/shared/errors';
import { ChatContextAdmissionError, type ContextRequestPolicy } from '~~/shared/chat/context-budget';
import { resolveReasoningConfig } from '~~/shared/openrouter/reasoning';
import { openRouterToolCapability, resolveOpenRouterLegacySelection } from '~~/shared/openrouter/selection';
import { isOpenAiModel } from '~~/shared/openai/models';
import type { ChatSendPreparation } from '~~/shared/hooks/hook-domain-types';
import { delegationPreparationFilters, hasUnsafeDelegationFilter, placeServerModelSearch } from './delegationPolicy';
import { filterTurnTools } from '~/utils/chat/turn-model';
import { buildSystemPromptMessage, buildOpenRouterMessagesForSend } from './messageBuild';
import type { ChatRequest } from './requestController';
import type { OpenRouterMessage } from './nativeExecutionTypes';
import type { createNativeRecovery } from './nativeRecovery';
import type { createChatViewProjection } from './viewProjection';

/** Captures and validates a native turn before any message is committed. */
export function createTurnPreparation(ports: {
    view: Pick<ReturnType<typeof createChatViewProjection>, 'messages' | 'rawMessages'> & {
        threadIdRef: Ref<string | undefined>;
        pendingPromptIdRef: Ref<string | undefined>;
        abortController: Ref<AbortController | null>;
    };
    options: { forceForeground?: boolean; excludedTools?: readonly string[]; toolDraftId?: () => string | undefined };
    hooks: TypedHookEngine;
    toast: ReturnType<typeof useToast>;
    defaultModel: string;
    connected: Readonly<Ref<boolean>>;
    allowUserOverride: Readonly<Ref<boolean>>;
    effectiveApiKey: Readonly<Ref<string | null>>;
    hasInstanceKey: Readonly<Ref<boolean>>;
    guestAccessEnabled: Readonly<Ref<boolean>>;
    backgroundStreamingAllowed: Readonly<Ref<boolean>>;
    ssrAuthEnabled: () => boolean;
    cloudStorage?: import('../attachment-identity').AttachmentStorage;
    startLogin: () => void;
    taskPrompt: () => unknown;
    enforceClientLimits: (isNewThread: boolean, countThreads: (limit: number) => Promise<number>) => Promise<boolean>;
    recoverNativeTurn: ReturnType<typeof createNativeRecovery>;
    flushForSend: () => void;
}) {
    const { messages, rawMessages, threadIdRef, pendingPromptIdRef, abortController } = ports.view;
    const { options, hooks, toast, connected, allowUserOverride, effectiveApiKey, hasInstanceKey,
        guestAccessEnabled, backgroundStreamingAllowed, enforceClientLimits, recoverNativeTurn } = ports;
    const isRequestCancelled = (scope: ChatRequest): boolean => scope.cancelled;
    const early = (result: SendResult) => ({ done: true as const, result });
    return async function prepareTurn(requestScope: ChatRequest, contentOrParams: string | (SendMessageParams & { content: string }),
        maybeParams?: SendMessageParams) {
        const requestId = requestScope.requestId;
        const aborted = () => early({ status: 'aborted', requestId, reason: 'aborted' });
        const unavailable = (error: string) => early({ status: 'rejected', requestId, reason: 'unavailable', error });
        requestScope.diagnosticCheckpoint = 'prepare_conversation';
        requestScope.diagnosticStep = 'capture_draft';
        let content: string;
        let sendMessagesParams: NativeSendMessageParams;

        if (typeof contentOrParams === 'string') {
            content = contentOrParams;
            sendMessagesParams = maybeParams || {
                files: [],
                model: requestScope.threadId ? ports.defaultModel : undefined,
                file_hashes: [],
                online: false,
                context_hashes: [],
            };
        } else {
            content = contentOrParams.content;
            sendMessagesParams = contentOrParams;
        }

        // Detach user selections before any plugin/catalog/media await.
        sendMessagesParams = { ...sendMessagesParams,
            files: sendMessagesParams.files?.map((file) => ({ ...file })),
            file_hashes: sendMessagesParams.file_hashes?.slice(),
            context_hashes: sendMessagesParams.context_hashes?.slice(),
            extraTextParts: sendMessagesParams.extraTextParts?.slice(),
            historyOverride: sendMessagesParams.historyOverride ? structuredClone(sendMessagesParams.historyOverride) : undefined,
            editorDoc: sendMessagesParams.editorDoc ? structuredClone(sendMessagesParams.editorDoc) : undefined,
        };
        const workspaceGeneration = getWorkspaceGeneration();
        const toolDraftId = options.toolDraftId?.();
        const newPromptSelection = pendingPromptIdRef.value || DEFAULT_PROMPT_SELECTION;
        const taskPrompt = ports.taskPrompt();
        const preparationHookNames = delegationPreparationFilters;
        const ownsFilterChain = hooks.captureFilterChain(preparationHookNames);
        let hadPreparationAction = typeof hooks.hasAction === 'function' && Boolean(hooks.hasAction('ai.chat.send:action:before'));
        let hadPreparationFilter = typeof hooks.hasFilter === 'function' && preparationHookNames.some(name => hasUnsafeDelegationFilter(hooks, name));
        const recordPreparationFilter = (name: typeof preparationHookNames[number]) => {
            hadPreparationFilter ||= typeof hooks.hasFilter === 'function' && hasUnsafeDelegationFilter(hooks, name);
        };
        const preparationErrors = preparationHookNames.map((name) => hooks._diagnostics.errors[name] ?? 0);
        const preparationController = requestScope.abortController ??= new AbortController();
        abortController.value = preparationController;
        const preparationSignal = preparationController.signal;
        const ownsPreparation = () => !isRequestCancelled(requestScope) && !preparationSignal.aborted
            && requestScope.ownsView() && getDb() === requestScope.originDb
            && getWorkspaceGeneration() === workspaceGeneration;
        requestScope.diagnosticStep = 'read_workspace';
        const aiSettings = useAiSettings();
        const { resolveChatProject, readProjectWorkspace, moveChatToProject } = await loadNavigationCode(() => import('~/db/project-workspace'), ownsPreparation);
        if (!ownsPreparation()) return aborted();
        const read = <T>(query: () => Promise<T>) =>
            readTurnInput(requestScope.originDb, ownsPreparation, query);
        const reads = captureTurnReads();
        const waits = { externalWait: false };
        const markExternalWait = () => { waits.externalWait = true; };
        const initialThreadId = requestScope.threadId;
        const [initialProjectId, capturedPreference, recovery] = await Promise.all([
            initialThreadId ? read(() => resolveChatProject(requestScope.originDb, initialThreadId)) : null,
            aiSettings.captureContextPreference(),
            initialThreadId && !sendMessagesParams.historyOverride
                ? read(() => requestScope.originDb.chat_request_recoveries.get(initialThreadId)) : undefined,
        ]);
        if (!ownsPreparation()) return aborted();
        requestScope.expectedProjectId = initialProjectId;
        // Project intake is tied to the active pane. A pending navigation must
        // not allow that intake to write after the pane has changed.
        if (initialProjectId && requestScope.navigationPendingBeforeSave) {
            requestScope.cancelled = true;
            preparationController.abort();
            return aborted();
        }
        let projectAttachmentScope: WorkspaceOperationScope | undefined;
        let projectExtractionScope: WorkspaceOperationScope | undefined;
        if (requestScope.threadId && initialProjectId) {
            const { captureProjectOperation } = await import('~/utils/projects/context');
            // Capture the owner before any asynchronous preparation/dispatch.
            // Source extraction may outlive the stream, so it has its own signal.
            projectAttachmentScope = captureProjectOperation(preparationSignal, requestScope.threadId);
            projectExtractionScope = captureProjectOperation(undefined, requestScope.threadId);
            const scope = projectAttachmentScope;
            if (scope.writable && !(await scope.db.threads.get(requestScope.threadId))?.project_id)
                await moveChatToProject(scope, requestScope.threadId, initialProjectId, { family: false });
        }
        const projectState = initialProjectId ? await readProjectWorkspace(requestScope.originDb, initialProjectId) : undefined;
        if (!ownsPreparation()) return aborted();
        const settings = aiSettings.settings.value;
        const masterPrompt = settings.masterSystemPrompt;
        const modelStore = useModelStore();
        const hasOpenRouterKey = (allowUserOverride.value && connected.value) || Boolean(effectiveApiKey.value) || hasInstanceKey.value;
        let fallbackModel: string | undefined;
        if (!requestScope.threadId && !sendMessagesParams.model) {
            let lastSelected: string | null = null;
            try { lastSelected = localStorage.getItem(LAST_MODEL_KEY); } catch { /* Storage may be disabled. */ }
            const choice = resolveChatDefault({
                settings, policy: getCachedWorkspaceModels(), store: modelStore,
                lastSelected, recommended: ports.defaultModel,
                isConnected: id => isOpenAiModel(id) || hasOpenRouterKey,
            });
            if (!choice.id) return unavailable('Choose an available model in chat settings before sending.');
            sendMessagesParams.model = choice.id;
            if (choice.fellBackFromFixed) fallbackModel = choice.id;
        }

        // OpenAI models use the server's OpenAI credential, which the stream route checks.
        const hasKey = isOpenAiModel(sendMessagesParams.model || projectState?.settings.default_model || ports.defaultModel)
            || hasOpenRouterKey;
        if (!hasKey) {
            if (allowUserOverride.value && guestAccessEnabled.value) {
                // Guest access enabled - trigger OpenRouter login
                void ports.startLogin();
            } else if (!allowUserOverride.value) {
                toast.add({
                    title: 'Instance key required',
                    description:
                        'This deployment requires a managed OpenRouter key. Contact your administrator.',
                    color: 'warning',
                    duration: 4000,
                });
            } else if (ports.ssrAuthEnabled()) {
                // SSR mode: user must authenticate via the auth provider first
                toast.add({
                    title: 'Sign in required',
                    description: 'Please sign in to continue chatting.',
                    color: 'info',
                    duration: 4000,
                });
            } else {
                // Static/local mode: there is no "sign in" — the user just
                // needs an OpenRouter key. The chat input already shows
                // connect/paste actions; this is only a backstop.
                toast.add({
                    title: 'Connect to OpenRouter',
                    description: 'Add an OpenRouter API key to start chatting.',
                    color: 'info',
                    duration: 4000,
                });
            }
            return early({
                status: 'rejected',
                requestId,
                reason: 'missing_credentials',
            });
        }

        const checkConnectorKeys = (preferences: Awaited<ReturnType<typeof readChatToolPreferences>>) => {
            const missing = missingConnectorKeys(preferences);
            if (missing.length) return early({ status: 'rejected', requestId, reason: 'missing_credentials',
                error: missing.map(connector => connector.message).join(' ') });
        };
        // Reuse the already filtered native payload, never request/delegation hooks.
        const requiredRecoveryId = sendMessagesParams.retryRecoveryRequestId;
        if (requestScope.threadId && !sendMessagesParams.historyOverride) {
            if (recovery && (!requiredRecoveryId || recovery.request_id === requiredRecoveryId)
                && recovery.input_fingerprint === await recoveryInputFingerprint(content, sendMessagesParams)
                && !await discardStaleRecovery(requestScope.originDb, recovery)) {
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- A durable checkpoint can be written by a newer client.
                if (recovery.version !== 1)
                    return unavailable('This saved attempt uses an unsupported recovery version. Update the app or edit the draft to prepare a new request.');
                if (sendMessagesParams.inspectLossyRequest || sendMessagesParams.lossyConfirmation)
                    return unavailable('This saved attempt has a final payload. Retry it with another model or reply allowance, or edit the draft for a new request.');
                const preferences = await readChatToolPreferences(requestScope.originDb, requestScope.threadId);
                if (!ownsPreparation()) return aborted();
                const missingBeforeRecovery = checkConnectorKeys(preferences);
                if (missingBeforeRecovery) return missingBeforeRecovery;
                return early(await recoverNativeTurn(requestScope, recovery, sendMessagesParams));
            }
        }

        if (requiredRecoveryId)
            return unavailable('The saved attempt changed. Retry the latest turn again.');

        // Extract extra text parts early so we can account for them in validation.
        // Large pastes (>600 words) are captured into extraTextParts while the
        // editor text field (content) is left empty — the send button and model
        // must still accept the message.
        const earlyExtraTextParts: string[] = Array.isArray(
            sendMessagesParams.extraTextParts
        )
            ? sendMessagesParams.extraTextParts.filter(
                  (t): t is string => typeof t === 'string' && t.trim() !== ''
              )
            : [];

        recordPreparationFilter('ui.chat.message:filter:outgoing');
        requestScope.diagnosticStep = 'filter_input';
        const outgoing = await hooks.applyFilters(
            'ui.chat.message:filter:outgoing',
            content
        );

        if (
            (!outgoing ||
                typeof outgoing !== 'string' ||
                outgoing.trim() === '') &&
            earlyExtraTextParts.length === 0
        ) {
            toast.add({
                title: 'Message blocked',
                description: 'Your message was filtered out.',
                duration: 3000,
            });
            return early({ status: 'rejected', requestId, reason: 'filtered' });
        }

        // Navigation can happen while an async outgoing filter is running. Do
        // not let that older admission create messages in the newly selected
        // thread after it resumes.
        if (
            isRequestCancelled(requestScope) ||
            (requestScope.threadId &&
                threadIdRef.value !== requestScope.threadId)
        ) {
            return aborted();
        }

        const preparationThreadId = requestScope.threadId;
        const localReads = !initialProjectId && !hadPreparationFilter
            && !hooks.hasFilter('db.kv.getByName:filter:output') && !hooks.hasFilter('db.threads.getSystemPrompt:filter:output');
        const readPreferences = () => readChatToolPreferenceSnapshot(requestScope.originDb, preparationThreadId, toolDraftId);
        requestScope.diagnosticStep = 'read_context';
        const [canSend, historyRead, promptRead, preferenceRead] = await Promise.all([
            enforceClientLimits(!preparationThreadId, limit => read(() =>
                requestScope.originDb.threads.orderBy('id').filter(thread => thread.deleted !== true).limit(limit).count(),
            )),
            preparationThreadId && localReads
                ? read(() => resolveThreadProjection(preparationThreadId, requestScope.originDb))
                    .then(projection => ({ projection }), (error: unknown) => ({ error })) : undefined,
            localReads && !capturedPreference.experimentalPromptSelection
                ? buildSystemPromptMessage({ threadId: preparationThreadId, promptSelection: newPromptSelection,
                    activePromptContent: taskPrompt, masterPrompt }) : undefined,
            localReads ? readPreferences() : undefined,
        ]);
        if (!ownsPreparation()) return aborted();
        if (!canSend)
            return early({ status: 'rejected', requestId, reason: 'client_limit' });

        // Reserve the actual new-thread ID, reused by the existing creator
        // after admission. No assistant IDs or saved-row hooks run here.
        // Blank panes use either undefined or the empty string. Neither is a
        // durable thread identity for preparation or the atomic first write.
        const admissionThreadId = preparationThreadId || newId();

        ports.flushForSend();

        // A retry already carries the original message's ordered hashes. The
        // superseded assistant's generated files are not inputs to that message.
        const prevAssistantRaw = sendMessagesParams.retryReplacement ? undefined : [...rawMessages.value]
            .reverse()
            .find((m) => m.role === 'assistant');
        const prevAssistant = prevAssistantRaw
            ? messages.value.find((m) => m.id === prevAssistantRaw.id)
            : null;
        const assistantHashes = prevAssistantRaw?.file_hashes
            ? parseHashes(prevAssistantRaw.file_hashes)
            : [];

        requestScope.accumulator.reset();
        let { files, model, file_hashes } = sendMessagesParams;
        model ||= projectState?.settings.default_model ?? undefined;
        const {
            extraTextParts,
            online,
            modelVariant,
            thinking,
            reasoningEffort,
            context_hashes,
        } = sendMessagesParams;
        const extendedParams = sendMessagesParams as ExtendedSendMessageParams;
        if (
            (!files || files.length === 0) &&
            Array.isArray(extendedParams.images)
        ) {
            files = extendedParams.images
                .map((img) => {
                    const url = typeof img === 'string' ? img : img.url;
                    if (!url) return null;
                    const provided =
                        typeof img === 'object' ? img.type : undefined;
                    const type =
                        inferMimeFromUrl(url, provided) ||
                        provided ||
                        'application/octet-stream';
                    return { type, url };
                })
                .filter(
                    (
                        f
                    ): f is {
                        type: string;
                        url: string;
                    } => Boolean(f && f.url && f.type)
                );
        }
        if (!model) model = ports.defaultModel;
        const selection = resolveOpenRouterLegacySelection({ model, thinking, online, modelVariant });
        const requestedThinking = selection.thinking;
        model = selection.requestModel;

        file_hashes = mergeAssistantFileHashes(assistantHashes, file_hashes);

        // Verify files exist (no Base64 conversion - that happens in buildOpenRouterMessages)
        requestScope.diagnosticStep = 'prepare_files';
        const hydratedFiles = await Promise.all(
            Array.isArray(files) ? files.map(normalizeFileUrl) : []
        );
        if (isRequestCancelled(requestScope) || threadIdRef.value !== preparationThreadId) {
            return aborted();
        }

        const parts: ContentPart[] = buildParts(
            outgoing,
            hydratedFiles,
            extraTextParts
        );
        // Persist the full user-visible text so reloads and retries keep pasted
        // large-text blocks. The in-flight model input still uses `parts` so
        // image/file parts are preserved for this request.
        const persistedUserText = [outgoing, ...(extraTextParts ?? [])]
            .filter(
                (t): t is string => typeof t === 'string' && t.trim() !== ''
            )
            .join('\n\n');
        requestScope.diagnosticStep = 'read_history';
        let uploadHistory: import('~/db').Message[] = [];
        let canonicalHistory = sendMessagesParams.historyOverride ?? rawMessages.value.slice();
        let measuredUsage: unknown;
        let sourceFingerprint: string | undefined;
        let priorUserMessages: import('~/db').Message[] | undefined;
        let firstTurnCanSelectPrompt = !preparationThreadId && newPromptSelection === DEFAULT_PROMPT_SELECTION;
        if (preparationThreadId) {
            try {
                if (historyRead && 'error' in historyRead) throw historyRead.error;
                let projection = historyRead?.projection ?? await read(() => resolveThreadProjection(preparationThreadId, requestScope.originDb));
                uploadHistory = requestHistoryRows(projection.messages);
                const history = projectProviderHistory(uploadHistory);
                const reread = await waitForTranscriptToolResultSync(history, requestScope.originDb, preparationSignal);
                if (reread) {
                    markExternalWait();
                    if (!ownsPreparation()) return aborted();
                    projection = await read(() => resolveThreadProjection(preparationThreadId, requestScope.originDb));
                    uploadHistory = requestHistoryRows(projection.messages);
                }
                sourceFingerprint = requestHistoryFingerprint(projection);
                const segment = projection.segments.at(-1);
                // Use only this thread's raw rows, matching the routing query even on reference branches.
                if (capturedPreference.experimentalToolRouting)
                    priorUserMessages = segment?.rows.filter(row => row.role === 'user' && !row.deleted);
                firstTurnCanSelectPrompt = !!segment && !segment.rows.length && !segment.thread.parent_thread_id
                    && !segment.thread.forked && (!segment.thread.system_prompt_id || segment.thread.system_prompt_id === DEFAULT_PROMPT_SELECTION);
                for (let i = projection.messages.length - 1; i >= 0; i--) {
                    const row = projection.messages[i]!;
                    if (row.role !== 'assistant') continue;
                    if (row.data && typeof row.data === 'object' && !Array.isArray(row.data)) {
                        const usage = (row.data as Record<string, unknown>).usage;
                        if (usage) { measuredUsage = usage; break; }
                    }
                }
                if (sendMessagesParams.retryExcludedMessageIds) {
                    const excluded = new Set(sendMessagesParams.retryExcludedMessageIds);
                    if ([...excluded].some((id) => !projection.messages.some((row) => row.id === id && row.thread_id === preparationThreadId))) {
                        return early({ status: 'rejected', requestId, reason: 'unavailable' });
                    }
                    canonicalHistory = projectProviderHistory(uploadHistory.filter(row => !excluded.has(row.id)));
                } else if (!sendMessagesParams.historyOverride) canonicalHistory = reread ? projectProviderHistory(uploadHistory) : history;
            } catch (error) {
                if (!ownsPreparation()) return aborted();
                toast.add({ title: 'Conversation unavailable', description: presentError(error).message, color: 'warning' });
                return early({ status: 'rejected', requestId, reason: 'unavailable' });
            }
        }
        const startedAt = Date.now();
        requestScope.diagnosticCheckpoint = 'check_model';
        recordPreparationFilter('ai.chat.model:filter:select');
        requestScope.diagnosticStep = 'select_model';
        const modelId = await hooks.applyFilters('ai.chat.model:filter:select', model);
        const readiness = await modelStore.resolveContextModel(modelId, { signal: preparationSignal, onCatalogWait: markExternalWait });
        if (!readiness.ok) throw new ChatContextAdmissionError(readiness);
        requestScope.diagnosticCheckpoint = 'prepare_model_request';
        requestScope.diagnosticStep = 'build_context';
        const budgetModelMeta = readiness.model;
        // Model filters can select a different model; its metadata must own
        // the reasoning options sent with the resulting request.
        const reasoning = requestedThinking
            ? resolveReasoningConfig({ model: budgetModelMeta, enabled: true, effort: reasoningEffort })
            : undefined;
        const imageInput = acceptsImageInput(budgetModelMeta);
        const videoInput = acceptsVideoInput(budgetModelMeta);
        const audioInput = acceptsAudioInput(budgetModelMeta);
        if (!audioInput && parts.some(part => part.type === 'file' && part.mediaType.startsWith('audio/'))) {
            return early({ status: 'rejected', requestId, reason: 'unsupported_input',
                error: `${budgetModelMeta.name} cannot listen to audio. Choose an audio-input model or remove the recording.` });
        }
        let projectMessages: { prefix: ChatMessage[]; current: ChatMessage[] } | undefined;
        if (requestScope.threadId && initialProjectId) {
            const { buildProjectContext, captureProjectOperation, splitProjectPromptContext } = await import('~/utils/projects/context');
            requestScope.projectContext = await buildProjectContext(
                captureProjectOperation(preparationSignal, requestScope.threadId), requestScope.threadId,
                persistedUserText, readiness.metadata.architecture?.input_modalities?.includes('image') === true,
                initialProjectId, 'turn', projectState);
            if (requestScope.projectContext) projectMessages = splitProjectPromptContext(requestScope.projectContext);
        }
        const contextPolicy: ContextRequestPolicy = Object.freeze({ model: readiness.metadata,
            userMaxContextTokens: capturedPreference.maxContextTokens, source: readiness.source,
            requestedCompletionTokens: sendMessagesParams.maxCompletionTokens, measuredUsage });
        let firstTurnPromptId: string | undefined;
        if (capturedPreference.experimentalPromptSelection && firstTurnCanSelectPrompt && persistedUserText
            && !sendMessagesParams.retryReplacement && !sendMessagesParams.historyOverride) {
            if (!ownsPreparation()) return aborted();
            try {
                const selection = preparationThreadId ? await getThreadSystemPrompt(preparationThreadId) : newPromptSelection;
                if (!selection || selection === DEFAULT_PROMPT_SELECTION) {
                    markExternalWait();
                    firstTurnPromptId = await selectFirstMessagePrompt({ request: persistedUserText, masterPrompt,
                        apiKey: effectiveApiKey.value, workspaceId: requestScope.workspaceId, preference: capturedPreference,
                        signal: preparationSignal, isCurrent: ownsPreparation });
                }
            } catch { /* An unavailable decision leaves the default selection in place. */ }
            if (!ownsPreparation()) return aborted();
        }
        const systemMessage = promptRead !== undefined ? promptRead : await buildSystemPromptMessage({ threadId: firstTurnPromptId ? undefined : preparationThreadId,
            promptSelection: firstTurnPromptId ?? newPromptSelection, activePromptContent: taskPrompt,
            masterPrompt });
        const candidateUser: ChatMessage = { role: 'user', content: parts,
            file_hashes: file_hashes.length ? serializeFileHashes(file_hashes) : undefined };
        const messagesWithSystemRaw = [...(projectMessages?.prefix ?? []), ...canonicalHistory,
            ...(projectMessages?.current ?? []), candidateUser];
        if (systemMessage) messagesWithSystemRaw.unshift(systemMessage);
        recordPreparationFilter('ai.chat.messages:filter:input');
        const effectiveMessages = await hooks.applyFilters('ai.chat.messages:filter:input', messagesWithSystemRaw);
        const sanitizedEffectiveMessages = (Array.isArray(effectiveMessages) ? effectiveMessages : []).filter(shouldKeepAssistantMessage);
        const readOnlyRetry = sendMessagesParams.retryReadOnly === true;
        const modalities = getChatModalities(readiness.metadata);
        const toolRegistry = useToolRegistry();
        const modelSupportsTools = openRouterToolCapability(budgetModelMeta) !== 'unsupported';
        const { settings: projectSettings } = requestScope.projectContext ?? {};
        const getTurnTools = (preferences: Awaited<ReturnType<typeof readChatToolPreferences>>, keepTool = (_tool: ToolDefinition) => true) =>
            modelSupportsTools ? filterTurnTools(toolRegistry.getEnabledDefinitions({
                workspaceId: requestScope.workspaceId, threadId: admissionThreadId,
            }, preferences).filter(tool => keepTool(tool) && (!readOnlyRetry || isReadOnlyTool(tool)) &&
                !options.excludedTools?.includes(tool.function.name)),
            readiness.modelId, { project: projectSettings, cloud: ports.ssrAuthEnabled() }) : [];
        requestScope.diagnosticStep = 'select_tools';
        const snapshot = preferenceRead ?? await readPreferences();
        const { preferences: savedToolPreferences, revision: reviewedToolRevision } = snapshot;
        const draftDefaults = !preparationThreadId && !initialProjectId;
        const chatToolPreferences = draftDefaults ? withDefaultDraftConnectorGrants(savedToolPreferences) : savedToolPreferences;
        const connectorDraft = !preparationThreadId && hasConnectorGrant(chatToolPreferences);
        const missingBeforeAdvertisement = connectorDraft ? undefined : checkConnectorKeys(chatToolPreferences);
        if (missingBeforeAdvertisement) return missingBeforeAdvertisement;
        const eligibleTools = JSON.parse(JSON.stringify(getTurnTools(chatToolPreferences))) as ToolDefinition[];
        recordPreparationFilter('ai.tool.catalog:filter:turn');
        const advertisedToolDefs = await filterTurnCatalog(eligibleTools, {
            workspaceId: requestScope.workspaceId, threadId: admissionThreadId, requestId,
        });
        const connectorForeground = (ports.ssrAuthEnabled() || capturedPreference.experimentalToolRouting) &&
            advertisedToolDefs.some(tool => isConnectorToolName(tool.function.name));
        const forceForeground = readOnlyRetry || connectorForeground || options.forceForeground;
        let enabledToolDefs = await placeHistoryTools(advertisedToolDefs, { background: !forceForeground && backgroundStreamingAllowed.value,
            threadId: preparationThreadId, signal: preparationSignal, onNetwork: markExternalWait });
        const hasBrowserTools = enabledToolDefs.some((tool) => tool.runtime === 'client');
        const browserToolCapability = forceForeground || !hasBrowserTools || !backgroundStreamingAllowed.value
            ? undefined : await getBackgroundClientToolCapability(preparationSignal, { onNetwork: markExternalWait });
        const browserToolBridgeAvailable = (!browserToolCapability || browserToolCapability.available) &&
            (!hasMediaGeneration(advertisedToolDefs) || (browserToolCapability?.durableMedia === true && workspaceFilesAvailable()));
        const allowBackgroundStreaming = !forceForeground && !requestScope.projectContext && backgroundStreamingAllowed.value && browserToolBridgeAvailable
            && modalities.length === 1 && modalities[0] === 'text';
        enabledToolDefs = placeServerModelSearch(enabledToolDefs, allowBackgroundStreaming && browserToolCapability?.serverModelSearch === true);
        const foregroundToolDefs = filterTurnTools(enabledToolDefs, readiness.modelId, { foreground: true });
        const executionTools = allowBackgroundStreaming ? enabledToolDefs : foregroundToolDefs;
        const includeHints = executionTools.length > 0;
        const excludedRows = sendMessagesParams.retryExcludedMessageIds;
        if (includeHints && excludedRows?.length) uploadHistory = uploadHistory.filter(row => !excludedRows.includes(row.id));
        requestScope.diagnosticStep = 'build_payload';
        const uploads = await prepareUploadHints(admissionThreadId, requestScope.originDb, uploadHistory, file_hashes, includeHints);
        if (!ownsPreparation()) return aborted();
        let orMessages = await buildOpenRouterMessagesForSend({ effectiveMessages: sanitizedEffectiveMessages,
            uploadHint: !includeHints ? undefined : message => message.id ? uploads.hints.get(message.id)
                : message.file_hashes === candidateUser.file_hashes && message === sanitizedEffectiveMessages.at(-1)
                    ? uploads.hint : undefined,
            cloudStorage: ports.cloudStorage,
            assistantHashes, prevAssistantId: prevAssistant?.id, contextHashes: context_hashes,
            fileHashes: Array.isArray(file_hashes) ? file_hashes : [], maxImageInputs: maxChatModelImages, imageInclusionPolicy: 'all',
            acceptsImageInput: imageInput, acceptsAudioInput: audioInput, acceptsVideoInput: videoInput, signal: preparationSignal,
            toolRouting: capturedPreference.experimentalToolRouting });
        // Only the composer text passed through the outgoing filter. Model
        // messages may also contain merged project context and pasted blocks.
        const composerPart = Array.isArray(candidateUser.content) ? candidateUser.content[0] : undefined;
        const routingSource = capturedPreference.experimentalToolRouting && !sendMessagesParams.retryReplacement
            && typeof outgoing === 'string' && outgoing.trim()
            && sanitizedEffectiveMessages.findLast(message => message.role === 'user') === candidateUser
            && composerPart?.type === 'text' && composerPart.text === outgoing
            ? { excerpt: outgoing.trim().slice(0, 1600), message: orMessages.findLast(message => message.role === 'user') }
            : undefined;
        // Text attachments travel as file mentions, including queued drafts.
        // Resolve all of them before handing off or committing the user's turn.
        const editorDoc = sendMessagesParams.editorDoc;
        const fileMentions = collectMentions(editorDoc).filter(item => item.source === 'file');
        let fileContext: OpenRouterMessage[] = [];
        if (editorDoc && fileMentions.length) {
            const context = await getFileMentionPreparer()?.(editorDoc, fileMentions).catch(() => null);
            if (!ownsPreparation()) return aborted();
            if (context?.length !== fileMentions.length)
                return unavailable('Couldn’t read an attached file. Try again or reattach the file.');
            fileContext = context;
            hadPreparationFilter = true;
        }
        const preparation: ChatSendPreparation = { requestId, workspaceId: requestScope.workspaceId,
            workspaceGeneration, model: modelId, messages: JSON.parse(JSON.stringify(orMessages)) as ChatSendPreparation['messages'],
            editorDoc: sendMessagesParams.editorDoc, signal: preparationSignal };
        // A read-only retry never hands off. It clears claims its own callbacks make, before any early
        // return, but leaves one that was already waiting for another send.
        const claimedBefore = isChatSendHandled();
        const clearRetryClaim = () => { if (sendMessagesParams.retryReadOnly === true && !claimedBefore) consumeChatSendHandled(); };
        recordPreparationFilter('ai.chat.send:filter:prepare');
        requestScope.diagnosticStep = 'filter_request';
        const prepared = await hooks.applyFilters('ai.chat.send:filter:prepare', preparation).finally(clearRetryClaim);
        if (!ownsPreparation()) return aborted();
        if (!ownsFilterChain() || preparationHookNames.some((name, index) => (hooks._diagnostics.errors[name] ?? 0) > preparationErrors[index]!))
            return unavailable('Request filters changed or failed during preparation. Retry the request.');
        // Workflows prepare their own input before native file context is added.
        if (prepared.delegation && fileContext.length)
            return unavailable('This workflow can’t read attached files. Use a regular chat or remove the file.');
        if (prepared.delegation && readOnlyRetry) return unavailable('A retry of an interrupted lookup can only use read-only tools.');
        if (prepared.delegation && requestScope.projectContext) return unavailable('This workflow has not declared a project context boundary. Use a normal project chat.');
        if (prepared.error) return unavailable(prepared.error.message);
        if (prepared.requestId !== requestId || prepared.workspaceId !== requestScope.workspaceId
            || prepared.workspaceGeneration !== workspaceGeneration || prepared.model !== modelId
            || prepared.signal !== preparationSignal || !Array.isArray(prepared.messages))
            return unavailable('Request preparation changed ownership. Retry the request.');
        requestScope.diagnosticStep = 'validate_request';
        orMessages = JSON.parse(JSON.stringify(prepared.messages)) as OpenRouterMessage[];
        if (!prepared.delegation && !orMessages.length)
            return early({ status: 'rejected', requestId, reason: 'empty_context', error: 'No model input remained after preparation.' });
        // Keep file contents out of preparation hooks and include them in the
        // native context budget, even if a later mention lookup would fail.
        if (fileContext.length) orMessages = [...fileContext, ...orMessages];
        // Check the final execution set after model, project, retry and plugin filters.
        // The request builder already omits bytes the chat model cannot read.
        const referenceTools = !prepared.delegation && hasMediaGeneration(executionTools) && workspaceFilesAvailable()
            ? executionTools : [];
        let referenceFiles = hydratedFiles;
        if (sendMessagesParams.retryReplacement && !referenceFiles.length && file_hashes.length) {
            // Retry only carries hashes. Check the originals even when tools were disabled.
            const retryHashes = file_hashes;
            const metadata = await read(() => requestScope.originDb.file_meta.bulkGet(retryHashes));
            if (!ownsPreparation()) return aborted();
            const originals = retryMediaFiles(file_hashes, metadata);
            if (!originals) return unavailable('An original attachment is unavailable. Restore it before retrying this message.');
            referenceFiles = originals;
        }
        const media = mediaAttachmentPlan(referenceFiles, file_hashes, referenceTools, { image: imageInput, video: videoInput });
        if (media.blocked) return early({ status: 'rejected', requestId, reason: 'unsupported_input',
            error: media.blocked === 'image' ? unsupportedImageInputMessage(budgetModelMeta.name)
                : `${budgetModelMeta.name} cannot read video. Choose a video-input model or remove the video.` });
        const providerTools = capturedPreference.experimentalToolRouting ? toolsWithToolRouting(executionTools) : executionTools;
        const providerPreparation = { projectContext: requestScope.projectContext, model: modelId, orMessages, modalities, reasoning,
            tools: providerTools.length ? providerTools : undefined,
            contextPolicy, signal: preparationSignal };
        const lossyScope = { db: requestScope.originDb, generation: workspaceGeneration,
            threadId: preparationThreadId, sourceFingerprint };
        let lossyPreview: Awaited<ReturnType<typeof prepareLossyRequest>> | undefined;
        let contextOmission: Awaited<ReturnType<typeof confirmLossyRequest>>['omission'] | undefined;
        let reviewedLossyMessages: string | undefined;
        const localAdmission = localReads && !hadPreparationFilter && !waits.externalWait && !prepared.delegation
            && !sendMessagesParams.inspectLossyRequest && !sendMessagesParams.lossyConfirmation
            && !files?.length && !file_hashes.length && !context_hashes?.length
            && !canonicalHistory.some(message => message.file_hashes?.length)
            && reads.unchanged() && ownsPreparation() && ownsFilterChain();
        const speculate = (tools: ToolDefinition[]) => {
            if (!routingSource?.message || prepared.delegation || reviewedLossyMessages || isChatSendHandled()
                || hooks.hasAction('ai.chat.send:action:before')
                || hasUnsafeDelegationFilter(hooks, 'ai.chat.messages:filter:before_send')
                || JSON.stringify(sendMessagesParams.editorDoc ?? null).includes('"mention"')
                || JSON.stringify(routingSource.message) !== JSON.stringify(orMessages.findLast(message => message.role === 'user')))
                return;
            return startToolDecision({ preference: capturedPreference, workspaceId: requestScope.workspaceId,
                apiKey: effectiveApiKey.value, signal: preparationSignal, ownsPreparation, messages: orMessages,
                tools, request: routingSource.excerpt });
        };
        // Only overlap admission for a local, filter-free turn. The slower path
        // waits for revalidation before disclosing the filtered composer excerpt.
        let pendingDecision = localAdmission ? speculate(executionTools) : undefined;
        let handedOff = false;
        try {
            if (sendMessagesParams.inspectLossyRequest || sendMessagesParams.lossyConfirmation) {
                const { prepareLossyRequest, confirmLossyRequest, LossyRequestUnavailableError } = await import('~/utils/chat/lossy-request');
                if (!ownsPreparation()) return aborted();
                if (prepared.delegation) return unavailable('Delegated requests cannot omit native history. Edit the request or compact the conversation.');
                if (sendMessagesParams.inspectLossyRequest) {
                    try { lossyPreview = await prepareLossyRequest(providerPreparation, lossyScope); }
                    catch (error) {
                        if (!(error instanceof LossyRequestUnavailableError)) throw error;
                        return early({ status: 'rejected', requestId, reason: 'context_full', error: error.message });
                    }
                } else {
                    const confirmed = await confirmLossyRequest(sendMessagesParams.lossyConfirmation!, providerPreparation, lossyScope);
                    orMessages = confirmed.messages as OpenRouterMessage[]; contextOmission = confirmed.omission;
                    reviewedLossyMessages = JSON.stringify(orMessages);
                }
            } else if (!prepared.delegation) await prepareOpenRouterRequest(providerPreparation);
            // Re-read after admission: history, project membership and tool grants
            // can each change while model metadata and filters are pending.
            requestScope.diagnosticStep = 'recheck_context';
            const canReuse = localAdmission && !pendingDecision && reads.unchanged() && ownsPreparation();
            const routingReads = canReuse ? reads : captureTurnReads();
            const [currentProject, currentProjection, current] = canReuse ? [initialProjectId, undefined, snapshot] as const : await Promise.all([
                preparationThreadId ? resolveChatProject(requestScope.originDb, preparationThreadId) : null,
                sourceFingerprint ? resolveThreadProjection(preparationThreadId!, requestScope.originDb) : undefined,
                readPreferences(),
            ]);
            if (currentProject !== initialProjectId)
                return unavailable('This chat changed projects during preparation. Retry the request.');
            if (currentProjection && requestHistoryFingerprint(currentProjection) !== sourceFingerprint)
                return unavailable('Conversation changed during preparation. Retry the request.');
            if (!ownsPreparation()) return aborted();
            const draftConsumed = connectorDraft && current.cleared && current.revision === reviewedToolRevision + 1;
            const keepTool = (tool: ToolDefinition) => !draftConsumed || !isConnectorToolName(tool.function.name);
            const preferencesForComparison = draftConsumed ? chatToolPreferences
                : draftDefaults ? withDefaultDraftConnectorGrants(current.preferences) : current.preferences;
            if (!draftConsumed) {
                const missingBeforeAcceptance = checkConnectorKeys(current.preferences);
                if (missingBeforeAcceptance) return missingBeforeAcceptance;
            }
            if (JSON.stringify(preferencesForComparison) !== JSON.stringify(chatToolPreferences)
                || !ownsFilterChain() || aiSettings.settings.value.masterSystemPrompt !== masterPrompt
                || (!preparationThreadId && !requestScope.navigationPendingBeforeSave && (pendingPromptIdRef.value || DEFAULT_PROMPT_SELECTION) !== newPromptSelection)
                || JSON.stringify(getTurnTools(preferencesForComparison, keepTool)) !== JSON.stringify(eligibleTools.filter(keepTool)))
                return unavailable(CHAT_CONFIGURATION_CHANGED);
            if (!preparationThreadId && !requestScope.navigationPendingBeforeSave && options.toolDraftId?.() !== toolDraftId)
                return unavailable('The active draft changed. Retry the request.');
            if (lossyPreview) return early({ status: 'rejected', requestId, reason: 'context_full', lossyPreview,
                error: 'Review the listed omissions before sending this one request.' });
            if (fallbackModel && modelId === model && !prepared.delegation) {
                toast.add({
                    title: 'Your fixed model is unavailable',
                    description: `Using ${readiness.model.name || fallbackModel} for this chat.`,
                    duration: 3500,
                });
            }
            if (!localAdmission) pendingDecision = speculate(executionTools.filter(keepTool));
            const result = { done: false as const,
                turn: { requestId, content, sendMessagesParams, workspaceGeneration, toolDraftId, reviewedToolRevision, preparationSignal,
                    ownsPreparation, newPromptSelection, firstTurnPromptId, outgoing, admissionThreadId, files, file_hashes, parts,
                    persistedUserText, contextOmission, uploadInfo: uploads.current },
                project: { resolveChatProject, initialProjectId, projectAttachmentScope, projectExtractionScope },
                hookState: { preparationHookNames, ownsFilterChain, preparationErrors, recordPreparationFilter,
                    captureAction: () => { hadPreparationAction ||= typeof hooks.hasAction === 'function' && Boolean(hooks.hasAction('ai.chat.send:action:before')); },
                    hadAction: () => hadPreparationAction, hadFilter: () => hadPreparationFilter,
                    markFilter: () => { hadPreparationFilter = true; }, clearRetryClaim },
                model: { startedAt, modelId, reasoning, contextPolicy, systemMessage, effectiveMessages, orMessages, capturedPreference,
                    hasSavedThreadToolPreferences: current.hasSavedThreadToolPreferences && routingReads.preferencesCurrent(),
                    routingSnapshot: preparationThreadId && current.hasSavedThreadToolPreferences && !hooks.hasFilter('db.kv.getByName:filter:output')
                        ? { initialPreferences: current.preferences, preferencesCurrent: routingReads.preferencesCurrent,
                            priorUserMessages: canReuse ? priorUserMessages : currentProjection?.segments.at(-1)?.rows.filter(row => row.role === 'user' && !row.deleted),
                            priorMessagesCurrent: routingReads.priorMessagesCurrent } : undefined,
                    prepared, modalities, chatToolPreferences, automaticConnectorDraft: connectorDraft && !hasConnectorGrant(savedToolPreferences),
                    advertisedToolDefs: advertisedToolDefs.filter(keepTool),
                    enabledToolDefs: enabledToolDefs.filter(keepTool), browserToolCapability, allowBackgroundStreaming,
                    foregroundToolDefs: foregroundToolDefs.filter(keepTool), reviewedLossyMessages, routingSource, pendingDecision },
            };
            handedOff = true;
            return result;
        } finally {
            if (!handedOff) pendingDecision?.abort();
        }
    };
}
