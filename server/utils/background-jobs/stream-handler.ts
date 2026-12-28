import { isModelHidden } from '~~/shared/ai/workspace-models';
import { TOOL_ROUTING_TOOL, toolsWithToolRouting, isRoutableTool, parseToolRoutingCall, describeRoutingAction,
    routingLookupResult, recentlyCalledRoutingActions, toolRoutingAdmission, invalidRoutingCall, unknownRoutedAction,
    isRoutingDiscovery, routingDiscoveriesLast, fitRoutingDiscoveries, readDiscoveredToolNames, type ToolRoutingAdmission } from '~~/shared/chat/tool-routing';
import { retainBackgroundToolResult } from './history';
import { parseToolResultArtifact } from '~~/shared/chat/tool-result-artifact';
import { getChatJobExecution } from './types';
import { serializeError, normalizeError, presentError, parseRetryAfter } from '~~/shared/errors';
import { OpenRouterStreamError, normalizeProviderResponseError } from '~~/shared/openrouter/errors';
import { attachRequestUsage, captureUsagePrefix, type UsagePrefix } from '~~/shared/chat/request-usage';
import { normalizeOpenAiUsage } from '~~/shared/ai/events';
import { readRequestUsage } from '~~/shared/chat/compaction';
import type { CountableChatMessage, ContextRequestPolicy } from '~~/shared/chat/context-budget';
import { captureContextEnvelope } from '~~/shared/chat/context-budget';
import { resolveServerContextPolicy, admitServerProviderBody, admitBackgroundProviderBody } from '../chat/context-admission';
import { countTokensApprox } from '~/utils/chat/tokens';
/**
 * @module server/utils/background-jobs/stream-handler
 *
 * Purpose:
 * Orchestrates background streaming jobs when the client disconnects.
 * This module bridges OpenRouter SSE streams with job persistence, live
 * viewer updates, and server-side notifications.
 *
 * Responsibilities:
 * - Start background jobs and spawn streaming loops.
 * - Consume SSE streams and persist incremental updates.
 * - Emit live updates to connected viewers.
 * - Emit completion or error notifications when no viewers remain.
 *
 * Non-Goals:
 * - Client HTTP response streaming.
 * - Provider selection logic beyond using the configured provider.
 *
 * Constraints:
 * - Runs on the server only.
 * - Uses OpenRouter SSE payload format.
 */

import { useRuntimeConfig } from '#imports';
import type {
    BackgroundJob,
    BackgroundJobExecution,
    BackgroundJobProvider,
    DurableBackgroundJobProvider,
    TerminalGenerationSnapshot,
} from '../background-jobs/types';
import {
    getBackgroundJobEncryptionKey,
    getJobProvider,
    isBackgroundStreamingEnabled,
} from '../background-jobs/store';
import { encryptBackgroundCredential } from './crypto';
import { createDurableTools } from './tool-plugins';
import { matchesReceipt, planDurableBatch, runDurableBatch, resumableCall, type Outcome } from './durable-tools';
import { getScopedAdmissionKey, hasAdmissionCancelled } from './admission-cancels';
import { AdmissionCancelledError } from './types';
import { claimAndRunBackgroundJob } from './lifecycle';
import { supportsClientToolHandoff, supportsDelegationCoordination, supportsDelegationHistory, supportsDurableBackgroundJobs } from './capabilities';
import { DelegationPreparationError, prepareDelegationWait } from './delegation-prepare';
import { getSyncGatewayAdapter } from '../../sync/gateway/registry';
import { getShutdownRuntime } from '../shutdown/runtime';
import { parseOpenRouterSSE, type StreamedFieldMode } from '~~/shared/openrouter/parseOpenRouterSSE';
import { getNotificationEmitter } from '../notifications/registry';
import {
    emitJobDelta,
    emitJobReasoningDelta,
    emitJobStatus,
    hasJobViewers,
    initJobLiveState,
    pauseJobLiveState,
} from './viewers';
import { logBackgroundEvent } from './logging';
import type { ToolCall, ToolDefinition } from '~/utils/chat/types';
import { CONNECTOR_TOOLS_UNAVAILABLE, executeServerTool, getServerTool, hasReservedConnectorTools } from '../chat/tool-registry';
import { createOpenRouterClient, fetchOpenRouterCatalog } from '~~/shared/openrouter';
import { DEFAULT_CHAT_LIMITS } from '~~/shared/chat/chat-limits';
import { decodeOpenAiResponseStream } from '~~/shared/openai/responses';
import { openChatUpstream } from '../ai/chat-router';
import { isOpenAiModel } from '~~/shared/openai/models';
import { encodeProviderRequest } from '~~/shared/ai/provider-body';
import {
    emitBackgroundJobWebhookEvent,
    emitMessageCompletedWebhookEvent,
} from '../webhooks/hook-emissions';
import { snapshotToolDefinitions, toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { validateToolDefinitions } from '~~/shared/chat/tool-schema';
import { sensitiveValueMetadata } from '~~/shared/logging/sensitive-metadata';
import {
    MAX_CANONICAL_MESSAGE_OUTPUT_BYTES,
    projectToolResult,
    projectToolResultBounded,
    utf8Bytes,
} from '~~/shared/chat/tool-limits';
import {
    decideToolCall,
    toolCallFingerprint,
    type ToolLedgerEntry,
} from '~~/shared/chat/tool-ledger';
import {
    beginNormalizedIteration,
    createNormalizedStreamState,
    finishNormalizedIteration,
    reduceNormalizedStreamEvent,
    settleNormalizedTool,
} from '~~/shared/chat/normalized-stream-reducer';
import { canonicalToolResult } from '~~/shared/chat/canonical-tool-transcript';
import {
    readResponseTextWithIdleDeadline,
    withIdleWatchdog, DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS, OpenRouterTimeoutError,
} from '~~/shared/openrouter/deadlines';
import { sendWithAffordableReply } from '~~/shared/openrouter/credit-retry';
import { classifyDelegationDispatchFailure } from './model-dispatch';
import { DelegationDefaultsSchema, DelegationDispatchSchema } from '~~/shared/chat/delegation-checkpoint';
import { DELEGATE_CHAT_TOOL } from '~~/shared/chat/delegation';
import { prepareBackgroundHistory } from './admission-history';
import {
    assertBackgroundHistoryProvider,
    reconcileBackgroundJobHistory,
} from './history';
import { createContinuationDeltaNormalizer, readContinuationEvents } from '~~/shared/chat/continuation';
import { canonicalHistoryContext } from '../chat/canonical-history-context';
import { createHistoryRetrievalService } from '~~/shared/chat/history-retrieval';
import { HISTORY_TOOL_NAMES } from '~~/shared/chat/history-tools';

function durableResultText(outcome: { error?: string; result?: string }): string {
    return outcome.error ?? outcome.result ?? '';
}

function createAbortError(message = 'Job aborted by user'): Error {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

function isBackgroundJobLeaseLost(error: unknown): boolean {
    return (
        error instanceof Error &&
        (error.name === 'BackgroundJobLeaseLostError' ||
            error.message === 'Background job lease was superseded')
    );
}

function createBackgroundJobLeaseLostError(): Error {
    const error = new Error('Background job lease was superseded');
    error.name = 'BackgroundJobLeaseLostError';
    return error;
}

function isForcedFunctionToolChoice(
    value: unknown
): value is { type: 'function'; function: { name: string } } {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const candidate = value as Record<string, unknown>;
    if (candidate.type !== 'function') return false;
    const fn = candidate.function;
    if (!fn || typeof fn !== 'object' || Array.isArray(fn)) return false;
    const name = (fn as Record<string, unknown>).name;
    return typeof name === 'string' && name.length > 0;
}

async function assertJobNotAborted(params: {
    provider: BackgroundJobProvider;
    jobId: string;
    abortSignal?: AbortSignal;
}): Promise<void> {
    if (params.abortSignal?.aborted) {
        throw createAbortError();
    }
    if (params.provider.checkJobAborted) {
        const aborted = await params.provider.checkJobAborted(params.jobId);
        if (aborted) {
            throw createAbortError();
        }
    }
}

/** Persist evidence after authorization and immediately before the paid request. */
async function beginModelDispatch(jobId: string, context: BackgroundStreamParams, provider: BackgroundJobProvider) {
    const execution = context.execution;
    const recoveryPolicy: unknown = execution?.delegationRecoveryPolicy;
    if (!execution) return;
    if (!context.leaseOwner) {
        if (recoveryPolicy !== undefined) throw new Error('Durable model dispatch is unavailable.');
        return;
    }
    if (recoveryPolicy === undefined) {
        if (execution.modelDispatch === 'started')
            throw Object.assign(new Error('Model request outcome is unknown.'), { code: 'ERR_MODEL_OUTCOME_UNKNOWN', retryable: false });
        const started = { ...execution, modelDispatch: 'started' as const };
        if (!await provider.updateJobExecution?.(jobId, started, context.leaseOwner))
            throw createBackgroundJobLeaseLostError();
        context.execution = started;
        return;
    }
    if (recoveryPolicy !== 'v1' || !context.leaseOwner || !provider.beginDelegationDispatch)
        throw new Error('Durable model dispatch is unavailable.');
    if (execution.delegationDispatch !== undefined)
        throw Object.assign(new Error('Model request outcome is unknown.'), { code: 'ERR_MODEL_OUTCOME_UNKNOWN', retryable: false });
    const previousSequence = execution.delegationDispatchSequence ?? 0;
    if (!Number.isSafeInteger(previousSequence) || previousSequence < 0 || previousSequence >= Number.MAX_SAFE_INTEGER)
        throw new Error('Invalid durable model dispatch sequence.');
    const marker = await provider.beginDelegationDispatch(jobId, context.leaseOwner);
    if (!marker) throw createBackgroundJobLeaseLostError();
    if (!DelegationDispatchSchema.safeParse(marker).success || marker.sequence !== previousSequence + 1)
        throw new Error('Invalid durable model dispatch marker.');
    context.execution = { ...execution, delegationDispatchSequence: marker.sequence, delegationDispatch: marker };
}

/** The marker records an attempt. Every POST, including a confirmed refusal retry, still needs a live lease. */
async function assertModelDispatchLease(jobId: string, context: BackgroundStreamParams,
    provider: BackgroundJobProvider, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!context.leaseOwner || !context.execution) return;
    const current = await provider.getJob(jobId, context.userId);
    signal?.throwIfAborted();
    if (!current || current.leaseOwner !== context.leaseOwner ||
        (current.leaseExpiresAt ?? 0) <= Date.now()) throw createBackgroundJobLeaseLostError();
    const currentExecution = getChatJobExecution(current);
    if (current.status !== 'streaming' || currentExecution?.cancellationRequestedAt !== undefined)
        throw createAbortError();
    if (context.execution.delegationRecoveryPolicy !== 'v1') {
        if (currentExecution?.modelDispatch !== 'started') throw createBackgroundJobLeaseLostError();
        return;
    }
    const currentMarker = DelegationDispatchSchema.safeParse(currentExecution?.delegationDispatch);
    if (current.historyPhase !== 'ready' || currentExecution?.delegationRecoveryPolicy !== 'v1' ||
        !currentMarker.success || currentMarker.data.sequence !== context.execution.delegationDispatch?.sequence)
        throw createBackgroundJobLeaseLostError();
}

/**
 * Purpose:
 * Input required to start a background streaming job.
 *
 * Constraints:
 * - `body` must be a validated OpenRouter request payload.
 * - `apiKey` must be a valid OpenRouter API key.
 */
export interface BackgroundStreamParams {
    media?: BackgroundJobExecution['media'];
    body: Record<string, unknown>;
    apiKey: string;
    credentialSource?: 'personal' | 'server';
    userId: string;
    workspaceId: string;
    threadId: string;
    messageId: string;
    referer: string;
    /** Persisted recovery input associated with the current worker claim. */
    execution?: BackgroundJobExecution;
    /** Durable lease owner used to fence provider writes. */
    leaseOwner?: string;
    /** Immutable attempt of this worker, also fences process-local projections. */
    attempt?: number;
    /** Internal, independently resolved facts; never accepted from the wire or persisted as authority. */
    contextPolicy?: ContextRequestPolicy;
    chatLimits?: import('~~/shared/chat/chat-limits').ChatLimits;
    workspaceModels?: import('~~/shared/ai/workspace-models').WorkspaceModels;
}

function normalizeStreamedFieldMode(value: unknown): StreamedFieldMode {
    return value === 'cumulative-snapshot' ? value : 'delta';
}

/**
 * Purpose:
 * Result returned when a background job is started.
 */
export type BackgroundStreamResult = { jobId: string; status: 'streaming'; historyVersion: 1 } |
    { status: 'settled'; historyVersion: 1 };

/**
 * Purpose:
 * Detect whether a request payload opts into background mode.
 *
 * Behavior:
 * - Returns `true` only when `_background` is explicitly set to `true`.
 */
export function isBackgroundModeRequest(body: Record<string, unknown>): boolean {
    return body._background === true;
}

/**
 * Purpose:
 * Validate and extract background mode identifiers from a request payload.
 *
 * Behavior:
 * - Ensures `_threadId` and `_messageId` are present and non-empty strings.
 * - Returns a structured result with an error message when invalid.
 */
export function validateBackgroundParams(body: Record<string, unknown>): {
    valid: boolean;
    threadId?: string;
    messageId?: string;
    error?: string;
} {
    const threadId = body._threadId;
    const messageId = body._messageId;

    if (typeof threadId !== 'string' || !threadId) {
        return { valid: false, error: 'Missing _threadId for background mode' };
    }

    if (typeof messageId !== 'string' || !messageId) {
        return { valid: false, error: 'Missing _messageId for background mode' };
    }

    return { valid: true, threadId, messageId };
}

/** Persist a fenced terminal snapshot before announcing completion. */
async function persistTerminalGenerationSnapshot(
    provider: DurableBackgroundJobProvider,
    jobId: string,
    snapshot: TerminalGenerationSnapshot,
    leaseOwner?: string
): Promise<void> {
    try {
        const saved = await provider.saveTerminalSnapshot(jobId, snapshot, leaseOwner);
        if (!saved) throw createBackgroundJobLeaseLostError();
    } catch (error) {
        if (isBackgroundJobLeaseLost(error)) throw error;
        logBackgroundEvent('warn', 'background.chat.snapshot.save_failed', {
            jobId, status: snapshot.status,
            error: error instanceof Error ? error.message : String(error),
        });
        throw error;
    }
}

type StreamProgress = Pick<TerminalGenerationSnapshot, 'content' | 'reasoning' | 'usage' | 'toolCalls'> & {
    attempt?: number;
    chunksReceived: number;
};

/** Commit the fenced result before publishing it to viewers, hooks and notifications.
 * Both stream consumers finish their own pending progress writes first. */
function createStreamTerminal(
    params: {
        jobId: string;
        context: BackgroundStreamParams;
        provider: DurableBackgroundJobProvider;
        shouldNotify?: () => boolean;
    },
    streamKind: 'chat' | 'tools',
    readProgress: () => StreamProgress
) {
    const { jobId, context, provider } = params;
    const emitter = getNotificationEmitter(provider.name);
    const shouldNotify = params.shouldNotify ?? (() => true);

    async function publish(status: TerminalGenerationSnapshot['status'], completedAt: number, error?: string) {
        const { attempt, chunksReceived, ...output } = readProgress();
        const result = status === 'aborted' ? {} : { error };
        await persistTerminalGenerationSnapshot(provider, jobId, {
            ...output, ...result, status, completedAt,
        }, context.leaseOwner);

        const { toolCalls } = readProgress();
        if (status === 'complete' && toolCalls) {
            logBackgroundEvent('info', 'background.tools.completed', {
                jobId, chunksReceived, contentLength: output.content.length,
                toolCalls: toolCalls.map(({ id, name, status }) => ({ id, name, status })),
            });
        }
        emitJobStatus(jobId, status, {
            ...result, attempt, chunksReceived, content: output.content, reasoning: output.reasoning,
            usage: output.usage, contentLength: output.content.length, reasoningLength: output.reasoning.length,
            completedAt: status === 'aborted' ? Date.now() : completedAt,
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
        });
    }

    const identity = () => ({
        jobId, workspaceId: context.workspaceId, userId: context.userId,
        threadId: context.threadId, messageId: context.messageId,
    });

    async function notify(message?: () => string) {
        if (!shouldNotify()) return;
        const { workspaceId, userId, threadId, messageId } = context;
        try {
            if (message) {
                await emitter?.emitBackgroundJobError(workspaceId, userId, threadId, jobId, message());
            } else {
                await emitter?.emitBackgroundJobComplete(workspaceId, userId, threadId, jobId, messageId);
            }
        } catch (error) {
            logBackgroundEvent('warn', `background.${streamKind}.notification.${message ? 'error' : 'complete'}_failed`, {
                jobId, error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return {
        async requireStreaming() {
            const latest = provider.getJobControl
                ? await provider.getJobControl(jobId, context.userId)
                : await provider.getJob(jobId, context.userId);
            if (!latest) throw new Error('Background job disappeared before completion');
            if (latest.status === 'aborted') throw createAbortError();
            if (latest.status !== 'streaming') {
                throw new Error(`Background job is no longer streaming (status: ${latest.status})`);
            }
        },
        async complete(notice?: string) {
            await publish('complete', Date.now(), notice);
            await emitBackgroundJobWebhookEvent({ ...identity(), status: 'completed' });
            await emitMessageCompletedWebhookEvent({
                jobId, workspaceId: context.workspaceId, threadId: context.threadId, messageId: context.messageId,
                modelId: typeof context.body.model === 'string' ? context.body.model : null,
            });
            await notify();
        },
        async fail(error: unknown, iteration: number, drainStoppedText: () => void) {
            if (error instanceof Error && error.name === 'AbortError') {
                const latest = await provider.getJob(jobId, context.userId).catch(() => null);
                // A superseded worker cannot publish a user cancellation.
                if (latest?.status !== 'aborted' && !getChatJobExecution(latest ?? {})?.cancellationRequestedAt) throw error;
                // Only the lease holder adds held text. The terminal write below is fenced too.
                if (latest?.status === 'streaming' && latest.leaseOwner === context.leaseOwner) {
                    try {
                        drainStoppedText();
                    } catch {
                        // Over the output limit: keep the text already accepted.
                    }
                }
                await publish('aborted', Date.now());
                return;
            }

            const failedAt = Date.now();
            const details = { code: 'ERR_STREAM_FAILURE', source: 'provider',
                credentialSource: context.credentialSource ?? context.execution?.credentialSource } as const;
            const failure = serializeError(classifyDelegationDispatchFailure(error, context.execution), details);
            const rawMessage = () => error instanceof Error ? error.message : String(error);
            await publish('error', failedAt, failure);
            const { toolCalls, chunksReceived, content } = readProgress();
            await emitBackgroundJobWebhookEvent({
                ...identity(), status: 'failed', error: failure,
            });
            if (toolCalls) {
                logBackgroundEvent('error', 'background.tools.failed', {
                    jobId, iteration, chunksReceived, contentLength: content.length, error: rawMessage(),
                    toolCalls: toolCalls.map(call => ({
                        id: call.id, name: call.name, status: call.status,
                        argumentMetadata: call.args ? sensitiveValueMetadata(call.args) : undefined,
                        errorMetadata: call.error ? sensitiveValueMetadata(call.error) : undefined,
                    })),
                });
            }
            await notify(() => presentError(error, details).message);
            throw error;
        },
    };
}

/** Only provider-visible fields enter the request fingerprint. */
async function captureBackgroundUsagePrefix(body: Record<string, unknown>): Promise<UsagePrefix | undefined> {
    const providerBody = encodeProviderRequest(body);
    const { messages, ...configuration } = providerBody;
    return captureUsagePrefix({
        model: typeof providerBody.model === 'string' ? providerBody.model : '',
        messages: Array.isArray(messages) ? messages as CountableChatMessage[] : [],
        tools: Array.isArray(providerBody.tools) ? providerBody.tools : undefined,
        modalities: Array.isArray(providerBody.modalities) ? providerBody.modalities as string[] : undefined,
        configuration,
        countText: countTokensApprox,
    }).catch(() => undefined);
}

export async function startBackgroundStream(
    params: BackgroundStreamParams & { bodyAdmitted?: boolean }
): Promise<BackgroundStreamResult> {
    // Preserve captured choices and bytes before provider/auth/history awaits.
    params = { ...params, body: JSON.parse(JSON.stringify(params.body)) as Record<string, unknown> };
    if (hasReservedConnectorTools(params.body.tools)) throw new Error(CONNECTOR_TOOLS_UNAVAILABLE);
    const contextPolicy = params.contextPolicy ?? await resolveServerContextPolicy(params.body, params.apiKey, useRuntimeConfig().openrouterBaseUrl);
    if (!params.bodyAdmitted) params.body = await admitBackgroundProviderBody(params.body, contextPolicy);
    if (contextPolicy) params.body._context = captureContextEnvelope(contextPolicy);
    let delegationDefaults: BackgroundJobExecution['delegationDefaults'];
    if (params.body._delegationDefaults !== undefined) {
        const parsed = DelegationDefaultsSchema.safeParse(params.body._delegationDefaults);
        const prefix = parsed.success && Array.isArray(params.body.messages)
            ? DelegationDefaultsSchema.safeParse({ version: 1, instructions: params.body.messages.slice(0, parsed.data.instructions.length) })
            : null;
        if (!parsed.success || !prefix?.success || JSON.stringify(prefix.data.instructions) !== JSON.stringify(parsed.data.instructions)) {
            const error = new Error('Delegation defaults must match the admitted instructions.');
            error.name = 'BackgroundDelegationDefaultsError';
            throw error;
        }
        delegationDefaults = parsed.data;
    }
    const provider = await getJobProvider();
    if (!supportsDurableBackgroundJobs(provider)) {
        const error = new Error(
            `Background job provider "${provider.name}" does not support durable canonical recovery`
        );
        error.name = 'BackgroundHistoryUnsupportedError';
        throw error;
    }
    const requestedRuntimes = params.body._toolRuntime;
    if (
        requestedRuntimes &&
        typeof requestedRuntimes === 'object' &&
        Object.values(requestedRuntimes).includes('client') &&
        !supportsClientToolHandoff(provider)
    ) {
        const error = new Error(
            `Background job provider "${provider.name}" does not support browser tool handoff`
        );
        error.name = 'BackgroundClientToolUnsupportedError';
        throw error;
    }
    const encryptionKey = getBackgroundJobEncryptionKey();
    const syncProviderId = String(
        (
            useRuntimeConfig().public as {
                sync?: { provider?: string };
            }
        ).sync?.provider ?? ''
    );
    const admissionId =
        typeof params.body._backgroundAdmissionId === 'string' &&
        params.body._backgroundAdmissionId.trim() &&
        params.body._backgroundAdmissionId.length <= 128
            ? params.body._backgroundAdmissionId.trim()
            : params.messageId;
    const history = prepareBackgroundHistory(params.body._history, { admissionId, syncProviderId,
        workspaceId: params.workspaceId, threadId: params.threadId, messageId: params.messageId });
    assertBackgroundHistoryProvider(syncProviderId);
    const { assertServerProjectExecutionSupported } = await import('../chat/project-policy');
    const hints = params.body._toolRuntime && typeof params.body._toolRuntime === 'object'
        ? params.body._toolRuntime as Record<string, unknown> : {};
    const definitions = Array.isArray(params.body.tools) ? params.body.tools as ToolDefinition[] : [];
    const durableDelegationRequested = params.body._durableDelegation !== undefined;
    if (durableDelegationRequested) {
        const unsupported = () => {
            const error = new Error('Durable delegation is unavailable for this request or deployment.');
            error.name = 'BackgroundDurableDelegationUnsupportedError';
            return error;
        };
        const tools = validateToolDefinitions(params.body.tools);
        const context = params.body._context;
        const modalities = params.body.modalities;
        const runtimes = params.body._toolRuntime;
        if (params.body._durableDelegation !== 1 || !supportsDelegationCoordination(provider) ||
            !supportsDelegationHistory(getSyncGatewayAdapter(syncProviderId)) || !delegationDefaults ||
            !context || typeof context !== 'object' || Array.isArray(context) || (context as Record<string, unknown>).version !== 1 ||
            (modalities !== undefined && (!Array.isArray(modalities) || modalities.length !== 1 || modalities[0] !== 'text')) ||
            !tools.valid || !tools.value.some(tool => tool.function.name === DELEGATE_CHAT_TOOL) ||
            !runtimes || typeof runtimes !== 'object' || Array.isArray(runtimes) || hints[DELEGATE_CHAT_TOOL] !== 'client' ||
            !getShutdownRuntime().controller.canStartWork()) throw unsupported();
        const names = new Set(tools.value.map(tool => tool.function.name));
        if (Object.entries(hints).some(([name, runtime]) => !names.has(name) || !['client', 'server', 'hybrid'].includes(String(runtime))))
            throw unsupported();
        for (const tool of tools.value) {
            const name = tool.function.name;
            if (name === DELEGATE_CHAT_TOOL) continue;
            const registered = getServerTool(name);
            if (hints[name] === 'client' || !registered || registered.runtime === 'client' ||
                !toolDefinitionEquals(registered.definition, tool)) throw unsupported();
        }
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Request tool definitions have not yet passed runtime validation.
    if (definitions.some((tool) => HISTORY_TOOL_NAMES.some((name) => tool.function?.name === name) && hints[tool.function.name] !== 'client')) {
        const context = canonicalHistoryContext({ subject: params.userId, workspaceId: params.workspaceId,
            threadId: params.threadId, syncProviderId, signal: AbortSignal.timeout(10_000) });
        if ((await createHistoryRetrievalService().inspect(context)).status !== 'ok') {
            const error = new Error('Canonical compaction scope is unavailable. Use the browser bridge or foreground retrieval.');
            error.name = 'BackgroundHistoryUnsupportedError'; throw error;
        }
    }
    const executionBody = { ...params.body };
    delete executionBody._history;
    delete executionBody._delegationDefaults;
    delete executionBody._durableDelegation;
    const execution: BackgroundJobExecution = {
        version: 1,
        credentialSource: params.credentialSource,
        ...(params.media && { media: params.media }),
        ...(params.chatLimits ? { chatLimits: params.chatLimits } : {}),
        ...(params.workspaceModels ? { workspaceModels: params.workspaceModels } : {}),
        body: executionBody,
        workspaceId: params.workspaceId,
        referer: params.referer,
        apiKeyCiphertext: encryptBackgroundCredential(
            params.apiKey,
            encryptionKey
        ),
        history,
        ...(delegationDefaults ? { delegationDefaults } : {}),
        ...(durableDelegationRequested ? { delegationRecoveryPolicy: 'v1' as const } : { modelDispatch: 'ready' as const }),
        contentBase:
            history.kind === 'continuation'
                ? String(
                      (history.assistantMessage.data as
                          | Record<string, unknown>
                          | undefined)?.content ?? ''
                  )
                : '',
        reasoningBase:
            history.kind === 'continuation'
                ? String(
                      (history.assistantMessage.data as
                          | Record<string, unknown>
                          | undefined)?.reasoning_text ?? ''
                  )
                : '',
        continuation:
            history.kind === 'continuation' ? { prefix: '>>' } : undefined,
        checkpointedToolCallIds: [],
    };
    const model = (params.body.model as string) || 'unknown';

    // Bind admission and cancellation atomically through the provider's existing key.
    const admissionKey = getScopedAdmissionKey(params.userId, params.workspaceId, admissionId);
    if (hasAdmissionCancelled(admissionKey)) throw new AdmissionCancelledError(admissionId);
    // Create job
    const jobId = await provider.createJob({
        userId: params.userId,
        threadId: params.threadId,
        messageId: params.messageId,
        model,
        kind: 'chat',
        idempotencyKey: admissionKey,
        generationId: history.generationId,
        syncProviderId,
        historyPhase: 'admission_pending',
        initialContent: execution.contentBase,
        initialReasoning: execution.reasoningBase,
        execution,
    }).catch(async (error: unknown) => {
        if (!(error instanceof Error) || error.name !== 'BackgroundCapacityError') throw error;
        const sync = getSyncGatewayAdapter(syncProviderId);
        if (!await sync?.hasSettledChatGeneration?.({ userId: params.userId, workspaceId: params.workspaceId }, history, history)) throw error;
        return null;
    });
    if (!jobId) return { status: 'settled', historyVersion: 1 };
    if (hasAdmissionCancelled(admissionKey)) {
        await provider.abortJob(jobId, params.userId);
        throw new AdmissionCancelledError(admissionId);
    }
    const created = await provider.getJob(jobId, params.userId);
    if (!created) throw new Error('Background job disappeared during admission');
    if (durableDelegationRequested && getChatJobExecution(created)?.delegationRecoveryPolicy !== 'v1') {
        const error = new Error('This admission already belongs to a different execution mode.');
        error.name = 'BackgroundHistoryAdmissionError';
        throw error;
    }
    const historyResult = await reconcileBackgroundJobHistory(provider, created);
    if (historyResult === 'settled' || (created.historyPhase === 'superseded' &&
        await getSyncGatewayAdapter(syncProviderId)?.hasSettledChatGeneration?.({ userId: params.userId,
            workspaceId: params.workspaceId }, history, history))) return { status: 'settled', historyVersion: 1 };
    if (
        historyResult !== 'ready' &&
        historyResult !== 'committed' &&
        historyResult !== 'superseded' &&
        created.historyPhase !== 'ready' &&
        created.historyPhase !== 'committed' &&
        created.historyPhase !== 'superseded'
    ) {
        const error = new Error('Background history admission did not become ready');
        if (historyResult === 'blocked') {
            error.name = 'BackgroundHistoryAdmissionError';
        }
        throw error;
    }
    // Ownership exists only after canonical admission. Only the claim winner
    // may finalize a refusal. Recovery workers also authorize before dispatch.
    const checkProject = () => assertServerProjectExecutionSupported({
        subject: params.userId, workspaceId: params.workspaceId, threadId: params.threadId,
        abortSignal: AbortSignal.timeout(10_000),
    }, 'workspace.write');
    const claimed = await claimAndRunBackgroundJob(jobId, {
        provider, encryptionKey, execute: executeBackgroundJob,
    }, async (job, leaseOwner) => {
        try {
            await checkProject();
        } catch (error) {
            await persistTerminalGenerationSnapshot(provider, jobId, {
                status: 'error', content: job.content, reasoning: job.reasoning,
                toolCalls: job.tool_calls, usage: job.usage,
                error: error instanceof Error ? error.message : String(error), completedAt: Date.now(),
            }, leaseOwner);
            const terminal = await provider.getJob(jobId, job.userId);
            if (terminal) await reconcileBackgroundJobHistory(provider, terminal);
            throw error;
        }
    });
    if (!claimed) {
        await checkProject();
        const current = await provider.getJob(jobId, params.userId);
        if (current && current.status !== 'streaming' && current.historyPhase === 'ready')
            await reconcileBackgroundJobHistory(provider, current);
    }
    logBackgroundEvent('info', 'background.chat.started', {
        jobId,
        userId: params.userId,
        workspaceId: params.workspaceId,
        threadId: params.threadId,
        messageId: params.messageId,
        model,
        hasTools: Array.isArray(params.body.tools) && params.body.tools.length > 0,
    });

    return { jobId, status: 'streaming', historyVersion: 1 };
}

/** Bound time spent waiting for decoded model progress, excluding consumer work. */
async function* readBackgroundModelEvents(stream: ReadableStream<Uint8Array>, model: unknown,
    mode?: StreamedFieldMode, signal?: AbortSignal) {
    const deadline = new AbortController();
    const guarded = withIdleWatchdog(stream, { signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal });
    const timeout = DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS;
    let remaining = timeout;
    let started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
        started = Date.now();
        timer = setTimeout(() => deadline.abort(new OpenRouterTimeoutError('idle', timeout)), remaining);
        timer.unref();
    };
    const progress = () => {
        clearTimeout(timer);
        remaining = timeout;
        arm();
    };
    const events = isOpenAiModel(model) ? decodeOpenAiResponseStream(guarded, progress)
        : parseOpenRouterSSE(guarded, { streamedFieldMode: mode, onToolArgumentProgress: progress });
    arm();
    try {
        for await (const event of events) {
            clearTimeout(timer!);
            const advanced = ((event.type === 'text' || event.type === 'reasoning') && event.text.length > 0) || event.type === 'tool_call';
            remaining = advanced ? timeout : remaining - (Date.now() - started);
            if (remaining <= 0) throw new OpenRouterTimeoutError('idle', timeout);
            yield event;
            arm();
        }
    } finally {
        clearTimeout(timer!);
        deadline.abort();
    }
}

/** Live viewers and durable checkpoints advance independently over the same output. */
function createStreamProgress(
    params: { jobId: string; provider: DurableBackgroundJobProvider; context: BackgroundStreamParams; abortSignal?: AbortSignal },
    read: () => StreamProgress,
    readTools?: () => BackgroundJob['tool_calls'],
) {
    const { jobId, provider, context } = params;
    const base = read();
    let liveContent = base.content.length;
    let liveReasoning = base.reasoning.length;
    let savedContent = liveContent;
    let savedReasoning = liveReasoning;
    let toolRevision = 0;
    let savedToolRevision = 0;
    let liveTimer: ReturnType<typeof setTimeout> | undefined;
    let durableTimer: ReturnType<typeof setTimeout> | undefined;
    let lastWrite = Date.now();
    let queued = false;
    let writes = Promise.resolve();
    let failure: unknown;

    function flushLive() {
        clearTimeout(liveTimer);
        liveTimer = undefined;
        const { content, reasoning, attempt, chunksReceived } = read();
        if (content.length > liveContent) {
            emitJobDelta(jobId, content.slice(liveContent), {
                attempt, chunksReceived, contentLength: content.length, reasoningLength: liveReasoning,
            });
            liveContent = content.length;
        }
        if (reasoning.length > liveReasoning) {
            emitJobReasoningDelta(jobId, reasoning.slice(liveReasoning), {
                attempt, chunksReceived, reasoningLength: reasoning.length,
            });
            liveReasoning = reasoning.length;
        }
    }

    function enqueue() {
        clearTimeout(durableTimer);
        durableTimer = undefined;
        if (queued) return;
        queued = true;
        writes = writes.then(async () => {
            queued = false;
            if (failure) return;
            const { content, reasoning, chunksReceived } = read();
            const revision = toolRevision;
            if (revision === savedToolRevision && content.length === savedContent && reasoning.length === savedReasoning) return;
            const tools = revision !== savedToolRevision ? { tool_calls: readTools?.() } : {};
            lastWrite = Date.now();
            await provider.updateJob(jobId, {
                contentChunk: content.slice(savedContent) || undefined,
                reasoningChunk: reasoning.slice(savedReasoning) || undefined,
                chunksReceived, leaseOwner: context.leaseOwner, ...tools,
            });
            // Advance only after success so recovery can retry the unsaved suffix.
            savedContent = content.length;
            savedReasoning = reasoning.length;
            savedToolRevision = revision;
            if (!provider.progressWritesCheckAbort) await assertJobNotAborted(params);
        }).catch(error => { failure = error; });
    }

    function check() {
        params.abortSignal?.throwIfAborted();
        if (failure) throw failure;
    }

    function delta(first: boolean) {
        if (first) flushLive();
        else liveTimer ??= setTimeout(flushLive, 40);
        const { content, reasoning } = read();
        const remaining = lastWrite + 500 - Date.now();
        if (first || remaining <= 0 || content.length - savedContent + reasoning.length - savedReasoning >= 16 * 1024)
            enqueue();
        else durableTimer ??= setTimeout(enqueue, remaining);
    }

    async function flush() {
        flushLive();
        enqueue();
        await writes;
        if (failure) throw failure;
    }

    async function recover() {
        flushLive();
        clearTimeout(durableTimer);
        await writes;
        if (isBackgroundJobLeaseLost(failure)) throw failure;
        failure = undefined;
        try { await flush(); }
        catch (error) {
            if (isBackgroundJobLeaseLost(error)) throw error;
            // The terminal snapshot carries the full output and original error.
        }
    }

    return {
        check, delta, flush, recover,
        async drainOnReadFailure(error: unknown, drain: (reason: 'interrupted') => void) {
            if (isBackgroundJobLeaseLost(error)) return;
            check();
            await assertModelDispatchLease(jobId, context, provider, params.abortSignal);
            check();
            drain('interrupted');
        },
        markToolsDirty() { toolRevision++; },
        async saveUsage() {
            // Event consumption pauses here, so no progress can race this write.
            await flush();
            await provider.updateJob(jobId, { usage: read().usage, leaseOwner: context.leaseOwner });
        },
        dispose() {
            clearTimeout(liveTimer);
            clearTimeout(durableTimer);
        },
    };
}

function initialStreamState(context: BackgroundStreamParams, job?: BackgroundJob | null) {
    const { contentBase = '', reasoningBase = '' } = context.execution ?? {};
    const outputLimitBytes = Math.max(0, MAX_CANONICAL_MESSAGE_OUTPUT_BYTES -
        utf8Bytes(contentBase) - utf8Bytes(reasoningBase));
    return {
        ...createNormalizedStreamState({ outputLimitBytes }),
        chunks: job?.chunksReceived ?? 0,
    };
}

export async function consumeBackgroundStream(params: {
    abortSignal?: AbortSignal;
    jobId: string;
    stream: ReadableStream<Uint8Array>;
    context: BackgroundStreamParams;
    initialJob?: BackgroundJob | null;
    provider: DurableBackgroundJobProvider;
    shouldNotify?: () => boolean;
    streamedFieldMode?: StreamedFieldMode;
    usagePrefix?: UsagePrefix;
}): Promise<void> {
    const usagePrefix = params.usagePrefix ?? await captureBackgroundUsagePrefix(params.context.body);
    const usageRequestId = crypto.randomUUID();
    const initialJob = params.initialJob === undefined
        ? await params.provider.getJob(params.jobId, params.context.userId) : params.initialJob;
    const attempt = params.context.attempt ?? initialJob?.attempts;
    let requestUsage = readRequestUsage(initialJob?.usage);
    const contentBase = params.context.execution?.contentBase ?? '';
    const reasoningBase = params.context.execution?.reasoningBase ?? '';
    const continuationNormalizer = params.context.execution?.continuation
        ? createContinuationDeltaNormalizer(
              contentBase,
              params.context.execution.continuation.prefix
          )
        : null;
    let fullContent = contentBase;
    let fullReasoning = reasoningBase;
    let normalizedState = beginNormalizedIteration(initialStreamState(params.context, initialJob));
    let chunks = normalizedState.chunks;
    const readProgress = () => ({
        content: fullContent, reasoning: fullReasoning, usage: requestUsage, attempt, chunksReceived: chunks,
    });
    const terminal = createStreamTerminal(params, 'chat', readProgress);
    const progress = createStreamProgress(params, readProgress);
    let firstText = true;
    let firstReasoning = true;
    initJobLiveState(params.jobId, { contentBase, reasoningBase, attempt, usage: requestUsage });
    const drainContinuation = (reason?: 'interrupted' | 'stopped') => {
        const continuationTail = continuationNormalizer?.finish(reason) ?? '';
        if (continuationTail) {
            normalizedState = reduceNormalizedStreamEvent(normalizedState, {
                type: 'text',
                text: continuationTail,
            });
            fullContent = contentBase + normalizedState.cumulativeText;
            chunks = normalizedState.chunks;
        }
    };

    try {
        const events = readBackgroundModelEvents(params.stream, params.context.body.model, params.streamedFieldMode, params.abortSignal);
        const stream = continuationNormalizer
            ? readContinuationEvents(events, error => progress.drainOnReadFailure(error, drainContinuation))
            : events;
        for await (const evt of stream) {
            progress.check();
            const usage = evt.type === 'usage' ? normalizeOpenAiUsage(evt.usage, usagePrefix?.model ?? '') : undefined;
            const measuredEvent = evt.type === 'usage' && usage
                ? { ...evt, usage, requestUsage: attachRequestUsage(usagePrefix, usage, {
                    requestId: usageRequestId, iteration: normalizedState.iteration, measuredAt: Date.now(),
                }) } : evt;
            const normalizedEvent =
                evt.type === 'text' && continuationNormalizer
                    ? { ...evt, text: continuationNormalizer.push(evt.text) }
                    : measuredEvent;
            if (normalizedEvent.type === 'text' && !normalizedEvent.text) continue;
            normalizedState = reduceNormalizedStreamEvent(normalizedState, normalizedEvent);
            if (evt.type === 'usage' && normalizedState.requestUsage) {
                requestUsage = normalizedState.requestUsage;
                await progress.saveUsage();
            }
            if (normalizedEvent.type === 'text') {
                fullContent = contentBase + normalizedState.cumulativeText;
                chunks = normalizedState.chunks;
                progress.delta(firstText);
                firstText = false;
            } else if (evt.type === 'reasoning' && evt.text) {
                fullReasoning = reasoningBase + normalizedState.reasoningText;
                progress.delta(firstReasoning);
                firstReasoning = false;
            }
        }

        drainContinuation();
        await progress.flush();
        normalizedState = finishNormalizedIteration(
            normalizedState,
            params.context.execution?.chatLimits?.toolIterations ?? DEFAULT_CHAT_LIMITS.toolIterations
        ).state;

        await terminal.requireStreaming();
        await terminal.complete(normalizedState.completionNotice);
    } catch (err) {
        if (isBackgroundJobLeaseLost(err)) throw err;
        await progress.recover();
        await terminal.fail(err, normalizedState.iteration, () => drainContinuation('stopped'));
    } finally {
        progress.dispose();
        pauseJobLiveState(params.jobId, attempt);
    }
}

/**
 * Purpose:
 * Consume a background stream with tool execution support.
 *
 * Behavior:
 * - Handles tool_call events and executes server-registered tools.
 * - Updates job metadata with tool call status.
 * - Continues multi-turn tool loops (configured round limit, unlimited by default).
 */
export async function consumeBackgroundStreamWithTools(params: {
    jobId: string;
    body: Record<string, unknown>;
    apiKey: string;
    referer: string;
    provider: DurableBackgroundJobProvider;
    context: BackgroundStreamParams;
    initialJob?: BackgroundJob | null;
    toolRuntime?: Record<string, string>;
    toolRouting?: ToolRoutingAdmission;
    shouldNotify?: () => boolean;
    abortSignal?: AbortSignal;
    streamedFieldMode?: StreamedFieldMode;
    contextPolicy?: ContextRequestPolicy;
}): Promise<void> {
    const toolIterationLimit = params.context.execution?.chatLimits?.toolIterations ?? DEFAULT_CHAT_LIMITS.toolIterations;
    const historyAdmission = params.context.execution?.history;
    const persistedJob = params.initialJob === undefined
        ? await params.provider.getJob(params.jobId, params.context.userId) : params.initialJob;
    const historyJob = historyAdmission ? persistedJob : null;
    const contentBase = params.context.execution?.contentBase ?? '';
    const reasoningBase = params.context.execution?.reasoningBase ?? '';
    let fullContent = contentBase;
    let fullReasoning = reasoningBase;
    const initial = initialStreamState(params.context, persistedJob);
    const resumed = params.context.execution?.normalizedToolState;
    let normalizedState = resumed ? {
        ...resumed, cumulativeText: '', iterationText: '', reasoningText: '',
        outputBytes: 0, outputJsonBytes: 0, outputLimitBytes: initial.outputLimitBytes,
        chunks: initial.chunks,
    } : initial;
    let chunks = initial.chunks;
    const readProgress = () => ({
        content: fullContent, reasoning: fullReasoning, usage: requestUsage, attempt, chunksReceived: chunks,
    });
    const readTools = () => Array.from(toolStates.values());
    const terminal = createStreamTerminal(params, 'tools', () => ({ ...readProgress(), toolCalls: readTools() }));
    const tools = snapshotToolDefinitions(
        Array.isArray(params.body.tools)
            ? (params.body.tools as ToolDefinition[])
            : undefined
    );
    const admittedByName = new Map(
        (tools ?? []).map((definition) => [definition.function.name, definition])
    );
    const routing = params.toolRouting;
    const routedActions = routing ? (tools ?? []).flatMap(tool => {
        const name = tool.function.name;
        const category = Object.hasOwn(routing.categories, name) ? routing.categories[name] : undefined;
        return category && isRoutableTool(name) ? [describeRoutingAction(tool, category)] : [];
    }) : [];
    const eligible = new Set(routedActions.map(action => action.name));
    const known = new Set(routing?.known.filter(name => eligible.has(name)));
    const providerTools = routing && tools ? toolsWithToolRouting(tools) : tools;
    const requestedToolChoice = params.body.tool_choice;
    let activeToolChoice: unknown = requestedToolChoice;

    const toolRuntime = params.toolRuntime ?? {};
    type JobToolCall = NonNullable<BackgroundJob['tool_calls']>[number];
    const toolStates = new Map<string, JobToolCall>();
    const toolReplay = new Map<string, Pick<JobToolCall, 'text_offset' | 'tool_round' | 'tool_round_position'>>();
    let nextToolRound = 0;
    const setToolState = (id: string, state: JobToolCall) => {
        toolStates.set(id, { ...state, ...toolReplay.get(id) });
        progress.markToolsDirty();
    };
    function finishTool(call: ToolCall, fingerprint: string, status: 'complete' | 'error' | 'skipped',
        runtime: JobToolCall['runtime'], result: string, error?: string) {
        setToolState(call.id, {
            id: call.id, name: call.function.name, status, runtime, args: call.function.arguments,
            result: status === 'complete' ? result : undefined,
            error: status === 'complete' ? undefined : error,
            argument_fingerprint: fingerprint,
            transcript: canonicalToolResult({
                turnId: params.context.messageId, parentAssistantId: params.context.messageId,
                callId: call.id, toolName: call.function.name, fingerprint,
                status: status === 'complete' ? 'complete' : 'error', result,
                error: status === 'complete' ? undefined : error,
            }),
        });
    }
    const toolLedger = new Map<string, ToolLedgerEntry>();
    const attempt = params.context.attempt ?? persistedJob?.attempts;
    let requestUsage = readRequestUsage(persistedJob?.usage) ?? readRequestUsage(normalizedState.requestUsage);
    for (const call of persistedJob?.tool_calls ?? []) {
        if (!call.id) continue;
        const fingerprint = call.argument_fingerprint
            ?? (call.args === undefined ? '' : toolCallFingerprint(call.name, call.args));
        if (!fingerprint) continue;
        const state = call.status === 'complete' ? 'completed'
            : call.status === 'error' || call.status === 'skipped' ? 'failed'
            : call.status === 'loading' ? 'running' : 'pending';
        toolStates.set(call.id, { ...call, argument_fingerprint: fingerprint });
        const { text_offset, tool_round, tool_round_position } = call;
        toolReplay.set(call.id, { text_offset, tool_round, tool_round_position });
        if (typeof tool_round === 'number' && Number.isSafeInteger(tool_round) && tool_round >= 0) {
            nextToolRound = Math.max(nextToolRound, tool_round + 1);
        }
        if (resumableCall(params.context.execution, call.id, fingerprint) &&
            !params.context.execution?.checkpointedToolCallIds?.includes(call.id)) continue;
        toolLedger.set(call.id, {
            callId: call.id, name: call.name, argumentFingerprint: fingerprint,
            state, result: call.result, error: call.error,
        });
    }

    const progress = createStreamProgress(params, readProgress, readTools);

    const emitToolState = async () => {
        const tool_calls = Array.from(toolStates.values());
        await progress.flush();
        const publicToolCalls = tool_calls.map((call) => ({
            ...call,
            result: call.result === undefined ? undefined : projectToolResult(call.result).ui,
        }));
        emitJobStatus(params.jobId, 'streaming', {
            attempt, content: fullContent, reasoning: fullReasoning, usage: requestUsage,
            contentLength: fullContent.length, reasoningLength: fullReasoning.length,
            chunksReceived: chunks, tool_calls: publicToolCalls,
        });
    };

    const orMessages: unknown[] = Array.isArray(params.body.messages)
        ? params.body.messages.slice()
        : [];

    const persistToolCheckpoint = async (
        pendingToolCalls: ToolCall[] | undefined,
        clientToolCall?: BackgroundJobExecution['clientToolCall'],
        completeDispatch = false,
    ) => {
        if (
            !params.context.execution ||
            !params.context.leaseOwner
        ) return;
        // The checkpoint must never claim a tool is done before its visible
        // state and streamed text are durable in the job record.
        await progress.flush();
        const nextToolChoice = isForcedFunctionToolChoice(activeToolChoice)
            ? 'auto'
            : activeToolChoice;
        const checkpoint: BackgroundJobExecution = {
            ...params.context.execution,
            body: {
                ...params.context.body,
                messages: orMessages,
                tool_choice: nextToolChoice,
                ...(routing ? { _toolRouting: { ...routing, known: [...known].slice(0, 384) } } : {}),
            },
            ...(params.context.execution.modelDispatch ? { modelDispatch: 'ready' as const } : {}),
            contentBase: fullContent,
            reasoningBase: fullReasoning,
            normalizedToolState: normalizedState,
            checkpointedToolCallIds: Array.from(toolStates.values())
                .filter(
                    (call) =>
                        call.id &&
                        call.status !== 'pending' &&
                        call.status !== 'loading'
                )
                .map((call) => call.id!),
            pendingToolCalls:
                pendingToolCalls && pendingToolCalls.length > 0
                    ? pendingToolCalls
                    : undefined,
            clientToolCall,
            ...(completeDispatch ? { delegationDispatch: undefined } : {}),
        };
        const marker = params.context.execution.delegationDispatch;
        if (completeDispatch && (!marker || !params.provider.commitDelegationDispatch))
            throw new Error('Durable model checkpoint is unavailable.');
        const saved = completeDispatch
            ? await params.provider.commitDelegationDispatch!(params.jobId, params.context.leaseOwner, marker!.sequence,
                checkpoint, Array.from(toolStates.values()))
            : await params.provider.updateJobExecution(params.jobId, checkpoint, params.context.leaseOwner);
        if (!saved) throw createBackgroundJobLeaseLostError();
        params.context.execution = checkpoint;
        params.context.body = checkpoint.body;
        activeToolChoice = nextToolChoice;
    };

    const prepareIteration = (messages = orMessages, choice = activeToolChoice) => {
        const requestBody = JSON.parse(JSON.stringify({
            ...params.body, messages, tools: providerTools,
            tool_choice: providerTools ? (choice === undefined ? 'auto' : choice) : undefined, stream: true,
        })) as Record<string, unknown>;
        return admitServerProviderBody(requestBody, params.contextPolicy ? {
            ...params.contextPolicy, measuredUsage: normalizedState.requestUsage,
        } : undefined, params.abortSignal);
    };
    const toolMessage = (call: ToolCall, result: string) => ({
        role: 'tool', tool_call_id: call.id, name: call.function.name,
        content: [{ type: 'text', text: result }],
    });

    const decide = (call: ToolCall) => decideToolCall(toolLedger.get(call.id), { id: call.id, ...call.function });
    const replayError = (call: ToolCall, decision: Exclude<ReturnType<typeof decide>, { action: 'execute' | 'replay' }>) =>
        decision.action === 'conflict' ? `Tool call ID "${call.id}" was reused with different arguments.`
            : decision.action === 'running' ? `Tool call "${call.id}" may already have executed; refusing replay.` : decision.error;
    const readReplay = async (callId: string, result: string) => {
        if (!parseToolResultArtifact(result)) return result;
        const admission = historyJob && getChatJobExecution(historyJob)?.history;
        const adapter = historyJob?.syncProviderId ? getSyncGatewayAdapter(historyJob.syncProviderId) : undefined;
        if (!admission || !adapter?.readChatToolResult) throw new Error('Retained tool result reader is unavailable');
        return adapter.readChatToolResult({ userId: params.context.userId, workspaceId: admission.workspaceId },
            { admission, callId, reference: result });
    };

    const lease = params.context.leaseOwner;
    const signal = params.abortSignal ?? new AbortController().signal;
    const assertLease = async () => {
        signal.throwIfAborted();
        const current = await params.provider.getJob(params.jobId, params.context.userId);
        if (!lease || !current || current.leaseOwner !== lease || (current.leaseExpiresAt ?? 0) <= Date.now())
            throw createBackgroundJobLeaseLostError();
        if (current.status !== 'streaming' || getChatJobExecution(current)?.cancellationRequestedAt) throw createAbortError();
    };
    const durable = historyJob && lease ? await createDurableTools(historyJob, assertLease) : undefined;
    const processToolQueue = async (calls: ToolCall[]): Promise<boolean> => {
        let completed = new Map<string, Outcome>();
        const retained = new Map<string, string>();
        let discoveries: Map<string, string> | undefined;
        for (let index = 0; index < calls.length; index += 1) {
            const toolCall = calls[index]!;
            await assertJobNotAborted({
                provider: params.provider,
                jobId: params.jobId,
                abortSignal: params.abortSignal,
            });
            const name = toolCall.function.name;
            const routed = routing && name === TOOL_ROUTING_TOOL;
            const route = routed ? parseToolRoutingCall(toolCall.function.arguments) : undefined;
            const target = route?.action === 'call' ? route.name : name;
            const runtimeHint = toolRuntime[target];
            // Only exposed targets can run. Retaining definitions for the
            // executor must not make them callable as standalone functions.
            const admittedDefinition = (!routing || !isRoutableTool(name) &&
                (!routed || route?.action === 'call' && known.has(target))) ? admittedByName.get(target) : undefined;
            const decision = decide(toolCall);
            if (decision.action === 'execute' && params.context.execution?.toolReceipts?.some(row => row.id === toolCall.id) &&
                (!admittedDefinition || !durable?.has(target))) {
                throw new Error('Cannot recover a durable tool through another runtime.');
            }
            if (durable && lease && historyJob && admittedDefinition && decision.action === 'execute' &&
                durable.has(target) && !completed.has(toolCall.id)) {
                const batch = planDurableBatch(calls.slice(index), durable, admittedByName, routing ? known : undefined,
                    call => decide(call).action === 'execute');
                if (!batch.length) {
                    completed.set(toolCall.id, { error: 'Invalid durable tool definition or arguments.' });
                } else {
                    if (index > 0) await persistToolCheckpoint(calls.slice(index));
                    await assertLease();
                    let startsPublished = false;
                    completed = await runDurableBatch(batch, signal, params.context.execution!.toolReceipts ?? [],
                        async toolReceipts => {
                            const next = { ...params.context.execution!, toolReceipts };
                            if (!await params.provider.updateJobExecution(params.jobId, next, lease))
                                throw createBackgroundJobLeaseLostError();
                            params.context.execution = next;
                            // Publish the original start once, including on lease recovery.
                            // Never forward receipt state, provider handles or credentials.
                            if (!startsPublished && batch.every(({ call }) => toolReceipts.some(row => matchesReceipt(call, row)))) {
                                startsPublished = true;
                                for (const { call } of batch) {
                                    const current = toolStates.get(call.id);
                                    const receipt = toolReceipts.find(row => row.id === call.id)!;
                                    if (current) setToolState(call.id, { ...current, startedAt: receipt.startedAt });
                                }
                                await emitToolState();
                            }
                        }, async (call, outcome) => {
                            const value = durableResultText(outcome);
                            const stored = await retainBackgroundToolResult(historyJob, projectToolResultBounded(value).durable, call.id);
                            retained.set(call.id, stored);
                            finishTool(call, toolCallFingerprint(call.function.name, call.function.arguments),
                                outcome.error ? 'error' : 'complete', 'server', stored, outcome.error);
                            await emitToolState();
                        });
                }
            }
            const durableResult = completed.get(toolCall.id);
            completed.delete(toolCall.id);
            const blockedDelegation = params.context.execution?.delegationBlocked === true &&
                toolCall.function.name === DELEGATE_CHAT_TOOL && decision.action === 'execute';

            let durableDelegationError: string | undefined;
            if (!blockedDelegation && admittedDefinition && toolCall.function.name === DELEGATE_CHAT_TOOL && decision.action === 'execute' &&
                params.context.execution?.delegationRecoveryPolicy === 'v1') {
                try {
                    const leaseOwner = params.context.leaseOwner;
                    const syncId = persistedJob?.syncProviderId;
                    const configuredSync = (useRuntimeConfig().public as { sync?: { provider?: string } }).sync?.provider;
                    const sync = syncId ? getSyncGatewayAdapter(syncId) : undefined;
                    if (!leaseOwner || !supportsDelegationCoordination(params.provider) || !syncId || syncId !== configuredSync ||
                        !supportsDelegationHistory(sync) || !getShutdownRuntime().controller.canStartWork())
                        throw new DelegationPreparationError('Durable delegation is unavailable for this deployment.');
                    // Delegation prepares children against OpenRouter; an OpenAI chat's key never goes there.
                    if (isOpenAiModel(params.body.model))
                        throw new DelegationPreparationError('Durable delegation uses OpenRouter and is unavailable for OpenAI models.');
                    setToolState(toolCall.id, { id: toolCall.id, name: toolCall.function.name, status: 'pending',
                        runtime: 'server', args: toolCall.function.arguments, argument_fingerprint: decision.fingerprint });
                    await emitToolState();
                    await persistToolCheckpoint(calls.slice(index));
                    const parent = await params.provider.getJob(params.jobId, params.context.userId);
                    if (!parent || parent.leaseOwner !== leaseOwner || (parent.leaseExpiresAt ?? 0) <= Date.now())
                        throw createBackgroundJobLeaseLostError();
                    const { assertServerProjectExecutionSupported } = await import('../chat/project-policy');
                    const authority = { subject: params.context.userId, workspaceId: params.context.workspaceId,
                        threadId: params.context.threadId, abortSignal: params.abortSignal ?? AbortSignal.timeout(10_000) };
                    await assertServerProjectExecutionSupported(authority, 'workspace.write');
                    const wait = await prepareDelegationWait(parent, { callId: toolCall.id, argumentsJson: toolCall.function.arguments,
                        apiKey: params.apiKey, serverURL: useRuntimeConfig().openrouterBaseUrl, signal: params.abortSignal });
                    await assertServerProjectExecutionSupported(authority, 'workspace.write');
                    await assertJobNotAborted({ provider: params.provider, jobId: params.jobId, abortSignal: params.abortSignal });
                    if (!getShutdownRuntime().controller.canStartWork()) throw new DelegationPreparationError('Durable delegation is unavailable during shutdown.');
                    if ((useRuntimeConfig().public as { sync?: { provider?: string } }).sync?.provider !== syncId ||
                        getSyncGatewayAdapter(syncId) !== sync)
                        throw new DelegationPreparationError('The delegation sync provider changed during preparation.');
                    const checkpoint = { ...params.context.execution!, delegationWait: wait };
                    let parked: boolean;
                    try {
                        parked = await params.provider.parkDelegationWait!(params.jobId, leaseOwner, checkpoint, Array.from(toolStates.values()));
                    } catch {
                        // The write may have committed despite a lost acknowledgement.
                        // Yield the worker; recovery will inspect the durable checkpoint.
                        throw createBackgroundJobLeaseLostError();
                    }
                    if (parked) {
                        params.context.execution = checkpoint;
                        return true;
                    }
                    const fresh = await params.provider.getJob(params.jobId, params.context.userId);
                    if (!fresh || fresh.leaseOwner !== leaseOwner || (fresh.leaseExpiresAt ?? 0) <= Date.now())
                        throw createBackgroundJobLeaseLostError();
                    throw new DelegationPreparationError('The delegated chat waiting limit has been reached.');
                } catch (error) {
                    if (params.abortSignal?.aborted || (error instanceof Error && error.name === 'AbortError') || isBackgroundJobLeaseLost(error)) throw error;
                    durableDelegationError = error instanceof DelegationPreparationError ? error.message : 'Durable delegation is unavailable.';
                }
            }

            if (
                runtimeHint === 'client' && !durableResult &&
                admittedDefinition &&
                decision.action === 'execute' &&
                !blockedDelegation && !durableDelegationError
            ) {
                setToolState(toolCall.id, {
                    id: toolCall.id,
                    name: toolCall.function.name,
                    status: 'pending',
                    runtime: 'client',
                    args: toolCall.function.arguments,
                    argument_fingerprint: decision.fingerprint,
                });
                await emitToolState();
                await persistToolCheckpoint(calls.slice(index), {
                    callId: toolCall.id,
                    name: toolCall.function.name,
                    arguments: toolCall.function.arguments,
                    argumentFingerprint: decision.fingerprint,
                    definition: admittedDefinition,
                });
                return true;
            }

            const isDiscovery = routed && isRoutingDiscovery(toolCall);
            if (isDiscovery && !discoveries) {
                const searches = calls.slice(index).filter(isRoutingDiscovery);
                const results = new Map<string, string>();
                const recent = recentlyCalledRoutingActions(orMessages);
                for (const call of searches) {
                    const candidate = call === toolCall ? decision : decide(call);
                    if (candidate.action === 'replay') {
                        results.set(call.id, await readReplay(call.id, candidate.result));
                    } else if (candidate.action === 'execute') {
                        const query = parseToolRoutingCall(call.function.arguments);
                        results.set(call.id, query && query.action !== 'call'
                            ? routingLookupResult(query, routedActions, recent) : invalidRoutingCall);
                    } else {
                        results.set(call.id, replayError(call, candidate));
                    }
                }
                const choice = isForcedFunctionToolChoice(activeToolChoice) ? 'auto' : activeToolChoice;
                discoveries = await fitRoutingDiscoveries(results, candidate =>
                    prepareIteration([...orMessages, ...searches.map(call =>
                        toolMessage(call, projectToolResult(candidate.get(call.id)!).model))], choice));
            }
            const replayReference = decision.action === 'replay' && (isDiscovery || parseToolResultArtifact(decision.result))
                ? decision.result : undefined;
            let toolResultText = '';
            let status: 'complete' | 'error' | 'skipped' = 'complete';
            let errorMessage: string | undefined;
            if (durableDelegationError) {
                status = 'error';
                errorMessage = durableDelegationError;
                toolResultText = errorMessage;
            } else if (blockedDelegation) {
                status = 'error';
                errorMessage = 'A previous delegated chat has an unknown outcome. Start a new user turn to retry.';
                toolResultText = errorMessage;
            } else if (decision.action === 'replay') {
                toolResultText = discoveries?.get(toolCall.id) ?? await readReplay(toolCall.id, decision.result);
            } else if (decision.action !== 'execute') {
                status = 'error';
                errorMessage = replayError(toolCall, decision);
                toolResultText = errorMessage;
            } else if (isDiscovery) {
                toolResultText = discoveries!.get(toolCall.id)!;
                for (const name of readDiscoveredToolNames(toolResultText)) known.add(name);
            } else if (routed && !admittedDefinition) {
                toolResultText = route ? unknownRoutedAction : invalidRoutingCall;
            } else if (!admittedDefinition) {
                status = 'skipped';
                errorMessage = `Tool "${toolCall.function.name}" was not advertised for this request.`;
                toolResultText = errorMessage;
            } else if (durableResult) {
                status = durableResult.error ? 'error' : 'complete';
                errorMessage = durableResult.error;
                toolResultText = durableResultText(durableResult);
            } else if (runtimeHint === 'client') {
                status = 'error';
                errorMessage = `Tool "${toolCall.function.name}" could not be delegated to the browser.`;
                toolResultText = errorMessage;
            } else {
                toolLedger.set(toolCall.id, {
                    callId: toolCall.id,
                    name: toolCall.function.name,
                    argumentFingerprint: decision.fingerprint,
                    state: 'running',
                });
                setToolState(toolCall.id, {
                    id: toolCall.id,
                    name: toolCall.function.name,
                    status: 'loading',
                    runtime: runtimeHint === 'hybrid' ? 'hybrid' : 'server',
                    args: toolCall.function.arguments,
                    argument_fingerprint: decision.fingerprint,
                });
                await emitToolState();
                const execution = await executeServerTool(
                    target,
                    route?.action === 'call' ? JSON.stringify(route.arguments) : toolCall.function.arguments,
                    {
                        subject: params.context.userId,
                        workspaceId: params.context.workspaceId,
                        threadId: params.context.threadId,
                        messageId: params.context.messageId,
                        callId: toolCall.id,
                        requestId: params.jobId,
                        abortSignal:
                            params.abortSignal ?? new AbortController().signal,
                    },
                    { definition: admittedDefinition },
                    target === 'search_models' ? {
                        modelCatalog: async (signal) => {
                            // The OpenRouter catalog never receives an OpenAI chat's key.
                            if (isOpenAiModel(params.body.model)) throw new Error('Model search is available only for OpenRouter models.');
                            try {
                                const catalog = await fetchOpenRouterCatalog(createOpenRouterClient({
                                    apiKey: params.apiKey, serverURL: useRuntimeConfig().openrouterBaseUrl,
                                }), signal, { deadlineMs: 15_000 });
                                const policy = params.context.execution?.workspaceModels ?? params.context.workspaceModels;
                                return policy ? catalog.filter(model => !isModelHidden(policy, model.id)) : catalog;
                            } catch {
                                throw new Error('Model catalog is unavailable.');
                            }
                        },
                    } : undefined
                );
                if (execution.error) {
                    status = execution.runtime === 'client' ? 'skipped' : 'error';
                    errorMessage = execution.error;
                    toolResultText = `Error executing tool "${toolCall.function.name}": ${execution.error}`;
                } else {
                    toolResultText = execution.result || '';
                }
            }

            const projectedResult = projectToolResultBounded(toolResultText);
            const modelResult = durableResult?.modelResult ?? params.context.execution?.toolReceipts
                ?.find(row => row.id === toolCall.id && row.outcome?.result === toolResultText)?.outcome?.modelResult;
            if (modelResult) projectedResult.model = projectToolResultBounded(modelResult).model;
            if (replayReference) projectedResult.durable = replayReference;
            else if (retained.has(toolCall.id)) projectedResult.durable = retained.get(toolCall.id)!;
            else if (historyJob) projectedResult.durable = await retainBackgroundToolResult(historyJob, projectedResult.durable, toolCall.id);
            logBackgroundEvent('info', 'background.tools.call.completed', {
                jobId: params.jobId,
                toolCallId: toolCall.id,
                toolName: toolCall.function.name,
                status,
                argumentMetadata: sensitiveValueMetadata(
                    toolCall.function.arguments
                ),
                resultMetadata:
                    status === 'complete'
                        ? sensitiveValueMetadata(toolResultText)
                        : undefined,
                errorMetadata: errorMessage
                    ? sensitiveValueMetadata(errorMessage)
                    : undefined,
            });
            toolLedger.set(toolCall.id, {
                callId: toolCall.id,
                name: toolCall.function.name,
                argumentFingerprint: decision.fingerprint,
                state: status === 'complete' ? 'completed' : 'failed',
                result: status === 'complete' ? projectedResult.durable : undefined,
                error: status === 'complete' ? undefined : errorMessage,
            });
            // The durable callback already flushed and published the complete
            // transcript. Locally rejected calls still need their first write.
            const published = durableResult && retained.has(toolCall.id);
            if (!published) finishTool(toolCall, decision.fingerprint, status,
                durableResult ? 'server' : runtimeHint === 'client' || runtimeHint === 'hybrid' ? runtimeHint : 'server',
                projectedResult.durable, errorMessage);
            normalizedState = settleNormalizedTool(
                normalizedState,
                toolCall.id,
                status === 'complete'
                    ? { status: 'complete', result: projectedResult.durable }
                    : {
                          status: status === 'skipped' ? 'skipped' : 'error',
                          error: errorMessage,
                      }
            );
            if (!published) await emitToolState();
            orMessages.push(toolMessage(toolCall, projectedResult.model));
        }
        normalizedState = finishNormalizedIteration(
            normalizedState,
            toolIterationLimit
        ).state;
        await persistToolCheckpoint(undefined, undefined);
        return false;
    };
    logBackgroundEvent('info', 'background.tools.started', {
        jobId: params.jobId,
        userId: params.context.userId,
        workspaceId: params.context.workspaceId,
        threadId: params.context.threadId,
        messageId: params.context.messageId,
        model: params.body.model,
        requestedTools: tools?.map((tool) => tool.function.name) ?? [],
    });

    initJobLiveState(params.jobId, { contentBase, reasoningBase, attempt, usage: requestUsage });
    let drainContinuation: (reason?: 'interrupted' | 'stopped') => void = () => {};
    try {
        const resumedQueue = params.context.execution?.pendingToolCalls as ToolCall[] | undefined;
        if (resumed?.terminal === 'failed' || resumed?.terminal === 'aborted')
            throw new Error('Cannot resume a failed or aborted generation.');
        if (normalizedState.terminal === 'active' && resumedQueue?.length) {
            // Older checkpoints may have a queue without a reducer snapshot.
            if (!resumed) normalizedState.iterationToolCallIds = resumedQueue.map(call => call.id);
            const parked = await processToolQueue(routing ? routingDiscoveriesLast(resumedQueue) : resumedQueue);
            if (parked) return;
        } else if (resumed?.terminal === 'active' && resumed.iteration > 0) {
            // A browser result can settle the last call without a remaining queue.
            normalizedState = finishNormalizedIteration(normalizedState, toolIterationLimit).state;
        }
        while (normalizedState.terminal === 'active') {
            let firstText = true;
            let firstReasoning = true;
            const continuation = params.context.execution?.continuation;
            const normalizer = continuation && normalizedState.iteration === 0
                ? createContinuationDeltaNormalizer(contentBase, continuation.prefix) : null;
            normalizedState = beginNormalizedIteration(normalizedState);
            const loopIteration = normalizedState.iteration;
            logBackgroundEvent('info', 'background.tools.iteration.started', {
                jobId: params.jobId,
                iteration: loopIteration,
            });
            await assertJobNotAborted({
                provider: params.provider,
                jobId: params.jobId,
                abortSignal: params.abortSignal,
            });

            const { providerBody } = await prepareIteration();
            const usagePrefix = await captureBackgroundUsagePrefix(providerBody);
            const usageRequestId = crypto.randomUUID();
            const { assertServerProjectExecutionSupported } = await import('../chat/project-policy');

            let dispatchRecorded = false;
            const openUpstream = async (body: Record<string, unknown>) => {
                await assertServerProjectExecutionSupported({ subject: params.context.userId,
                    workspaceId: params.context.workspaceId, threadId: params.context.threadId,
                    abortSignal: params.abortSignal ?? AbortSignal.timeout(10_000) }, 'workspace.write');
                await assertJobNotAborted({ provider: params.provider, jobId: params.jobId, abortSignal: params.abortSignal });
                if (!dispatchRecorded) await beginModelDispatch(params.jobId, params.context, params.provider);
                await assertModelDispatchLease(params.jobId, params.context, params.provider, params.abortSignal);
                dispatchRecorded = true;
                return openChatUpstream(body, params.apiKey, { referer: params.referer, signal: params.abortSignal });
            };
            const { response: upstream, errorText: refusedText } = await sendWithAffordableReply(openUpstream, providerBody, {
                defaultAllowance: params.context.execution?.delegationRecoveryPolicy !== 'v1' &&
                    !!params.contextPolicy && params.contextPolicy.requestedCompletionTokens == null,
                signal: params.abortSignal,
            });

            if (!upstream.ok || !upstream.body) {
                const errorText = refusedText ?? await readResponseTextWithIdleDeadline(upstream, {
                    signal: params.abortSignal,
                }).catch(() => '<no body>');
                logBackgroundEvent('warn', 'background.tools.upstream_rejected', {
                    jobId: params.jobId,
                    iteration: loopIteration,
                    status: upstream.status,
                    responseMetadata: sensitiveValueMetadata(errorText),
                });
                const metadata = { ...normalizeProviderResponseError(errorText, upstream.status,
                    { credentialSource: params.context.credentialSource ?? params.context.execution?.credentialSource,
                        router: isOpenAiModel(params.body.model) ? 'openai' : undefined }),
                    retryAfterMs: parseRetryAfter(upstream.headers.get('retry-after')) };
                throw Object.assign(new OpenRouterStreamError(presentError(metadata).message, { ...metadata, status: upstream.status }),
                    { confirmedModelRejection: !upstream.ok });
            }

            const pendingToolCalls: ToolCall[] = [];
            let loopContent = '';
            let providerState: Record<string, unknown>[] = [];
            drainContinuation = (reason) => {
                const tail = normalizer?.finish(reason);
                if (tail) {
                    normalizedState = reduceNormalizedStreamEvent(normalizedState, { type: 'text', text: tail });
                    fullContent = contentBase + normalizedState.cumulativeText;
                    loopContent = normalizedState.iterationText;
                    chunks = normalizedState.chunks;
                }
            };
            const events = readBackgroundModelEvents(upstream.body, params.body.model, params.streamedFieldMode, params.abortSignal);
            const stream = normalizer
                ? readContinuationEvents(events, error => progress.drainOnReadFailure(error, drainContinuation))
                : events;
            for await (const evt of stream) {
                progress.check();
                if (evt.type === 'provider_state') { providerState = evt.items; continue; }
                const usage = evt.type === 'usage' ? normalizeOpenAiUsage(evt.usage, usagePrefix?.model ?? '') : undefined;
                const measuredEvent = evt.type === 'usage' && usage
                    ? { ...evt, usage, requestUsage: attachRequestUsage(usagePrefix, usage, {
                        requestId: usageRequestId, iteration: loopIteration, measuredAt: Date.now(),
                    }) } : evt;
                const event = evt.type === 'text' && normalizer
                    ? { ...evt, text: normalizer.push(evt.text) } : measuredEvent;
                if (event.type === 'text' && !event.text) continue;
                normalizedState = reduceNormalizedStreamEvent(normalizedState, event);
                if (evt.type === 'usage' && normalizedState.requestUsage) {
                    requestUsage = normalizedState.requestUsage;
                    await progress.saveUsage();
                }
                if (event.type === 'text') {
                    fullContent = contentBase + normalizedState.cumulativeText;
                    loopContent = normalizedState.iterationText;
                    chunks = normalizedState.chunks;
                    progress.delta(firstText);
                    firstText = false;
                }
                if (evt.type === 'reasoning' && evt.text) {
                    fullReasoning = reasoningBase + normalizedState.reasoningText;
                    progress.delta(firstReasoning);
                    firstReasoning = false;
                }
                if (evt.type === 'tool_call') {
                    const toolCall = evt.tool_call;
                    logBackgroundEvent('info', 'background.tools.call.received', {
                        jobId: params.jobId,
                        iteration: loopIteration,
                        toolCallId: toolCall.id,
                        toolName: toolCall.function.name,
                        argumentMetadata: sensitiveValueMetadata(toolCall.function.arguments),
                    });
                    pendingToolCalls.push(toolCall);
                    if (!toolStates.has(toolCall.id)) {
                        const fingerprint = toolCallFingerprint(
                            toolCall.function.name,
                            toolCall.function.arguments
                        );
                        setToolState(toolCall.id, {
                            id: toolCall.id,
                            name: toolCall.function.name,
                            status: 'pending',
                            text_offset: fullContent.length,
                            args: toolCall.function.arguments,
                            argument_fingerprint: fingerprint,
                        });
                        toolLedger.set(toolCall.id, {
                            callId: toolCall.id,
                            name: toolCall.function.name,
                            argumentFingerprint: fingerprint,
                            state: 'pending',
                        });
                    }
                    await emitToolState();
                }
            }

            drainContinuation();
            await progress.flush();

            if (normalizedState.iterationToolCallIds.length === 0) {
                normalizedState = finishNormalizedIteration(
                    normalizedState,
                    toolIterationLimit
                ).state;
                break;
            }

            const iterationCalls = routing ? routingDiscoveriesLast(pendingToolCalls) : pendingToolCalls;
            orMessages.push({
                role: 'assistant',
                content: [{ type: 'text', text: loopContent || '' }],
                ...(providerState.length ? { _openai_reasoning: providerState } : {}),
                tool_calls: iterationCalls.map((toolCall) => ({
                    id: toolCall.id,
                    type: 'function' as const,
                    function: {
                        name: toolCall.function.name,
                        arguments: toolCall.function.arguments,
                    },
                })),
            });
            for (const [position, toolCall] of iterationCalls.entries()) {
                toolReplay.set(toolCall.id, {
                    text_offset: fullContent.length,
                    tool_round: nextToolRound,
                    tool_round_position: position,
                });
                const state = toolStates.get(toolCall.id);
                if (state) setToolState(toolCall.id, state);
            }
            nextToolRound += 1;
            if (params.context.execution?.modelDispatch === 'started' || params.context.execution?.delegationRecoveryPolicy === 'v1')
                await persistToolCheckpoint(iterationCalls, undefined, params.context.execution.delegationRecoveryPolicy === 'v1');
            const parked = await processToolQueue(iterationCalls);
            if (parked) return;
        }

        await terminal.requireStreaming();
        await progress.flush();
        await terminal.complete(normalizedState.completionNotice);
    } catch (err) {
        if (isBackgroundJobLeaseLost(err)) throw err;
        await progress.recover();
        await terminal.fail(err, normalizedState.iteration, () => drainContinuation('stopped'));
    } finally {
        progress.dispose();
        pauseJobLiveState(params.jobId, attempt);
    }
}

/**
 * Stream in the background without keeping a client connection open.
 */
export async function executeBackgroundJob(
    jobId: string,
    params: BackgroundStreamParams,
    provider: DurableBackgroundJobProvider,
    abortSignal?: AbortSignal
): Promise<void> {
    // Capture before the first asynchronous boundary: provenance and bytes sent
    // must not observe later caller/tool-loop mutations of an admitted payload.
    const admittedBody = JSON.parse(JSON.stringify(params.body)) as Record<string, unknown>;
    const admittedJob = await provider.getJob(jobId, params.userId);
    if (params.leaseOwner && admittedJob?.leaseOwner !== params.leaseOwner) {
        throw createBackgroundJobLeaseLostError();
    }
    if (hasReservedConnectorTools(admittedBody.tools)) throw new Error(CONNECTOR_TOOLS_UNAVAILABLE);
    params = { ...params, body: admittedBody, attempt: params.attempt ?? admittedJob?.attempts };
    const signal =
        abortSignal ??
        provider.getAbortController?.(jobId)?.signal ??
        new AbortController().signal;

    // Strip internal fields from body before sending to OpenRouter
    const {
        _background,
        _threadId,
        _messageId,
        _backgroundAdmissionId,
        _backgroundMode,
        _toolRuntime,
        _toolRouting,
        _clientDeviceId,
        _streamedFieldMode,
        _history,
        _context,
        _delegationDefaults,
        _durableDelegation,
        _mediaDefaults,
        ...cleanBody
    } = admittedBody;
    const toolRuntime =
        typeof _toolRuntime === 'object' && _toolRuntime !== null
            ? (_toolRuntime as Record<string, string>)
            : undefined;
    const streamedFieldMode = normalizeStreamedFieldMode(_streamedFieldMode);

    const hasTools =
        Array.isArray(cleanBody.tools) && cleanBody.tools.length > 0;

    if (hasTools) {

        await consumeBackgroundStreamWithTools({
            jobId, initialJob: admittedJob,
            body: cleanBody,
            apiKey: params.apiKey,
            referer: params.referer,
            provider,
            context: params,
            toolRuntime,
            toolRouting: toolRoutingAdmission.safeParse(_toolRouting).data,
            shouldNotify: () => !hasJobViewers(jobId),
            abortSignal: signal,
            streamedFieldMode,
            contextPolicy: await resolveServerContextPolicy(admittedBody, params.apiKey, useRuntimeConfig().openrouterBaseUrl, signal),
        });
        return;
    }

    const contextPolicy = await resolveServerContextPolicy(admittedBody, params.apiKey, useRuntimeConfig().openrouterBaseUrl, signal);
    const { providerBody } = await admitServerProviderBody(cleanBody, contextPolicy, signal);
    const usagePrefix = await captureBackgroundUsagePrefix(providerBody);
    const { assertServerProjectExecutionSupported } = await import('../chat/project-policy');
    let dispatchRecorded = false;
    const openUpstream = async (body: Record<string, unknown>) => {
        await assertServerProjectExecutionSupported({ subject: params.userId, workspaceId: params.workspaceId,
            threadId: params.threadId, abortSignal: signal }, 'workspace.write');
        await assertJobNotAborted({ provider, jobId, abortSignal: signal });
        if (!dispatchRecorded) await beginModelDispatch(jobId, params, provider);
        await assertModelDispatchLease(jobId, params, provider, signal);
        dispatchRecorded = true;
        return openChatUpstream(body, params.apiKey, { referer: params.referer, signal });
    };
    const { response: upstream, errorText: refusedText } = await sendWithAffordableReply(openUpstream, providerBody, {
        defaultAllowance: params.execution?.delegationRecoveryPolicy !== 'v1' &&
            !!contextPolicy && contextPolicy.requestedCompletionTokens == null,
        signal,
    });

    if (!upstream.ok || !upstream.body) {
        const errorText = refusedText ?? await readResponseTextWithIdleDeadline(upstream, {
            signal,
        }).catch(() => '<no body>');

        const metadata = { ...normalizeProviderResponseError(errorText, upstream.status,
            { credentialSource: params.credentialSource ?? params.execution?.credentialSource,
                router: isOpenAiModel(providerBody.model) ? 'openai' : undefined }),
            retryAfterMs: parseRetryAfter(upstream.headers.get('retry-after')) };
        throw Object.assign(new OpenRouterStreamError(presentError(metadata).message, { ...metadata, status: upstream.status }),
            { confirmedModelRejection: !upstream.ok });
    }

    await consumeBackgroundStream({
        jobId, initialJob: admittedJob,
        stream: upstream.body,
        abortSignal: signal,
        context: params,
        provider,
        shouldNotify: () => !hasJobViewers(jobId),
        streamedFieldMode,
        usagePrefix,
    });
}

/**
 * Purpose:
 * Expose background streaming availability for route handlers.
 */
export function isBackgroundStreamingAvailable(): boolean {
    return isBackgroundStreamingEnabled();
}
