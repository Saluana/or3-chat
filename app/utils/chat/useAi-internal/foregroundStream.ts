/**
 * @module app/utils/chat/useAi-internal/foregroundStream.ts
 *
 * Purpose:
 * Foreground streaming loop for real-time AI responses. Manages the complete
 * streaming lifecycle including tool execution, multi-turn conversations,
 * and throttled persistence to balance responsiveness with database performance.
 *
 * Responsibilities:
 * - Consume a selected router stream for foreground (non-background) mode
 * - Handle tool calls and execute them via ToolRegistry
 * - Support bounded multi-turn tool loops
 * - Persist assistant content with a throttled cadence
 * - Process reasoning text and image generation separately
 * - Update UI assistant state and track tool call status
 * - Convert generated images to hash references for storage
 *
 * Non-responsibilities:
 * - Hook orchestration before/after (handled by caller)
 * - Background job management (separate module)
 * - Message creation and initial setup
 * - Error reporting and retry logic
 *
 * Architecture:
 * - Single-threaded streaming with async iteration
 * - Tool results appended as separate messages for context window
 * - Throttled writes to reduce IndexedDB pressure
 * - Image blobs stored via createOrRefFile with hash placeholders
 *
 * Invariants:
 * - Tool iterations and saved generated images use the effective chat limits
 * - Stream writes are coalesced by event count, bytes, and elapsed time
 * - Tool calls always tracked in activeToolCalls Map
 */

import { isRef, triggerRef } from 'vue';
import { runForegroundTools } from './foregroundTools';
import { createOrRefFile } from '~/db/files';
import { showConnectorApproval, type ConnectorReviewContext } from '~/utils/connectors/action-review';
import { onConnectorReadInterrupted, offerInterruptedConnectorRead, type ConnectorReadContext } from '~/utils/connectors/read-recovery';
import { connectorUncertainResult } from '~~/shared/chat/cloud-connectors';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import { TOOL_ROUTING_TOOL, parseToolRoutingCall, isRoutingDiscovery, routingDiscoveriesLast, fitRoutingDiscoveries } from '~~/shared/chat/tool-routing';
import type { prepareToolRouting } from '~/utils/chat/tool-routing';
import { prepareOpenRouterRequest } from '~/utils/chat/openrouter-request';
import { readChatToolPreferences } from '~/utils/chat/tool-preferences';
import type { useToolRegistry } from '~/utils/chat/tool-registry';
import { captureChatMediaScope } from '~/utils/chat/media-scope';
import type { ContextRequestPolicy } from '~~/shared/chat/context-budget';
import type { Or3DB } from '~/db/client';
import type { ChatMessage, ToolCall, ToolDefinition } from '~/utils/chat/types';
import type { AiCompletionNotice, AiEvent } from '~~/shared/ai/events';
import type { AiStreamRequest } from '~~/shared/ai/types';
import { dataUrlToBlob, fetchImageBlob } from '~/utils/chat/files';
import { TRANSPARENT_PIXEL_GIF_DATA_URI } from '~/utils/chat/imagePlaceholders';
import {
    ensureUiMessage,
    type UiChatMessage,
} from '~/utils/chat/uiMessages';
import {
    openRouterStreamWithRetry,
    type OpenRouterReasoningConfig,
} from '~/utils/chat/openrouterStream';
import { DEFAULT_CHAT_LIMITS, type ChatLimits } from '~~/shared/chat/chat-limits';
import type { ToolCallInfo } from '~/utils/chat/uiMessages';
import type {
    AssistantPersister,
    OpenRouterMessage,
    ToolResultPayload,
} from './types';
import type { ToolExecutionContext } from '~/utils/chat/types';
import { isReadOnlyTool, snapshotToolDefinitions, toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import {
    projectToolResultBounded,
    utf8Bytes,
} from '~~/shared/chat/tool-limits';
import {
    decideToolCall,
    toolCallFingerprint,
    type ToolLedgerEntry,
} from '~~/shared/chat/tool-ledger';
import { appendForegroundToolResult } from '~/utils/chat/transcript-repository';
import { reportError } from '~/utils/errors';
import { AssistantWriteConflict } from '~/utils/chat/generation-lease';
import { createStreamWriteCoalescer } from './streamWriteCoalescer';
import {
    appendNormalizedAssistantText,
    beginNormalizedIteration,
    createNormalizedStreamState,
    failNormalizedStream,
    finishNormalizedIteration,
    reduceNormalizedStreamEvent,
    settleNormalizedTool,
} from '~~/shared/chat/normalized-stream-reducer';

/**
 * Internal type. Stream accumulator interface for buffering text/reasoning.
 */
type StreamAccumulatorLike = {
    append: (text: string, opts: { kind: 'text' | 'reasoning' }) => void;
};

/**
 * Internal type. Minimal hook interface for emitting stream events.
 */
type HooksLike = {
    doAction: (name: string, ...args: unknown[]) => Promise<unknown>;
};

/**
 * Internal type. Tool execution interface from ToolRegistry.
 */
type ToolRegistryLike = {
    getTool?: ReturnType<typeof useToolRegistry>['getTool'];
    getEnabledDefinitions?: ReturnType<typeof useToolRegistry>['getEnabledDefinitions'];
    executeTool: (
        name: string,
        args: string,
        context?: ToolExecutionContext,
        admission?: { definition: ToolDefinition }
    ) => Promise<{
        result: string | null;
        toolName: string;
        error?: string;
        timedOut: boolean;
    }>;
};

/**
 * Internal type. Vue ref-like interface for reactive values.
 */
type RefLike<T> = { value: T };

type StreamHookDispatcher = {
    dispatch: (name: string, ...args: unknown[]) => void;
    flush: () => Promise<void>;
};

export const MAX_STREAM_HOOK_BACKLOG = 64;
export const STREAM_HOOK_FLUSH_TIMEOUT_MS = 2_000;

function createStreamHookDispatcher(hooks: HooksLike): StreamHookDispatcher {
    type HookJob = { name: string; args: unknown[] };
    const queue: HookJob[] = [];
    const idleWaiters = new Set<() => void>();
    let running = false;

    const resolveIdle = () => {
        if (running || queue.length > 0) return;
        for (const resolve of idleWaiters) resolve();
        idleWaiters.clear();
    };

    const pump = () => {
        if (running) return;
        const next = queue.shift();
        if (!next) {
            resolveIdle();
            return;
        }
        running = true;
        void Promise.resolve(hooks.doAction(next.name, ...next.args))
            .catch(() => {
                /* isolate hook failures from stream consumption */
            })
            .finally(() => {
                running = false;
                pump();
            });
    };

    return {
        dispatch(name: string, ...args: unknown[]) {
            // Bound retained per-token work. Once saturated, discard the oldest
            // queued (not currently executing) hook so recent progress wins.
            if (queue.length >= MAX_STREAM_HOOK_BACKLOG) queue.shift();
            queue.push({ name, args });
            pump();
        },
        async flush() {
            if (!running && queue.length === 0) return;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let idleResolve: (() => void) | undefined;
            await Promise.race([
                new Promise<void>((resolve) => {
                    idleResolve = resolve;
                    idleWaiters.add(resolve);
                }),
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, STREAM_HOOK_FLUSH_TIMEOUT_MS);
                }),
            ]);
            if (timer !== undefined) clearTimeout(timer);
            if (idleResolve) idleWaiters.delete(idleResolve);
            // A permanently slow consumer must not retain all queued payloads or
            // prevent terminal persistence. The active callback stays isolated.
            if (running || queue.length > 0) queue.length = 0;
        },
    };
}

/**
 * Context object required for foreground streaming operations.
 *
 * Purpose:
 * Encapsulates all dependencies for the streaming loop including API configuration,
 * UI state refs, persistence callbacks, and tool execution.
 *
 * Constraints:
 * - assistantId and streamId must be pre-generated
 * - threadId must reference existing thread
 * - abortSignal controls cancellation
 * - activeToolCalls is mutated during tool execution
 */
export type ForegroundStreamContext = {
    chatLimits?: ChatLimits;
    expectedProjectId?: string | null;
    projectContext?: import('~/utils/projects/context').ProjectContextSnapshot | null;
    apiKey: string | null;
    modelId: string;
    orMessages: OpenRouterMessage[];
    modalities: string[];
    reasoning?: OpenRouterReasoningConfig;
    contextPolicy?: ContextRequestPolicy;
    onProviderAccepted?: () => void;
    tools?: ToolDefinition[];
    toolRouting?: Awaited<ReturnType<typeof prepareToolRouting>>;
    abortSignal: AbortSignal;
    assistantId: string;
    parentTurnId?: string;
    streamId: string;
    threadId: string;
    workspaceId?: string;
    /** Captured workspace DB from request admission; owns all transcript writes. */
    originDb?: Or3DB;
    streamAcc: StreamAccumulatorLike;
    hooks: HooksLike;
    toolRegistry: ToolRegistryLike;
    persistAssistant: AssistantPersister;
    assistantFileHashes: string[];
    activeToolCalls: Map<string, ToolCallInfo>;
    tailAssistant: RefLike<UiChatMessage | null>;
    rawMessages: RefLike<ChatMessage[]>;
    toolLedger?: Map<string, ToolLedgerEntry>;
    /**
     * Canonical message byte budget. Set when canonical sync history exists;
     * unset for local-only workspaces (streams keep the larger stream cap).
     */
    outputLimitBytes?: number;
};

type ForegroundInferenceRequest = AiStreamRequest<
    { role: string; content?: unknown },
    ToolDefinition,
    { effort?: string; enabled?: boolean; max_tokens?: number; exclude?: boolean }
>;

/** Host ownership and cancellation remain outside the router request. */
type ForegroundOperationContext = {
    contextPolicy?: ContextRequestPolicy;
    threadId: string;
    messageId: string;
    projectContext?: ForegroundStreamContext['projectContext'];
    expectedProjectId?: string | null;
    onProjectContext: (receipt: import('~~/shared/projects/workspace').ProjectContextReceipt, iterations: unknown[]) => void;
    signal: AbortSignal;
    onProviderAccepted?: () => void;
    filterProviderTools?: (tools: ToolDefinition[]) => Promise<ToolDefinition[]>;
};

type ForegroundInference = (request: ForegroundInferenceRequest, context: ForegroundOperationContext) => AsyncIterable<AiEvent>;

/**
 * `ai.chat.stream:action:*` (action)
 *
 * Purpose:
 * Main foreground streaming loop that processes AI responses in real-time,
 * handling text, reasoning, images, and tool calls with support for multi-turn
 * tool execution.
 *
 * Behavior:
 * 1. Opens the selected router stream with the captured context
 * 2. Processes stream events:
 *    - `text`: Appends to assistant content, emits `ai.chat.stream:action:delta`
 *    - `reasoning`: Tracks separately, emits `ai.chat.stream:action:reasoning`
 *    - `image`: Stores blob, creates hash placeholder, appends to content
 *    - `tool_call`: Queues for execution, updates UI with loading state
 * 3. Throttled persistence every 500ms or 50 chunks
 * 4. On tool calls: executes via ToolRegistry, appends results as tool messages
 * 5. Loops back for additional turns if tools returned results (configured round limit, unlimited by default)
 *
 * Hook Emissions:
 * - `ai.chat.stream:action:delta` - Text chunk received
 *   Payload: `{ threadId, assistantId, streamId, deltaLength, totalLength, chunkIndex }`
 * - `ai.chat.stream:action:reasoning` - Reasoning chunk received
 *   Payload: `{ threadId, assistantId, streamId, reasoningLength }`
 *
 * Constraints:
 * - The workspace and user may limit tool rounds. The default is unlimited.
 * - Images capped at 6 per response
 * - Persists every 500ms OR every 50 chunks (whichever first)
 * - Tool results >500KB get UI summary with truncation notice
 * - Throws on stream error during first iteration
 *
 * Image Handling:
 * - Data URLs and HTTP URLs converted to blobs
 * - Stored via createOrRefFile with hash reference
 * - Uses transparent pixel placeholder in markdown with hash in alt text
 * - Prevents console errors from invalid image URLs
 *
 * Tool Execution Flow:
 * 1. Tool call detected in stream → added to activeToolCalls (loading state)
 * 2. Stream ends → executeTool called for each pending tool
 * 3. Result appended as tool role message via tx.appendMessage
 * 4. Tool result added to orMessages for context window
 * 5. If any tools executed, loop continues for assistant response
 *
 * Non-Goals:
 * - Does not handle background/offline streaming
 * - Does not retry failed streams
 * - Does not validate tool definitions
 *
 * @example
 * ```ts
 * const ctx: ForegroundStreamContext = {
 *   apiKey: 'sk-...',
 *   modelId: 'gpt-4',
 *   orMessages: [{ role: 'user', content: 'Hello' }],
 *   modalities: ['text'],
 *   tools: myToolDefinitions,
 *   abortSignal: controller.signal,
 *   assistantId: 'assistant-123',
 *   streamId: 'stream-456',
 *   threadId: 'thread-789',
 *   streamAcc: { append: (text, opts) => { ... } },
 *   hooks: { doAction: async () => {} },
 *   toolRegistry: { executeTool: async () => ({ result: '', toolName: '', timedOut: false }) },
 *   persistAssistant: async () => '',
 *   assistantFileHashes: [],
 *   activeToolCalls: new Map(),
 *   tailAssistant: { value: null },
 *   rawMessages: { value: [] }
 * };
 *
 * await runForegroundStreamLoop(ctx);
 * ```
 *
 * @see ai.chat.send:action:before for send initiation
 * @see backgroundJobs.ts for background streaming variant
 */
export async function runForegroundStreamLoop(
    ctx: ForegroundStreamContext
): Promise<AiCompletionNotice | undefined> {
    return createForegroundStreamLoop('openrouter', (request, operation) => openRouterStreamWithRetry({
        apiKey: ctx.apiKey,
        model: request.model.modelId,
        orMessages: request.messages as Parameters<typeof openRouterStreamWithRetry>[0]['orMessages'],
        modalities: request.modalities,
        reasoning: request.reasoning as OpenRouterReasoningConfig | undefined,
        tools: request.tools,
        ...operation,
    }))(ctx);
}

/** Bind one adapter to the existing tool and persistence loop. */
export function createForegroundStreamLoop(routerId: string, streamInference: ForegroundInference) {
    return (ctx: ForegroundStreamContext) => runForegroundWithRouter(ctx, routerId, streamInference);
}

const connectorReadPaused = Symbol('connectorReadPaused');

async function runForegroundWithRouter(ctx: ForegroundStreamContext, routerId: string,
    streamInference: ForegroundInference): Promise<AiCompletionNotice | undefined> {
    const chatLimits = ctx.chatLimits ?? DEFAULT_CHAT_LIMITS;
    const imageOwner = captureChatMediaScope(ctx.originDb, ctx.abortSignal, 'write');
    let admittedTools = snapshotToolDefinitions(ctx.tools);
    let normalizedState = createNormalizedStreamState({
        outputLimitBytes: ctx.outputLimitBytes,
    });
    const toolLedger = ctx.toolLedger ?? new Map<string, ToolLedgerEntry>();

    const hasConnectorTools = () => admittedTools?.some(tool => isConnectorToolName(tool.function.name));
    async function pruneConnectorTools() {
        const preferences = !ctx.toolRouting && ctx.originDb
            ? await readChatToolPreferences(ctx.originDb, ctx.threadId) : undefined;
        const available = ctx.toolRouting ? await ctx.toolRouting.revalidateDirectTools()
            : preferences && ctx.toolRegistry.getEnabledDefinitions?.({
                workspaceId: ctx.workspaceId ?? null, threadId: ctx.threadId,
            }, preferences);
        admittedTools = admittedTools?.filter(tool => !isConnectorToolName(tool.function.name) ||
            available?.some(current => toolDefinitionEquals(current, tool)));
        ctx.abortSignal.throwIfAborted();
    }
    while (normalizedState.terminal === 'active') {
        ctx.abortSignal.throwIfAborted();
        if (!ctx.toolRouting && hasConnectorTools()) await pruneConnectorTools();
        normalizedState = beginNormalizedIteration(normalizedState);
        const streamHooks = createStreamHookDispatcher(ctx.hooks);

        const rawAssistant: ChatMessage = {
            role: 'assistant',
            content: '',
            id: ctx.assistantId,
            stream_id: ctx.streamId,
            reasoning_text: null,
        };

        if (normalizedState.iteration === 1) {
            ctx.rawMessages.value.push(rawAssistant);
            const uiAssistant = ensureUiMessage(rawAssistant);
            uiAssistant.pending = true;
            ctx.tailAssistant.value = uiAssistant;
        }

        const current = ctx.tailAssistant.value || ensureUiMessage(rawAssistant);
        // The shallow tail doubles as the latest persistence snapshot. Publish
        // metadata explicitly, leaving token rendering to the accumulator.
        function publishMetadata() {
            if (isRef(ctx.tailAssistant) && ctx.tailAssistant.value === current)
                triggerRef(ctx.tailAssistant);
        }

        const stream = streamInference({
            model: { routerId, modelId: ctx.modelId },
            messages: ctx.orMessages,
            modalities: ctx.modalities,
            reasoning: ctx.reasoning,
            tools: admittedTools?.length ? admittedTools : undefined,
        }, {
            contextPolicy: ctx.contextPolicy ? { ...ctx.contextPolicy,
                measuredUsage: normalizedState.requestUsage ?? ctx.contextPolicy.measuredUsage } : undefined,
            threadId: ctx.threadId,
            messageId: ctx.assistantId,
            projectContext: ctx.projectContext,
            expectedProjectId: ctx.expectedProjectId,
            onProjectContext: (receipt, iterations) => {
                if (ctx.tailAssistant.value === current) {
                    current.data = { ...current.data, project_context: receipt, project_context_iterations: iterations };
                    publishMetadata();
                }
                const row = ctx.rawMessages.value.find(row => row.id === ctx.assistantId);
                if (row) row.data = { ...row.data, project_context: receipt, project_context_iterations: iterations };
            },
            signal: ctx.abortSignal,
            onProviderAccepted: ctx.onProviderAccepted,
            filterProviderTools: hasConnectorTools() ? async tools => {
                if (hasConnectorTools()) await pruneConnectorTools();
                return tools.filter(tool => !isConnectorToolName(tool.function.name) ||
                    admittedTools?.some(admitted => admitted.function.name === tool.function.name));
            } : undefined,
        });

        // Provider context is iteration-local. `current.text` remains cumulative
        // for the UI and durable assistant row across the whole tool loop.
        const writeCoalescer = createStreamWriteCoalescer({
            recovery: ctx.originDb?.name ? {
                dbName: ctx.originDb.name,
                messageId: ctx.assistantId,
                generationId: ctx.streamId,
                snapshot: () => ({ text: current.text, reasoning: current.reasoning_text ?? null }),
            } : undefined,
            writeProgress: async () => {
                await ctx.persistAssistant({
                    content: current.text,
                    usage: normalizedState.requestUsage,
                    reasoning: current.reasoning_text ?? null,
                    toolCalls: current.toolCalls ?? undefined,
                    requireCurrent: true,
                });
            },
        });
        const pendingToolCalls: ToolCall[] = [];
        let providerState: Record<string, unknown>[] = [];
        let skippedImages = 0;
        let finalProgressStarted = false;
        let lostOwnership = false;

        try {
            for await (const ev of stream) {
                ctx.abortSignal.throwIfAborted();
                normalizedState = reduceNormalizedStreamEvent(normalizedState, ev);
                if (ev.type === 'provider_state') {
                    providerState = ev.items;
                } else if (ev.type === 'usage') {
                    if (normalizedState.requestUsage) writeCoalescer.markDirty();
                } else if (ev.type === 'tool_call') {
                    // Tool call detected - enqueue for execution after stream closes
                    current.pending = false;

                    const toolCall = ev.tool_call;
                    const previousReceipt = ctx.activeToolCalls.get(toolCall.id)?.executionReceipt;

                    // Add tool call to tracking with loading status
                    ctx.activeToolCalls.set(toolCall.id, {
                        id: toolCall.id,
                        name: toolCall.function.name,
                        status: 'loading',
                        text_offset: current.text.length,
                        executionReceipt: previousReceipt,
                        args: toolCall.function.arguments,
                        fingerprint: toolCallFingerprint(
                            toolCall.function.name,
                            toolCall.function.arguments
                        ),
                    });

                    // Update UI with loading state
                    current.toolCalls = Array.from(
                        ctx.activeToolCalls.values()
                    );
                    publishMetadata();

                    pendingToolCalls.push(toolCall);
                    writeCoalescer.markDirty(
                        toolCall.function.name.length +
                            toolCall.function.arguments.length
                    );
                } else if (ev.type === 'reasoning') {
                    current.reasoning_text = normalizedState.reasoningText;
                    ctx.streamAcc.append(ev.text, { kind: 'reasoning' });
                    streamHooks.dispatch(
                        'ai.chat.stream:action:reasoning',
                        ev.text,
                        {
                            threadId: ctx.threadId,
                            assistantId: ctx.assistantId,
                            streamId: ctx.streamId,
                            reasoningLength: current.reasoning_text.length || 0,
                        }
                    );
                    writeCoalescer.markDirty(utf8Bytes(ev.text));
                } else if (ev.type === 'text') {
                    const delta = ev.text;
                    ctx.streamAcc.append(delta, { kind: 'text' });
                    current.text = normalizedState.cumulativeText;
                    if (current.pending) {
                        current.pending = false;
                        publishMetadata();
                    }
                    streamHooks.dispatch(
                        'ai.chat.stream:action:delta',
                        delta,
                        {
                            threadId: ctx.threadId,
                            assistantId: ctx.assistantId,
                            streamId: ctx.streamId,
                            deltaLength: delta.length,
                            totalLength: normalizedState.cumulativeText.length,
                            chunkIndex: normalizedState.chunks - 1,
                        }
                    );
                    writeCoalescer.markDirty(utf8Bytes(delta));
                } else if (ev.type === 'image') {
                    if (current.pending) {
                        current.pending = false;
                        publishMetadata();
                    }
                    if (ctx.assistantFileHashes.length < chatLimits.generatedImages) {
                        imageOwner.assertCurrent();
                        const blob = ev.url.startsWith('data:image/') ? dataUrlToBlob(ev.url)
                            : /^https?:/.test(ev.url) ? await fetchImageBlob(ev.url, ctx.abortSignal) : null;
                        imageOwner.assertCurrent();
                        if (!blob) throw new Error('The generated image could not be saved.');
                        const meta = await createOrRefFile(blob, 'gen-image', imageOwner);
                        imageOwner.assertCurrent();
                        ctx.assistantFileHashes.push(meta.hash);
                        const placeholder = `![file-hash:${meta.hash}](${TRANSPARENT_PIXEL_GIF_DATA_URI})`;
                        if (!current.text.includes(placeholder)) {
                            const delta = (current.text ? '\n\n' : '') + placeholder;
                            normalizedState = appendNormalizedAssistantText(normalizedState,
                                delta,
                                { iterationText: (normalizedState.iterationText ? '\n\n' : '') + placeholder });
                            ctx.streamAcc.append(delta, { kind: 'text' });
                            current.text = normalizedState.cumulativeText;
                        }
                        current.file_hashes = [...ctx.assistantFileHashes];
                        publishMetadata();
                        writeCoalescer.markDirty(placeholder.length);
                    } else skippedImages++;
                } else {
                    continue;
                }

                ctx.abortSignal.throwIfAborted();
                const progress = writeCoalescer.scheduleFlush();
                if (progress) await progress;
                ctx.abortSignal.throwIfAborted();
            }

            // A short or non-text-only stream still reaches durable storage.
            ctx.abortSignal.throwIfAborted();
            if (skippedImages) {
                const note = `\n\n${skippedImages} generated ${skippedImages === 1 ? 'image was' : 'images were'} not saved. This workspace allows ${chatLimits.generatedImages} per reply.`;
                normalizedState = appendNormalizedAssistantText(normalizedState, note);
                ctx.streamAcc.append(note, { kind: 'text' });
                current.text = normalizedState.cumulativeText;
                writeCoalescer.markDirty(note.length);
            }
            finalProgressStarted = true;
            await writeCoalescer.flush();
            ctx.abortSignal.throwIfAborted();

            await streamHooks.flush();
            ctx.abortSignal.throwIfAborted();

            if (pendingToolCalls.length > 0) {
                const admittedByName = new Map(admittedTools?.map(tool => [tool.function.name, tool]));
                const routing = admittedByName.has(TOOL_ROUTING_TOOL) ? ctx.toolRouting : undefined;
                const iterationCalls = routing ? routingDiscoveriesLast(pendingToolCalls) : pendingToolCalls;
                const toolResultsForNextLoop: ToolResultPayload[] = [];
                const assistantMessage: OpenRouterMessage = {
                    role: 'assistant',
                    content: [{ type: 'text', text: normalizedState.iterationText }],
                    ...(providerState.length ? { _openai_reasoning: providerState } : {}),
                    tool_calls: iterationCalls.map((toolCall) => ({
                        id: toolCall.id,
                        type: 'function' as const,
                        function: {
                            name: toolCall.function.name,
                            arguments: toolCall.function.arguments,
                        },
                    })),
                };
                const toolMessage = ({ call, result }: ToolResultPayload): OpenRouterMessage => ({
                    role: 'tool', tool_call_id: call.id, name: call.function.name,
                    content: [{ type: 'text', text: result }],
                });
                const continuationPolicy = ctx.contextPolicy && { ...ctx.contextPolicy,
                    measuredUsage: normalizedState.requestUsage ?? ctx.contextPolicy.measuredUsage };
                const decide = (call: ToolCall) => decideToolCall(toolLedger.get(call.id), { id: call.id, ...call.function });
                const replayError = (call: ToolCall, decision: Exclude<ReturnType<typeof decide>, { action: 'execute' | 'replay' }>) =>
                    decision.action === 'conflict' ? `Tool call ID "${call.id}" was reused with different arguments.`
                        : decision.action === 'running' ? `Tool call "${call.id}" may already have executed; refusing replay.` : decision.error;
                const toolErrorResult = (call: ToolCall, error: string) => `Error executing tool "${call.function.name}": ${error}`;
                let discoveries: Map<string, string> | undefined;
                // Consecutive rounds can have the same text offset. Save the
                // order sent to the provider, including within each round.
                const textOffset = current.text.length;
                const toolRound = normalizedState.iteration - 1;
                for (const [position, call] of iterationCalls.entries()) {
                    const state = ctx.activeToolCalls.get(call.id);
                    if (state) ctx.activeToolCalls.set(call.id, {
                        ...state, text_offset: textOffset, tool_round: toolRound, tool_round_position: position,
                    });
                }
                current.toolCalls = Array.from(ctx.activeToolCalls.values());
                publishMetadata();

                const supportsParallel = (call: ToolCall) => {
                    const { name, arguments: json } = call.function;
                    if (!admittedByName.has(name)) return false;
                    const route = name === TOOL_ROUTING_TOOL ? parseToolRoutingCall(json) : undefined;
                    if (name === TOOL_ROUTING_TOOL && (!routing || route?.action !== 'call')) return false;
                    const target = route?.action === 'call' ? route.name : name;
                    const allows = ctx.toolRegistry.getTool?.(target)?.supportsParallel;
                    if (!allows) return false;
                    try { return allows(route?.action === 'call' ? route.arguments : JSON.parse(json)); }
                    catch { return false; }
                };
                await runForegroundTools(iterationCalls, supportsParallel, async (toolCall, index, journal) => {
                    ctx.abortSignal.throwIfAborted();
                    const admittedDefinition = admittedByName.get(toolCall.function.name);
                    if (!admittedDefinition) {
                        const error = `Tool "${toolCall.function.name}" was not advertised for this request.`;
                        const fingerprint = toolCallFingerprint(
                            toolCall.function.name,
                            toolCall.function.arguments
                        );
                        ctx.activeToolCalls.set(toolCall.id, {
                            id: toolCall.id,
                            name: toolCall.function.name,
                            status: 'error',
                            outcome: 'failed',
                            args: toolCall.function.arguments,
                            error,
                            fingerprint,
                            completedAt: Date.now(),
                            text_offset: textOffset,
                            tool_round: toolRound,
                            tool_round_position: index,
                        });
                        current.toolCalls = Array.from(ctx.activeToolCalls.values());
                        publishMetadata();
                        const projectedError = projectToolResultBounded(error);
                        await appendForegroundToolResult({
                            threadId: ctx.threadId,
                            turnId: ctx.parentTurnId ?? ctx.assistantId,
                            parentAssistantId: ctx.assistantId,
                            generationId: ctx.streamId,
                            call: toolCall,
                            fingerprint,
                            status: 'error',
                            durableResult: projectedError.durable,
                            error,
                            ...(ctx.originDb ? { db: ctx.originDb } : {}),
                        });
                        await ctx.persistAssistant({
                            content: current.text,
                            reasoning: current.reasoning_text ?? null,
                            toolCalls: current.toolCalls,
                        });
                        toolResultsForNextLoop[index] = { call: toolCall, result: error };
                        normalizedState = settleNormalizedTool(
                            normalizedState,
                            toolCall.id,
                            { status: 'error', error }
                        );
                        return;
                    }
                    const decision = decide(toolCall);
                    const toolRouting = toolCall.function.name === TOOL_ROUTING_TOOL ? routing : undefined;
                    const routed = toolCall.function.name === TOOL_ROUTING_TOOL ? parseToolRoutingCall(toolCall.function.arguments) : undefined;
                    if (toolRouting && isRoutingDiscovery(toolCall) && !discoveries) {
                        const calls = iterationCalls.slice(index).filter(isRoutingDiscovery);
                        const results = new Map<string, string>();
                        for (const call of calls) {
                            const candidate = call === toolCall ? decision : decide(call);
                            const result = candidate.action === 'execute' ? await toolRouting.discover(call.function.arguments)
                                : candidate.action === 'replay' ? await toolRouting.replayDiscovery(call.function.arguments, candidate.result)
                                    : toolErrorResult(call, replayError(call, candidate));
                            results.set(call.id, result);
                        }
                        discoveries = continuationPolicy ? await fitRoutingDiscoveries(results, candidate =>
                            prepareOpenRouterRequest({ model: ctx.modelId, modalities: ctx.modalities, reasoning: ctx.reasoning,
                                projectContext: ctx.projectContext, tools: admittedTools, contextPolicy: continuationPolicy,
                                signal: ctx.abortSignal, orMessages: [...ctx.orMessages, assistantMessage,
                                    ...toolResultsForNextLoop.map(toolMessage), ...calls.map(call =>
                                        toolMessage({ call, result: projectToolResultBounded(candidate.get(call.id)!).model }))],
                            })) : results;
                    }
                    let interruptedRead: Parameters<typeof offerInterruptedConnectorRead>[0] | undefined;
                    let execution: Awaited<ReturnType<ToolRegistryLike['executeTool']>>;
                    if (decision.action === 'replay') {
                        execution = { result: discoveries?.get(toolCall.id) ?? decision.result,
                            toolName: toolCall.function.name, timedOut: false };
                    } else if (decision.action !== 'execute') {
                        execution = {
                            result: null, toolName: toolCall.function.name, timedOut: false,
                            error: replayError(toolCall, decision),
                        };
                    } else {
                        await journal('start', async () => {
                            ctx.abortSignal.throwIfAborted();
                            // The assistant row is the durable execution journal.
                            // If the browser disappears or later writes fail, Retry
                            // must still see that this call may have executed.
                            ctx.activeToolCalls.set(toolCall.id, {
                                ...ctx.activeToolCalls.get(toolCall.id)!,
                                executionReceipt: {
                                    state: 'running', argumentFingerprint: decision.fingerprint, startedAt: Date.now(),
                                    readOnly: toolRouting ? toolRouting.isReadOnly(routed) : isReadOnlyTool(admittedDefinition),
                                },
                            });
                            current.toolCalls = Array.from(ctx.activeToolCalls.values());
                            publishMetadata();
                            await ctx.persistAssistant({ content: current.text,
                                reasoning: current.reasoning_text ?? null, toolCalls: current.toolCalls, requireCurrent: true });
                            ctx.abortSignal.throwIfAborted();
                            toolLedger.set(toolCall.id, {
                                callId: toolCall.id,
                                name: toolCall.function.name,
                                argumentFingerprint: decision.fingerprint,
                                state: 'running',
                            });
                        });
                        const context: ConnectorReadContext & ConnectorReviewContext = {
                            projectId: ctx.projectContext?.projectId ?? null,
                            subject: null,
                            workspaceId: ctx.workspaceId ?? null,
                            threadId: ctx.threadId,
                            messageId: ctx.assistantId,
                            callId: toolCall.id,
                            requestId: ctx.streamId,
                            abortSignal: ctx.abortSignal,
                            generatedImageLimit: Math.max(0, chatLimits.generatedImages - ctx.assistantFileHashes.length),
                            [showConnectorApproval]: async preview => {
                                ctx.abortSignal.throwIfAborted();
                                ctx.activeToolCalls.set(toolCall.id, { ...ctx.activeToolCalls.get(toolCall.id)!, result: preview });
                                const toolCalls = Array.from(ctx.activeToolCalls.values());
                                await ctx.persistAssistant({ content: current.text,
                                    reasoning: current.reasoning_text ?? null, toolCalls, requireCurrent: true });
                                current.toolCalls = toolCalls;
                                publishMetadata();
                            },
                            [onConnectorReadInterrupted]: read => {
                                interruptedRead = { ...read, argumentFingerprint: decision.fingerprint };
                            },
                            parentModel: {
                                model: ctx.modelId,
                                thinking: Boolean(ctx.reasoning),
                                reasoningEffort: ctx.reasoning?.effort ?? null,
                            },
                        };
                        execution = toolRouting
                            ? await toolRouting.execute(toolCall.function.arguments, context, discoveries?.get(toolCall.id))
                            : await ctx.toolRegistry.executeTool(
                            toolCall.function.name,
                            toolCall.function.arguments,
                            context,
                            { definition: admittedDefinition }
                        );
                        // Keep the execution receipt unresolved until both
                        // persistence boundaries below acknowledge the result.
                    }

                    let toolResultText: string;
                    let toolStatus: 'complete' | 'error' = 'complete';
                    if (execution.error) {
                        toolStatus = 'error';
                        toolResultText = toolErrorResult(toolCall, execution.error);
                        console.warn('[useChat] tool execution error', {
                            tool: toolCall.function.name,
                            error: execution.error,
                            timedOut: execution.timedOut,
                        });
                    } else {
                        toolResultText = execution.result || '';
                    }
                    const projectedResult = projectToolResultBounded(toolResultText);
                    const uncertainConnectorWrite = isConnectorToolName(routed?.action === 'call' ? routed.name : toolCall.function.name) &&
                        execution.result === connectorUncertainResult();

                    const completedTool: ToolCallInfo = {
                        id: toolCall.id,
                        name: toolCall.function.name,
                        status: toolStatus,
                        outcome: uncertainConnectorWrite ? 'unresolved'
                            : ctx.abortSignal.aborted ? 'canceled'
                            : execution.timedOut ? 'timed_out'
                            : execution.error ? 'failed' : 'completed',
                        executionReceipt: ctx.activeToolCalls.get(toolCall.id)?.executionReceipt,
                        args: toolCall.function.arguments,
                        result:
                            toolStatus === 'complete'
                                ? projectedResult.ui
                                : undefined,
                        error: toolStatus === 'error'
                            ? execution.error
                            : undefined,
                        fingerprint: decision.fingerprint,
                        completedAt: Date.now(),
                        text_offset: textOffset,
                        tool_round: toolRound,
                        tool_round_position: index,
                    };

                    await journal('finish', async () => {
                        // Keep the running presentation until both writes acknowledge
                        // completion. Publishing inline JSON here briefly mounts source
                        // controls/cards before storage replaces it with a reference.
                        try {
                            const savedResult = await appendForegroundToolResult({
                                threadId: ctx.threadId,
                                turnId: ctx.parentTurnId ?? ctx.assistantId,
                                parentAssistantId: ctx.assistantId,
                                generationId: ctx.streamId,
                                call: toolCall,
                                fingerprint: decision.fingerprint,
                                status: toolStatus,
                                durableResult: projectedResult.durable,
                                error: execution.error,
                                ...(ctx.originDb ? { db: ctx.originDb } : {}),
                            });

                            const retainedResult = (savedResult.data as Record<string, unknown> | null)?.content;
                            if (typeof retainedResult === 'string' && retainedResult.startsWith('or3-tool-result:v1/')) {
                                projectedResult.durable = retainedResult;
                                completedTool.result = retainedResult;
                            }

                            // Both writes must be durable before the next request.
                            const receipt = completedTool.executionReceipt;
                            if (receipt) completedTool.executionReceipt = { ...receipt,
                                state: uncertainConnectorWrite || ctx.abortSignal.aborted || execution.timedOut ? 'unresolved' : 'settled' };
                            const completedToolCalls = Array.from(ctx.activeToolCalls.values(), call =>
                                call.id === toolCall.id ? completedTool : call);
                            await ctx.persistAssistant({
                                content: current.text,
                                reasoning: current.reasoning_text ?? null,
                                toolCalls: completedToolCalls,
                                requireCurrent: true,
                            });
                            ctx.activeToolCalls.set(toolCall.id, completedTool);
                            current.toolCalls = completedToolCalls;
                            publishMetadata();
                        } catch (persistenceError) {
                            const error = 'The tool executed, but its result could not be saved. Its outcome is unresolved. Continue chatting; do not retry this operation automatically.';
                            ctx.activeToolCalls.set(toolCall.id, {
                                ...ctx.activeToolCalls.get(toolCall.id)!, status: 'error',
                                outcome: 'unresolved', result: undefined, error,
                                executionReceipt: ctx.activeToolCalls.get(toolCall.id)?.executionReceipt
                                    ? { ...ctx.activeToolCalls.get(toolCall.id)!.executionReceipt!, state: 'unresolved' } : undefined,
                            });
                            current.toolCalls = Array.from(ctx.activeToolCalls.values());
                            publishMetadata();
                            toolLedger.set(toolCall.id, { callId: toolCall.id, name: toolCall.function.name,
                                argumentFingerprint: decision.fingerprint, state: 'running' });
                            throw persistenceError;
                        }
                    });
                    if (decision.action === 'execute') toolLedger.set(toolCall.id, {
                        callId: toolCall.id, name: toolCall.function.name,
                        argumentFingerprint: decision.fingerprint,
                        state: execution.error ? 'failed' : 'completed',
                        result: execution.result ?? undefined, error: execution.error,
                    });

                    toolResultsForNextLoop[index] = { call: toolCall, result: projectedResult.model };
                    normalizedState = settleNormalizedTool(
                        normalizedState,
                        toolCall.id,
                        toolStatus === 'complete'
                            ? { status: 'complete', result: ctx.activeToolCalls.get(toolCall.id)?.result ?? projectedResult.ui }
                            : { status: 'error', error: execution.error }
                    );
                    if (interruptedRead && execution.error && !ctx.abortSignal.aborted) {
                        // Keep the offer in the originating chat even if browser handoff storage is full.
                        offerInterruptedConnectorRead(interruptedRead);
                        throw connectorReadPaused;
                    }
                });

                ctx.orMessages.push(assistantMessage, ...toolResultsForNextLoop.map(toolMessage));

                pendingToolCalls.length = 0;
                const iterationResult = finishNormalizedIteration(
                    normalizedState,
                    chatLimits.toolIterations
                );
                normalizedState = iterationResult.state;
                continue;
            }
            normalizedState = finishNormalizedIteration(
                normalizedState,
                chatLimits.toolIterations
            ).state;
        } catch (streamError) {
            lostOwnership = streamError instanceof AssistantWriteConflict;
            // A malformed/interrupted stream may have exposed loading tool
            // metadata before execution. Finalization must never save a spinner.
            for (const [id, call] of ctx.activeToolCalls) {
                if (call.status !== 'loading' && call.status !== 'pending') continue;
                const uncertain = toolLedger.get(id)?.state === 'running';
                ctx.activeToolCalls.set(id, { ...call, status: 'error', completedAt: Date.now(),
                    executionReceipt: call.executionReceipt ? { ...call.executionReceipt, state: uncertain ? 'unresolved' : 'settled' } : undefined,
                    outcome: uncertain ? 'unresolved' : ctx.abortSignal.aborted ? 'canceled' : 'failed',
                    error: uncertain ? 'Tool execution was interrupted; its outcome is uncertain. Do not retry automatically.'
                        : ctx.abortSignal.aborted ? 'Tool call canceled. You can continue chatting.'
                        : 'The tool request was interrupted before execution. You can continue chatting.',
                });
            }
            current.toolCalls = Array.from(ctx.activeToolCalls.values());
            publishMetadata();
            if (streamError === connectorReadPaused) return normalizedState.completionNotice;
            normalizedState = failNormalizedStream(normalizedState, streamError);
            await streamHooks.flush();
            if (normalizedState.iteration > 1) {
                console.warn('[useChat] Stream error during tool loop', streamError);
            }
            throw streamError;
        } finally {
            try {
                if (!lostOwnership && !finalProgressStarted && normalizedState.requestUsage) {
                    await writeCoalescer.flush().catch((error) => {
                        if (error instanceof AssistantWriteConflict) throw error;
                        reportError(error, { code: 'ERR_DB_WRITE_FAILED', tags: { domain: 'chat', stage: 'foreground_usage' } });
                    });
                }
            } finally {
                await writeCoalescer.dispose({ clearRecovery: true });
            }
        }
    }
    return normalizedState.completionNotice;
}
