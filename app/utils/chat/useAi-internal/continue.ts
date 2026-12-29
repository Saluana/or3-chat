import { maxChatModelImages } from '~~/shared/chat/attachment-limits';
import { addUsageTotals, readMeasuredRequestUsage } from '~~/shared/chat/request-usage';
import { readRequestUsage, type RequestUsage } from '~~/shared/chat/compaction';
import { resolveThreadProjection } from '~/utils/chat/compaction/history';
import { answerRevisionOf, answerRevisionParentId, selectedAnswerVersionRows } from '~/utils/chat/answer-revisions';
import { ChatContextAdmissionError, contextAdmissionFailureReason, type ContextRequestPolicy } from '~~/shared/chat/context-budget';
import { BackgroundTrackerConflict } from './background-tracker-conflict';
import { resolveOpenRouterLegacySelection } from '~~/shared/openrouter/selection';
import { readAiCompletionNotice } from '~~/shared/ai/events';
import { isOpenAiModel } from '~~/shared/openai/models';
import { DEFAULT_CHAT_LIMITS, type ChatLimits } from '~~/shared/chat/chat-limits';
import { resolveReasoningConfig } from '~~/shared/openrouter/reasoning';
import type { OpenRouterModel } from '~~/shared/openrouter/types';
import { acceptsAudioInput, acceptsVideoInput, acceptsImageInput } from '~/utils/modelCatalog';
/**
 * @module app/utils/chat/useAi-internal/continue.ts
 *
 * Purpose:
 * Implements message continuation functionality for the AI chat system. Handles
 * resuming an incomplete assistant response by feeding it its own tail and
 * prompting the model to continue from where it left off.
 *
 * Responsibilities:
 * - Locate the target assistant message and its context
 * - Build a continuation prompt with tail snippet
 * - Stream continuation from OpenRouter
 * - Merge continuation text with existing content
 * - Handle boundary spacing between old and new text
 * - Persist final state to IndexedDB
 *
 * Non-responsibilities:
 * - Does not handle retry logic (see retry.ts)
 * - Does not manage thread lifecycle
 * - Does not validate user permissions
 *
 * Architecture:
 * - Operates within the useAi composable internal suite
 * - Uses Dexie for local-first IndexedDB operations
 * - Relies on hooks system for message filtering
 */

import { toRaw, triggerRef, type Ref } from 'vue';
import { compareMessageOrder, patchMessageInDb } from '~/db/messages';
import { projectTranscriptForOpenRouter, storedMessagesToCanonicalTranscript } from '~/utils/chat/transcript';
import type { ChatMessage, ContentPart } from '~/utils/chat/types';
import type { UiChatMessage } from '~/utils/chat/uiMessages';
import { getDb } from '~/db/client';
import { newId } from '~/db/util';
import { parseHashes } from '~/utils/files/attachments';
import { createOrRefFile } from '~/db/files';
import { getBuiltinMentionFilter } from '../mention-filter-identity';
import { captureChatMediaScope } from '~/utils/chat/media-scope';
import {
    shouldKeepAssistantMessage,
    getChatModalities,
    normalizeStreamingMessage,
} from '~/utils/chat/messages';
import { composeSystemPrompt } from '~/utils/chat/prompt-utils';
import { ensureUiMessage } from '~/utils/chat/uiMessages';
import {
    openRouterStreamWithRetry,
    startBackgroundStream,
    prepareOpenRouterRequest,
} from '~/utils/chat/openrouterStream';
import { dataUrlToBlob, fetchImageBlob } from '~/utils/chat/files';
import { TRANSPARENT_PIXEL_GIF_DATA_URI } from '~/utils/chat/imagePlaceholders';
import { asAppError, reportError, err } from '~/utils/errors';
import type { StoredMessage, OpenRouterMessage } from './types';
import { makeAssistantPersister, updateMessageRecord, startForegroundGenerationHeartbeat } from './persistence';
import { createForegroundGenerationLease } from '~/utils/chat/generation-lease';
import {
    buildOpenRouterMessagesForSend,
} from './messageBuild';
import { createStreamWriteCoalescer } from './streamWriteCoalescer';
import { MAX_CANONICAL_MESSAGE_OUTPUT_BYTES, utf8Bytes } from '~~/shared/chat/tool-limits';
import { createNormalizedStreamState, reduceNormalizedStreamEvent } from '~~/shared/chat/normalized-stream-reducer';
import {
    CONTINUATION_PREFIX,
    CONTINUE_TAIL_CHARS,
    createContinuationDeltaNormalizer,
    readContinuationEvents,
} from '~~/shared/chat/continuation';
import type { BackgroundJobTracker } from './types';
import { projectCanonicalBackgroundMessage } from './backgroundJobPersistence';
import { finalizeRequest, type ChatRequest } from './requestController';

/** Chat settings from useAiSettings */
type ChatSettings = {
    masterSystemPrompt?: string;
    [key: string]: unknown;
};

/**
 * Minimal hook interface required by continue operations.
 */
type HooksLike = Partial<Pick<import('~/core/hooks/typed-hooks').TypedHookEngine, 'hasFilter' | 'hasOnlyFilter' | 'captureFilterChain'>> & {
    applyFilters: (name: string, value: unknown) => Promise<unknown>;
};

/**
 * Stream accumulator interface for tracking stream state.
 */
type StreamAccumulatorLike = {
    reset: () => void;
    append: (text: string, opts: { kind: 'text' | 'reasoning' }) => void;
    hydrate?: (seed: { text?: unknown; reasoningText?: unknown }) => void;
    finalize: (opts?: { error?: Error }) => void;
    state: { finalized: boolean };
};

/**
 * Context object required for continue operations.
 */
export type ContinueMessageContext = {
    request: ChatRequest;
    loading: Readonly<Ref<boolean>>;
    aborted: Ref<boolean>;
    abortController: Ref<AbortController | null>;
    threadIdRef: Ref<string | undefined>;
    tailAssistant: Ref<UiChatMessage | null>;
    rawMessages: Ref<ChatMessage[]>;
    messages: Ref<UiChatMessage[]>;
    streamId: Ref<string | undefined>;
    streamAcc: StreamAccumulatorLike;
    streamState: { finalized: boolean };
    hooks: HooksLike;
    cloudStorage?: import('../attachment-identity').AttachmentStorage;
    effectiveApiKey: Ref<string | null>;
    hasInstanceKey: Ref<boolean>;
    hasUserKey: Ref<boolean>;
    defaultModelId: string;
    getSystemPromptContent: () => Promise<string | null>;
    useAiSettings: () => { settings: Ref<ChatSettings | undefined> };
    resolveChatLimits?: (signal?: AbortSignal) => Promise<ChatLimits>;
    resolveContextPolicy?: (modelId: string, signal: AbortSignal) => Promise<ContextRequestPolicy>;
    /** Catalog facts for a selected model; absent metadata keeps the permissive defaults. */
    catalogModel?: (modelId: string) => Pick<OpenRouterModel, 'architecture' | 'reasoning' | 'supported_parameters'> | undefined;
    resetStream: () => void;
    backgroundStreamingAllowed?: boolean;
    workspaceId?: string;
    userId?: string;
    beginBackgroundAdmission?: (admissionId: string, messageId: string) => void;
    onBackgroundAdmissionUncertain?: () => void;
    attachBackgroundJob?: (params: {
        jobId: string;
        messageId: string;
        threadId: string;
        originDb: ReturnType<typeof getDb>;
        workspaceId: string;
        generationId: string;
        initialContent: string;
        initialReasoning: string;
    }) => BackgroundJobTracker;
};

/**
 * Build the continuation system prompt prefix.
 */
const buildContinueSystemPrefix = (): string =>
    [
        'First and foremost, you are a text autocomplete engine.',
        'You will be given the end of a text stream.',
        'Output only the exact continuation with matching tone, voice, and formatting.',
        'Never repeat the provided context.',
        'Never add commentary, apologies, or meta statements.',
        'Assume the context ends at a valid character boundary.',
        'Do not extend or retype the final word unless it is clearly incomplete.',
        'Decide whether the very next character should be punctuation, a space, or a letter.',
        'If a sentence should end, start with the correct punctuation (e.g. ".", "?", "!") before continuing.',
    ].join(' ');

/**
 * Build the continuation user prompt.
 */
const buildContinuationText = (tailSnippet: string): string => {
    if (!tailSnippet) {
        return 'Please continue your previous response from where you left off.';
    }
    return [
        'You are a text recovery engine. Your only task is to continue the text stream seamlessly.',
        '',
        'CONTEXT (the previous assistant output ends exactly here):',
        '<<CONTEXT>>',
        tailSnippet,
        '<<END CONTEXT>>',
        '',
        'INSTRUCTIONS:',
        '1. Continue immediately from the last character in the context.',
        '2. Assume the context ends at a valid character boundary.',
        '3. Do not extend or retype the final word unless it is clearly incomplete.',
        '4. Decide whether the next character should be punctuation, a space, or a letter, and start with that.',
        '5. If a sentence should end, emit the punctuation first, then continue.',
        '6. Do not repeat any of the context.',
        '7. Do not add any conversational filler or meta commentary.',
        '8. Start your response with ">>" and then the continuation.',
        'Examples:',
        'A) Context ends with: "the" -> Response: ">> dog walked..."',
        'B) Context ends with: "revolu" -> Response: ">>tion..."',
        'C) Context ends with: "data warehouses" -> Response: ">>. Organizations..."',
    ].join('\n');
};

/**
 * `ai.chat.continue:action:*` (action)
 *
 * Purpose:
 * Continues an incomplete assistant message by feeding its tail to the model
 * and streaming the continuation, then merging with existing content.
 *
 * Behavior:
 * 1. Validates loading state, thread context, and API key availability
 * 2. Fetches target assistant message and all prior context
 * 3. Builds continuation prompt with tail snippet
 * 4. Applies message filters via hooks
 * 5. Streams continuation from OpenRouter
 * 6. Strips continuation prefix and applies boundary spacing
 * 7. Persists merged content to IndexedDB
 *
 * Constraints:
 * - Requires active thread context
 * - Target must be an assistant message in current thread
 * - Requires valid API key (user or instance)
 *
 * Errors:
 * - `ERR_INTERNAL`: Unexpected failure during continue operation
 * - `ERR_STREAM_FAILURE`: Stream interrupted during continuation
 */
/** Thrown when the chat navigates away mid-continuation; handled quietly. */
export class ContinuationOwnershipLost extends Error {
    constructor() {
        super('Continuation superseded by thread navigation');
        this.name = 'ContinuationOwnershipLost';
    }
}

export async function continueMessageImpl(
    ctx: ContinueMessageContext,
    messageId: string,
    modelOverride?: string, options?: import('~/utils/chat/types').ChatReasoningOptions
): Promise<void> {
    if (ctx.request.phase.value !== 'admitted' || !ctx.threadIdRef.value)
        return;
    // OpenAI models need no OpenRouter key; the server checks their own key.
    const hasKey = isOpenAiModel(modelOverride || ctx.defaultModelId)
        || ctx.hasUserKey.value || Boolean(ctx.effectiveApiKey.value) || ctx.hasInstanceKey.value;
    if (!hasKey) return;
    // Request scoping: capture ownership before the first await. Every later
    // stage re-verifies it so a thread switch during setup cannot resume the
    // continuation in the wrong chat.
    const request = ctx.request;
    const originDb = request.originDb;
    const imageOwner = captureChatMediaScope(originDb, undefined, 'write');
    const originThreadId = request.threadId!;
    const isCancelled = () => request.cancelled;
    const ownsThread = () => !isCancelled() && request.ownsView();
    let activeCurrent: UiChatMessage | null = null;
    let targetMarkedPending = false;
    const continuationAbortController = new AbortController();
    const isStopped = () => isCancelled() || continuationAbortController.signal.aborted;
    let innerStreamLifecycleStarted = false;
    let backgroundAdmissionStarted = false;
    let stopHeartbeat: (() => void) | undefined;
    request.abortController = continuationAbortController;
    ctx.abortController.value = continuationAbortController;

    try {
        const { resolveChatProject } = await import('~/db/project-workspace');
        const initialProjectId = await resolveChatProject(originDb, originThreadId);
        request.expectedProjectId = initialProjectId;
        const target = (await originDb.messages.get(messageId)) as StoredMessage | undefined;
        if (!ownsThread()) return;
        if (
            !target || target.deleted || target.pending ||
            target.thread_id !== originThreadId ||
            target.role !== 'assistant'
        ) {
            return;
        }

        const priorNotice = readAiCompletionNotice(target.error);
        if (priorNotice && priorNotice !== 'output_limit') return;

        const inMemoryText =
            ctx.tailAssistant.value?.id === target.id ? ctx.tailAssistant.value.text : '';
        const normalizedTarget = normalizeStreamingMessage({
            ...target,
            text: inMemoryText || undefined,
            content: (target as {
                content?: string | ContentPart[] | null;
            }).content,
        });
        const existingText = normalizedTarget.text;
        if (!existingText.trim()) return;

        const DexieMod = (await import('dexie')).default;
        const admissionThread = await originDb.threads.get(originThreadId);
        if (!ownsThread()) return;
        const readSelectedLocalRows = async () => selectedAnswerVersionRows((await originDb.messages
            .where('[thread_id+index]')
            .between([originThreadId, DexieMod.minKey], [originThreadId, DexieMod.maxKey])
            .toArray()).sort(compareMessageOrder));
        const selected = admissionThread?.branch_mode === 'compacted' || admissionThread?.branch_mode === 'reference'
            ? (await resolveThreadProjection(originThreadId, originDb)).messages
            : await readSelectedLocalRows();
        const anchor = selected.findIndex(row => row.id === target.id);
        if (anchor < 0) return;
        // Legacy tool rows can omit their parent. Only adjacent results for a
        // call on the selected answer qualify, even if a later turn reuses IDs.
        let adjacent = true;
        const all = selected.filter((row, index) => {
            if (index <= anchor) return true;
            if (row.role !== 'tool') { adjacent = false; return false; }
            if (row.thread_id !== originThreadId) return false;
            const parent = answerRevisionParentId(row);
            if (parent !== undefined) return parent === target.id;
            const callId = (row.data as Record<string, unknown> | undefined)?.tool_call_id;
            return adjacent && normalizedTarget.toolCalls.some(call => call.id === callId);
        });
        if (!ownsThread()) return;

        // Project history exactly as send does: wire-format tool calls, each
        // closed by its result (or an "outcome unresolved" result for a call
        // the stopped turn never finished). Strict providers such as OpenAI
        // reject a tool result without its call, or a call without a result.
        // The recovery instruction below supplies the selected answer's text
        // tail. Keep the anchor's tools and media, not a second copy of its text.
        const baseMessages: ChatMessage[] = projectTranscriptForOpenRouter(
            storedMessagesToCanonicalTranscript(all)
        ).map((message) => message.id === target.id ? {
            ...message,
            content: Array.isArray(message.content) ? message.content.filter(part => part.type !== 'text') : '',
        } : message);

        const tailSnippet = existingText.slice(-CONTINUE_TAIL_CHARS);
        const continuationText = buildContinuationText(tailSnippet);
        baseMessages.push({
            role: 'user',
            content: [{ type: 'text', text: continuationText }],
            id: `continue-${newId()}`,
        });

        const threadSystemText = await ctx.getSystemPromptContent();
        let finalSystem: string | null = null;
        try {
            const { settings } = ctx.useAiSettings();
            const settingsValue = settings.value as ChatSettings | undefined;
            const master = settingsValue?.masterSystemPrompt ?? '';
            finalSystem = composeSystemPrompt(master, threadSystemText || null);
        } catch {
            finalSystem = (threadSystemText || '').trim() || null;
        }

        const continueSystemPrefix = buildContinueSystemPrefix();
        if (finalSystem && finalSystem.trim()) {
            finalSystem = `${continueSystemPrefix}\n\n${finalSystem.trim()}`;
        } else {
            finalSystem = continueSystemPrefix;
        }
        if (finalSystem && finalSystem.trim()) {
            baseMessages.unshift({
                role: 'system',
                content: finalSystem,
                id: `system-${newId()}`,
            });
        }

        const effectiveMessages = await ctx.hooks.applyFilters(
            'ai.chat.messages:filter:input',
            baseMessages
        );

        const sanitizedEffectiveMessages = (
            Array.isArray(effectiveMessages)
                ? (effectiveMessages as unknown[])
                : []
        ).filter((message): message is ChatMessage => {
            if (!message || typeof message !== 'object') return false;
            const candidate = message as Partial<ChatMessage>;
            if (typeof candidate.role !== 'string') return false;
            if (candidate.id === target.id && candidate.file_hashes) return true;
            return shouldKeepAssistantMessage({
                role: candidate.role,
                content: candidate.content,
                tool_calls: candidate.tool_calls,
                data: candidate.data,
            });
        });

        const selection = resolveOpenRouterLegacySelection({ thinking: options?.thinking, model: modelOverride || ctx.defaultModelId });
        const beforeSend = 'ai.chat.messages:filter:before_send';
        const builtin = getBuiltinMentionFilter();
        const unchanged = ctx.hooks.captureFilterChain?.([beforeSend]);
        const deferOriginals = Boolean(ctx.cloudStorage?.enabled && unchanged && ctx.hooks.hasFilter &&
            (!ctx.hooks.hasFilter(beforeSend) || (builtin && ctx.hooks.hasOnlyFilter?.(beforeSend, builtin))));
        let orMessages = await buildOpenRouterMessagesForSend({
            cloudStorage: ctx.cloudStorage, deferOriginals,
            signal: continuationAbortController.signal,
            effectiveMessages: sanitizedEffectiveMessages,
            assistantHashes: [],
            // Continue reuses the target assistant's own file hashes in context;
            // don't clear them. Context-hash injection is not wired for continue yet.
            contextHashes: [],
            fileHashes: [],
            maxImageInputs: maxChatModelImages,
            imageInclusionPolicy: 'all',
            acceptsImageInput: acceptsImageInput(ctx.catalogModel?.(selection.requestModel)),
            acceptsVideoInput: acceptsVideoInput(ctx.catalogModel?.(selection.requestModel)),
            acceptsAudioInput: acceptsAudioInput(ctx.catalogModel?.(selection.requestModel)),
        });

        if (deferOriginals && !unchanged?.()) throw new Error('Chat filters changed while preparing attachments. Retry the request.');
        const filteredMessages = await ctx.hooks.applyFilters(
            'ai.chat.messages:filter:before_send',
            { messages: orMessages }
        );

        if (
            filteredMessages &&
            typeof filteredMessages === 'object' &&
            'messages' in filteredMessages
        ) {
            const candidate = (filteredMessages as { messages?: OpenRouterMessage[] })
                .messages;
            if (Array.isArray(candidate)) {
                orMessages = candidate;
            }
        }

        const modelCandidate = await ctx.hooks.applyFilters(
            'ai.chat.model:filter:select',
            selection.requestModel
        );
        const modelId =
            (typeof modelCandidate === 'string' && modelCandidate) ||
            selection.requestModel;
        // As in send, the filtered model's metadata owns the reasoning options.
        const reasoning = selection.thinking
            ? resolveReasoningConfig({ model: ctx.catalogModel?.(modelId), enabled: true, effort: options?.reasoningEffort }) : undefined;
        if (!ownsThread()) return;
        const resolvedPolicy = await ctx.resolveContextPolicy?.(modelId, continuationAbortController.signal);
        if (!resolvedPolicy) throw new ChatContextAdmissionError({ ok: false, code: 'model_metadata_unavailable' });
        const { buildProjectContext, captureProjectOperation, splitProjectPromptContext } = await import('~/utils/projects/context');
        const prompt = [...all].sort(compareMessageOrder).filter(message =>
            message.role === 'user' && compareMessageOrder(message, target) < 0).at(-1);
        const retrievalQuery = prompt ? normalizeStreamingMessage(prompt).text : existingText;
        const projectContext = initialProjectId ? await buildProjectContext(captureProjectOperation(continuationAbortController.signal, originThreadId), originThreadId,
            retrievalQuery, resolvedPolicy.model.architecture?.input_modalities?.includes('image') === true, initialProjectId) : null;
        if (projectContext) {
            const { prefix, current } = splitProjectPromptContext(projectContext);
            const buildContextMessages = (effectiveMessages: ChatMessage[]) => buildOpenRouterMessagesForSend({
                signal: continuationAbortController.signal, effectiveMessages, assistantHashes: [],
                contextHashes: [], fileHashes: [], maxImageInputs: maxChatModelImages, imageInclusionPolicy: 'all',
            });
            const prefixMessages = prefix.length ? await buildContextMessages(prefix) : [];
            const currentMessages = current.length ? await buildContextMessages(current) : [];
            const history = orMessages.slice(0, -1);
            const firstTurn = history.findIndex(message => message.role !== 'system');
            const start = firstTurn === -1 ? history.length : firstTurn;
            orMessages = [...history.slice(0, start), ...prefixMessages, ...history.slice(start),
                ...currentMessages, ...orMessages.slice(-1)];
        }
        const contextPolicy = { ...resolvedPolicy, measuredUsage: target.data && typeof target.data === 'object'
            ? (target.data as Record<string, unknown>).usage : undefined };
        // Last setup gate: never publish stream state into a new chat.
        if (!ownsThread()) return;
        if (orMessages.length === 0)
            throw new Error(
                'No model input remained after continuation filters.'
            );
        // modalities controls OUTPUT format, not input capability
        const modalities = getChatModalities(resolvedPolicy.model);
        const useBackground =
            !projectContext && ctx.backgroundStreamingAllowed === true &&
            modalities.length === 1 &&
            modalities[0] === 'text' &&
            Boolean(ctx.workspaceId && ctx.userId && ctx.attachBackgroundJob);
        await prepareOpenRouterRequest({ projectContext, model: modelId, orMessages,
            modalities, reasoning, contextPolicy, signal: continuationAbortController.signal });
        if (!ownsThread()) return;

        const newStreamId = newId();
        const existingReasoning = normalizedTarget.reasoningText;
        const existingHashes = target.file_hashes ? parseHashes(target.file_hashes) : [];
        const priorGenerationId =
            target.data && typeof target.data === 'object' &&
            typeof (target.data as Record<string, unknown>).generation_id === 'string'
                ? (target.data as Record<string, unknown>).generation_id as string
                : undefined;
        const backgroundAdmissionId = useBackground ? newId() : undefined;
        const claimed = await patchMessageInDb(originDb, messageId, {
            pending: true,
            stream_id: newStreamId,
            error: null,
            data: {
                error: null,
                // A synced selection can choose an answer whose raw archive flag lost its own row merge.
                ...(typeof target.data?.superseded_by === 'string' ? { superseded_by: null } : {}),
                generation_state: 'streaming',
                generation_id: newStreamId,
                request_id: backgroundAdmissionId ?? newStreamId,
                generation_mode: useBackground ? 'background' : 'foreground',
                background_job_id: undefined,
                background_job_status: undefined,
                background_job_error: undefined,
                background_admission_id: backgroundAdmissionId,
                background_history_version: useBackground ? 1 : undefined,
                ...(useBackground ? {} : createForegroundGenerationLease(newStreamId)),
            },
        }, null, latest => Boolean(latest && !latest.deleted && !latest.pending
            && latest.thread_id === originThreadId && latest.role === 'assistant'
            && latest.clock === target.clock && latest.hlc === target.hlc
            && (latest.data as Record<string, unknown> | null)?.generation_state !== 'superseded'), undefined, {
                tables: ['threads'],
                async assertCurrent() {
                    imageOwner.assertCurrent();
                    if (!ownsThread()) throw new ContinuationOwnershipLost();
                    const parent = await originDb.threads.get(originThreadId);
                    if (!parent || parent.deleted) throw new ContinuationOwnershipLost();
                    if (answerRevisionOf(target) && !(await readSelectedLocalRows()).some(row => row.id === target.id))
                        throw new ContinuationOwnershipLost();
                },
            });
        if (!claimed) throw new ContinuationOwnershipLost();
        if (isStopped()) {
            // Stop can arrive while the committed claim is awaiting after-hooks,
            // before the request owns a snapshot for normal terminal writeback.
            await updateMessageRecord(originDb, messageId, {
                pending: false, error: 'stopped', data: { generation_state: 'aborted' },
            }, target, latest => {
                const data = latest?.data as Record<string, unknown> | undefined;
                return Boolean(latest?.pending && !latest.deleted && data?.generation_id === newStreamId
                    && data.generation_state === 'streaming' && typeof data.superseded_by !== 'string');
            });
            throw new DOMException('Continuation cancelled.', 'AbortError');
        }
        if (!ownsThread()) { request.attached.value = false; return; }

        // A rejected claim owns neither persistence nor presentation. In
        // particular, legacy replies may have no generation ID for the terminal
        // writer to fence; publish ownership only after the CAS succeeds.
        targetMarkedPending = true;
        target.pending = true;
        target.stream_id = newStreamId;
        target.error = null;
        const assistantFileHashes = existingHashes.slice();
        request.streamId = newStreamId;
        request.assistantMessageId = messageId;
        request.assistantRecord = target;
        ctx.streamAcc.reset();
        ctx.streamId.value = newStreamId;
        request.phase.value = 'streaming';
        ctx.aborted.value = false;
        // History is deeply reactive. Keep a separate plain snapshot until
        // terminal projection so token intake never invalidates stable rows.
        const existingUi = ctx.tailAssistant.value?.id === target.id
            ? ctx.tailAssistant.value
            : ctx.messages.value.find(message => message.id === target.id);
        const current: UiChatMessage = existingUi ? { ...existingUi } :
            ensureUiMessage({
                role: 'assistant',
                content: existingText,
                id: target.id,
                stream_id: target.stream_id ?? undefined,
                reasoning_text: existingReasoning,
                file_hashes: target.file_hashes ?? undefined,
                error: null,
            });
        current.stream_id = newStreamId;
        current.text = existingText;
        current.reasoning_text = existingReasoning;
        current.pending = true;
        current.error = null;
        if (existingHashes.length) current.file_hashes = existingHashes;
        ctx.tailAssistant.value = current;
        function publishMetadata() {
            if (toRaw(ctx.tailAssistant.value) === current) triggerRef(ctx.tailAssistant);
        }
        activeCurrent = current;
        request.message = current;

        if (ctx.streamAcc.hydrate) {
            ctx.streamAcc.hydrate({
                text: existingText,
                reasoningText: existingReasoning,
            });
        } else {
            if (existingText) {
                ctx.streamAcc.append(existingText, { kind: 'text' });
            }
            if (existingReasoning) {
                ctx.streamAcc.append(existingReasoning, { kind: 'reasoning' });
            }
        }

        const persistAssistant = makeAssistantPersister(originDb, target, assistantFileHashes, newStreamId);
        // Continue extends the answer without executing tools. Its view may be
        // absent or stale, so leave the original tool history owned by the row.
        request.persistAssistant = patch => persistAssistant({ ...patch, toolCalls: undefined });

        if (useBackground && backgroundAdmissionId) {
            request.backgroundAdmissionId = backgroundAdmissionId;
            backgroundAdmissionStarted = true;
            ctx.beginBackgroundAdmission?.(backgroundAdmissionId, messageId);
        }

        if (useBackground) {
            const admittedAssistant = await originDb.messages.get(messageId);
            if (!admittedAssistant || !backgroundAdmissionId || !ctx.workspaceId) {
                throw new Error('Unable to capture continuation history');
            }
            if (isStopped())
                throw new DOMException('Continuation cancelled.', 'AbortError');
            if (!ownsThread()) { request.attached.value = false; return; }
            const result = await startBackgroundStream({
                expectedProjectId: initialProjectId,
                apiKey: ctx.effectiveApiKey.value,
                model: modelId,
                orMessages: orMessages as Parameters<typeof startBackgroundStream>[0]['orMessages'],
                modalities,
                reasoning,
                contextPolicy,
                threadId: originThreadId,
                messageId: target.id,
                admissionId: backgroundAdmissionId,
                history: {
                    version: 1,
                    kind: 'continuation',
                    admissionId: backgroundAdmissionId,
                    generationId: newStreamId,
                    workspaceId: ctx.workspaceId,
                    threadId: originThreadId,
                    messageId: target.id,
                    assistantMessage: admittedAssistant,
                    expectedAssistant: {
                        clock: target.clock,
                        ...(priorGenerationId
                            ? { generationId: priorGenerationId }
                            : {}),
                    },
                },
                signal: continuationAbortController.signal,
            });
            if (result.status === 'settled') {
                await finalizeRequest(request, { outcome: 'completed', persistence: 'tracker', canonicalFinalized: true });
                return;
            }
            request.jobId = result.jobId;
            if (isCancelled() && request.stopConfirmation) {
                throw new DOMException('Admission cancelled', 'AbortError');
            }
            await projectCanonicalBackgroundMessage(originDb, messageId, {
                data: {
                    background_job_id: result.jobId,
                    background_job_status: 'streaming',
                },
            }, { admissionId: backgroundAdmissionId, generationId: newStreamId, jobId: result.jobId });
            const tracker = ctx.attachBackgroundJob!({
                jobId: result.jobId,
                messageId: target.id,
                threadId: originThreadId,
                originDb,
                workspaceId: ctx.workspaceId,
                generationId: newStreamId,
                initialContent: existingText,
                initialReasoning: existingReasoning ?? '',
            });
            request.jobId = result.jobId;
            innerStreamLifecycleStarted = true;
            try {
                const completion = await tracker.completion;
                if (completion.trackingInterrupted) {
                    request.attached.value = false;
                    return;
                }
                await finalizeRequest(request, {
                    outcome:
                        completion.status === 'complete'
                            ? 'completed'
                            : completion.status === 'aborted'
                              ? 'aborted'
                              : 'failed',
                    content: completion.content,
                    reasoning: completion.reasoning_text,
                    toolCalls: completion.tool_calls?.map((call) => ({
                        ...call,
                        status:
                            call.status === 'skipped' ? 'error' : call.status,
                    })),
                    messageError:
                        completion.status === 'complete'
                            ? readAiCompletionNotice(completion.error)
                            : completion.status === 'aborted'
                              ? 'stopped'
                              : (completion.error ??
                                'Background continuation failed'),
                    persistence: 'tracker',
                    canonicalFinalized: completion.canonicalFinalized,
                    attempt: completion.attempt,
                });
            } finally {
                if (ctx.abortController.value === continuationAbortController) {
                    ctx.abortController.value = null;
                }
                setTimeout(() => {
                    if (ownsThread() && !ctx.loading.value && ctx.streamState.finalized) {
                        ctx.resetStream();
                    }
                }, 0);
            }
            return;
        }

        const chatLimits = await (ctx.resolveChatLimits?.(continuationAbortController.signal) ?? Promise.resolve(DEFAULT_CHAT_LIMITS));
        continuationAbortController.signal.throwIfAborted();
        stopHeartbeat = startForegroundGenerationHeartbeat(
            originDb, messageId, newStreamId, ctx.abortController.value.signal
        );
        const stream = openRouterStreamWithRetry({
            apiKey: ctx.effectiveApiKey.value,
            projectContext,
            expectedProjectId: initialProjectId,
            onProjectContext: (receipt, iterations) => {
                current.data = { ...current.data, project_context: receipt, project_context_iterations: iterations };
                publishMetadata();
                const row = ctx.rawMessages.value.find(row => row.id === target.id);
                if (row) row.data = { ...row.data, project_context: receipt, project_context_iterations: iterations };
            },
            model: modelId,
            orMessages: orMessages as Parameters<typeof openRouterStreamWithRetry>[0]['orMessages'],
            modalities,
            reasoning,
            contextPolicy,
            threadId: ctx.threadIdRef.value,
            messageId: target.id,
            signal: ctx.abortController.value.signal,
        });

        // Retain all existing metadata/tool receipts in the budget. Text and
        // reasoning are seeded separately so only accepted deltas reach UI/DB.
        const metadataBytes = utf8Bytes(JSON.stringify({ ...target, content: '',
            data: { ...target.data, content: '', reasoning_text: '' } }));
        let outputBudget = createNormalizedStreamState({
            outputLimitBytes: Math.max(0, MAX_CANONICAL_MESSAGE_OUTPUT_BYTES - metadataBytes),
        });
        outputBudget = reduceNormalizedStreamEvent(outputBudget, { type: 'text', text: existingText });
        outputBudget = reduceNormalizedStreamEvent(outputBudget, { type: 'reasoning', text: existingReasoning ?? '' });

        const continuationNormalizer = createContinuationDeltaNormalizer(
            existingText,
            CONTINUATION_PREFIX
        );

        let requestUsage: RequestUsage | undefined;
        // A continuation extends the reply, so its request adds to what was already spent.
        const priorUsage = readRequestUsage((target.data as Record<string, unknown> | null | undefined)?.usage);
        // Before running totals, only a single-request reply had a complete measurement.
        const priorUsageTotals = priorUsage?.totals
            ?? (priorUsage?.iteration === 1 ? addUsageTotals(undefined, priorUsage) : undefined);
        const writeCoalescer = createStreamWriteCoalescer({
            recovery: originDb.name ? {
                dbName: originDb.name,
                messageId,
                generationId: newStreamId,
                snapshot: () => ({ text: current.text, reasoning: current.reasoning_text ?? null }),
            } : undefined,
            writeProgress: async () => {
                await persistAssistant({
                    content: current.text,
                    usage: requestUsage,
                    reasoning: current.reasoning_text ?? null,
                    requireCurrent: true,
                });
            },
        });

        const appendTextDelta = (delta: string) => {
            if (!delta) return;
            outputBudget = reduceNormalizedStreamEvent(outputBudget, { type: 'text', text: delta });
            ctx.streamAcc.append(delta, { kind: 'text' });
            current.text += delta;
            writeCoalescer.markDirty(utf8Bytes(delta));
        };

        // Stop aborts synchronously, before the reply is finalized or its view changes owner.
        const drainStoppedText = () => {
            if (!request.ownsView()) return;
            try {
                appendTextDelta(continuationNormalizer.finish('stopped'));
            } catch {
                // Over the output limit: keep the text already accepted.
            }
        };
        continuationAbortController.signal.addEventListener('abort', drainStoppedText, { once: true });

        innerStreamLifecycleStarted = true;
        let skippedImages = 0;
        let finalProgressStarted = false;
        try {
            const events = readContinuationEvents(stream, () => {
                if (ownsThread() && !isStopped()) appendTextDelta(continuationNormalizer.finish('interrupted'));
            });
            for await (const ev of events) {
                if (!ownsThread()) throw new ContinuationOwnershipLost();
                if (ev.type === 'done') {
                    outputBudget = reduceNormalizedStreamEvent(outputBudget, ev);
                    continue;
                }
                if (ev.type === 'usage') {
                    const measured = readMeasuredRequestUsage(ev.usage, ev.requestUsage);
                    if (measured) { requestUsage = { ...measured, iteration: 1, totals: addUsageTotals(priorUsageTotals, ev.usage) }; writeCoalescer.markDirty(); }
                } else if (ev.type === 'reasoning') {
                    outputBudget = reduceNormalizedStreamEvent(outputBudget, ev);
                    if (current.reasoning_text === null) current.reasoning_text = ev.text;
                    else current.reasoning_text += ev.text;
                    ctx.streamAcc.append(ev.text, { kind: 'reasoning' });
                    writeCoalescer.markDirty(utf8Bytes(ev.text));
                } else if (ev.type === 'text') {
                    if (current.pending) {
                        current.pending = false;
                        publishMetadata();
                    }
                    appendTextDelta(continuationNormalizer.push(ev.text));
                } else if (ev.type === 'image') {
                    if (current.pending) {
                        current.pending = false;
                        publishMetadata();
                    }
                    if (assistantFileHashes.length < chatLimits.generatedImages) {
                        imageOwner.assertCurrent();
                        continuationAbortController.signal.throwIfAborted();
                        const blob = ev.url.startsWith('data:image/') ? dataUrlToBlob(ev.url)
                            : /^https?:/.test(ev.url) ? await fetchImageBlob(ev.url, continuationAbortController.signal) : null;
                        if (!ownsThread()) throw new ContinuationOwnershipLost();
                        continuationAbortController.signal.throwIfAborted();
                        imageOwner.assertCurrent();
                        if (!blob) throw new Error('The generated image could not be saved.');
                        const meta = await createOrRefFile(blob, 'gen-image', { assertCurrent() {
                            if (!ownsThread()) throw new ContinuationOwnershipLost();
                            continuationAbortController!.signal.throwIfAborted();
                            imageOwner.assertCurrent();
                        } });
                        if (!ownsThread()) throw new ContinuationOwnershipLost();
                        continuationAbortController.signal.throwIfAborted();
                        imageOwner.assertCurrent();
                        assistantFileHashes.push(meta.hash);
                        const placeholder = `![file-hash:${meta.hash}](${TRANSPARENT_PIXEL_GIF_DATA_URI})`;
                        if (!current.text.includes(placeholder)) appendTextDelta((current.text ? '\n\n' : '') + placeholder);
                        current.file_hashes = [...assistantFileHashes];
                        publishMetadata();
                        writeCoalescer.markDirty(placeholder.length);
                    } else skippedImages++;
                }

                const progress = writeCoalescer.scheduleFlush();
                if (progress) await progress;
            }

            stopHeartbeat();
            if (!request.ownsView()) throw new ContinuationOwnershipLost();
            appendTextDelta(continuationNormalizer.finish());
            if (skippedImages) {
                const note = `\n\n${skippedImages} generated ${skippedImages === 1 ? 'image was' : 'images were'} not saved. This workspace allows ${chatLimits.generatedImages} per reply.`;
                appendTextDelta(note);
                writeCoalescer.markDirty(note.length);
            }
            finalProgressStarted = true;
            await writeCoalescer.flush();

            const stopped =
                isStopped();
            const finalization = await finalizeRequest(request, {
                outcome: stopped ? 'aborted' : 'completed',
                content: current.text,
                reasoning: current.reasoning_text ?? null,
                toolCalls: current.toolCalls ?? null,
                messageError: stopped ? 'stopped' : outputBudget.completionNotice,
            });
            if (finalization.persistenceError || finalization.effectError)
                reportError(
                    finalization.persistenceError ?? finalization.effectError,
                    {
                        code: 'ERR_DB_WRITE_FAILED',
                        tags: { domain: 'chat', stage: 'continue_finalize' },
                    }
                );
        } catch (streamError) {
            continuationAbortController.signal.removeEventListener('abort', drainStoppedText);
            if (!finalProgressStarted && requestUsage) {
                try { await writeCoalescer.flush(); } catch (error) {
                    reportError(error, { code: 'ERR_DB_WRITE_FAILED', tags: { domain: 'chat', stage: 'continue_usage' } });
                }
            }
            stopHeartbeat();
            await writeCoalescer.dispose();
            const ownershipLost = streamError instanceof ContinuationOwnershipLost;
            const e = asAppError(streamError, { code: 'ERR_STREAM_FAILURE' });
            const stopped =
                isStopped();
            const finalization = await finalizeRequest(request, {
                outcome: stopped ? 'aborted' : 'failed',
                error: stopped ? undefined : e,
                failureReason: contextAdmissionFailureReason(e),
                messageError: stopped ? 'stopped' : 'stream_interrupted',
                generationState: stopped ? 'aborted' : 'interrupted',
            });
            if (finalization.persistenceError)
                reportError(finalization.persistenceError, {
                    code: 'ERR_DB_WRITE_FAILED',
                    tags: { domain: 'chat', stage: 'continue_finalize' },
                });
            if (!ownershipLost && !stopped)
                reportError(e, {
                    code: 'ERR_STREAM_FAILURE',
                    tags: {
                        domain: 'chat',
                        threadId: originThreadId,
                        streamId: newStreamId,
                        modelId,
                        stage: 'continue',
                    },
                    toast: true,
                });
        } finally {
            continuationAbortController.signal.removeEventListener('abort', drainStoppedText);
            await writeCoalescer.dispose({ clearRecovery: true });
            if (ctx.abortController.value === continuationAbortController) {
                ctx.abortController.value = null;
            }
            setTimeout(() => {
                if (
                    request.ownsView() &&
                    !ctx.loading.value &&
                    ctx.streamState.finalized
                )
                    ctx.resetStream();
            }, 0);
        }
    } catch (e) {
        if (e instanceof BackgroundTrackerConflict && !isStopped()) {
            request.attached.value = false;
            return;
        }
        if (e instanceof Error && 'backgroundAdmissionUncertain' in e && e.backgroundAdmissionUncertain === true) {
            ctx.onBackgroundAdmissionUncertain?.();
            request.attached.value = false;
            return;
        }
        const setupError =
            e instanceof Error ? e : new Error(String(e));
        const stopped =
            isStopped();
        if (
            stopped &&
            request.stopConfirmation &&
            !(await request.stopConfirmation)
        ) {
            request.attached.value = false;
            return;
        }
        const finalization = await finalizeRequest(request, {
            outcome: stopped ? 'aborted' : 'failed',
            error: stopped ? undefined : setupError,
            failureReason: contextAdmissionFailureReason(e),
            messageError: stopped ? 'stopped' : 'stream_interrupted',
            generationState: stopped ? 'aborted' : 'interrupted',
            persistence:
                backgroundAdmissionStarted && stopped ? 'tracker' : 'request',
        });
        if (finalization.persistenceError)
            reportError(
                err(
                    'ERR_DB_WRITE_FAILED',
                    'Failed to finalize the continued assistant message.',
                    { cause: finalization.persistenceError }
                ),
                { silent: true }
            );
        if (!stopped)
            reportError(setupError, {
                code: 'ERR_INTERNAL',
                tags: { domain: 'chat', op: 'continueMessage' },
            });
    } finally {
        // Canonical projection may already have replaced the tail. Only
        // commit our own settled snapshot while we still own this view.
        const settled = activeCurrent;
        if (settled && request.ownsView() && request.terminal &&
            toRaw(ctx.tailAssistant.value) === settled && !settled.pending) {
            const index = ctx.messages.value.findIndex(message => message.id === settled.id);
            if (index >= 0) ctx.messages.value[index] = { ...settled };
            triggerRef(ctx.tailAssistant);
        }
        // Covers setup failures that happen before the inner stream finally.
        stopHeartbeat?.();

        if (ctx.abortController.value === continuationAbortController) {
            ctx.abortController.value = null;
        }
        if (!innerStreamLifecycleStarted && (activeCurrent || targetMarkedPending)) {
            setTimeout(() => {
                if (
                    request.ownsView() &&
                    !ctx.loading.value &&
                    ctx.streamState.finalized
                ) {
                    ctx.resetStream();
                }
            }, 0);
        }
    }
}
