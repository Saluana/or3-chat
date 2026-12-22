import { emitWorkspaceAction, filterTurnCatalog } from '~/core/hooks/workspace-actions';
import { workspaceFilesAvailable } from '~/utils/chat/workspace-access';
import { hasMediaGeneration } from '~~/shared/or-media/types';
import type { TypedHookEngine } from '~/core/hooks/typed-hooks';
import type { ChatRequest as ChatRequestScope } from './requestController';
import type { NativeExecutionInput, StoredMessage } from './nativeExecutionTypes';
import type { NativeRecoveryCheckpoint } from '~/utils/chat/native-recovery';
import { recoverySourceFingerprint, recoveryProjectFingerprint, recoveryUserEditId } from '~/utils/chat/native-recovery';
import type { SendMessageParams, SendResult, ToolDefinition } from '~/utils/chat/types';
import { getDb, getWorkspaceGeneration } from '~/db/client';
import { latestRetryUser, prepareMessagePatchInDb } from '~/db/messages';
import { newId, getWriteTxTableNames } from '~/db/util';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { useModelStore } from '~/composables/chat/useModelStore';
import { filterTurnTools } from '~/utils/chat/turn-model';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { cloudMode } from '~/utils/connectors/cloud-client';
import { isDeviceConnectorToolName } from '~~/shared/chat/connector-tool-names';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import { removeSavedRoutingHint } from '~/utils/chat/tool-routing';
import { readToolRouting, toolsWithToolRouting } from '~~/shared/chat/tool-routing';
import { readChatToolPreferences } from '~/utils/chat/tool-preferences';
import { placeHistoryTools } from '~/utils/chat/history-placement';
import { getBackgroundClientToolCapability, prepareOpenRouterRequest } from '~/utils/chat/openrouterStream';
import { getChatModalities } from '~/utils/chat/messages';
import { assistantTranscriptData } from '~/utils/chat/transcript';
import { createForegroundGenerationLease } from '~/utils/chat/generation-lease';
import { resolveOpenRouterLegacySelection, openRouterToolCapability } from '~~/shared/openrouter/selection';
import { resolveReasoningConfig } from '~~/shared/openrouter/reasoning';
import { isReadOnlyTool, toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { cloudConnectorBindingEquals } from '~~/shared/chat/cloud-connectors';
import { ChatContextAdmissionError, contextAdmissionFailureReason, type ContextRequestPolicy } from '~~/shared/chat/context-budget';
import { DELEGATE_CHAT_TOOL } from '~~/shared/chat/delegation';
import { DelegationDefaultsSchema } from '~~/shared/chat/delegation-checkpoint';
import { delegationPreparationFilters, hasUnsafeDelegationFilter, canUseDurableDelegation, placeServerModelSearch } from './delegationPolicy';

/** Tracks only recovery eligibility; request finalization remains with requestController. */
export function createNativeRecoveryCandidates() {
    const candidates = new WeakMap<ChatRequestScope, { checkpoint: NativeRecoveryCheckpoint; providerAccepted: boolean }>();
    return {
        shouldCleanup(scope: ChatRequestScope, result: SendResult) {
            const candidate = candidates.get(scope);
            return !!candidate && !(result.status === 'failed' && result.reason === 'context_full' && !candidate.providerAccepted);
        },
        prepared(scope: ChatRequestScope, checkpoint: NativeRecoveryCheckpoint) {
            candidates.set(scope, { checkpoint, providerAccepted: false });
        },
        accepted(scope: ChatRequestScope) {
            candidates.get(scope)!.providerAccepted = true;
        },
        acceptedIfPresent(scope: ChatRequestScope) {
            const candidate = candidates.get(scope);
            if (candidate) candidate.providerAccepted = true;
        },
        async cleanup(scope: ChatRequestScope, result: SendResult): Promise<void> {
            const candidate = candidates.get(scope);
            if (!candidate) return;
            try {
                await scope.originDb.transaction('rw', scope.originDb.chat_request_recoveries, async () => {
                    const saved = await scope.originDb.chat_request_recoveries.get(candidate.checkpoint.thread_id);
                    if (saved?.request_id === scope.requestId) await scope.originDb.chat_request_recoveries.delete(saved.thread_id);
                });
            } catch {
                if (result.status === 'failed') result.error += ' Local recovery cleanup failed. Keep this draft and retry after local storage is available.';
            }
        },
    };
}

// Deferred tool groups can finish registering in a different order after reload.
// Restore the saved order, using only current definitions that still match one-to-one.
function restoreToolOrder(current: ToolDefinition[], saved: readonly (Partial<ToolDefinition> | null | undefined)[]) {
    if (current.length !== saved.length) return null;
    const byName = new Map(current.map(tool => [tool.function.name, tool]));
    if (byName.size !== current.length) return null;
    const ordered: ToolDefinition[] = [];
    for (const snapshot of saved) {
        // A persisted checkpoint can contain incomplete or malformed tool entries.
        const name = snapshot?.function?.name;
        if (!snapshot || typeof name !== 'string') return null;
        const tool = byName.get(name);
        if (!tool || !toolDefinitionEquals(tool, snapshot)
            || !cloudConnectorBindingEquals(tool.ui?.cloudConnector, snapshot.ui?.cloudConnector)) return null;
        byName.delete(name);
        ordered.push(tool);
    }
    return ordered;
}

/** Recovery retains the original checkpoint and request controller; it owns no second lifecycle. */
export function createNativeRecovery(ports: {
    defaultModel: string;
    forceForeground?: boolean;
    excludedTools?: readonly string[];
    backgroundAllowed: () => boolean;
    taskPrompt: () => unknown;
    hooks: TypedHookEngine;
    onAdmitted: (scope: ChatRequestScope, userId: string, assistantId: string, streamId: string) => void;
    execute: (input: NativeExecutionInput) => Promise<SendResult>;
}) {
    return async function recoverNativeTurn(requestScope: ChatRequestScope, checkpoint: NativeRecoveryCheckpoint, params: SendMessageParams): Promise<SendResult> {
        const requestId = requestScope.requestId; const db = requestScope.originDb; const generation = getWorkspaceGeneration();
        const signal = requestScope.abortController!.signal;
        const owns = () => !requestScope.cancelled && !signal.aborted && requestScope.ownsView()
            && getDb() === db && getWorkspaceGeneration() === generation;
        const unavailable = (error: string): SendResult => ({ status: 'failed', requestId, reason: 'unavailable', error,
            userMessageId: checkpoint.user_message_id, assistantMessageId: checkpoint.assistant_message_id });
        const [userDbMsg, savedAssistant] = await Promise.all([db.messages.get(checkpoint.user_message_id), db.messages.get(checkpoint.assistant_message_id)]);
        if (!owns()) return { status: 'aborted', requestId, reason: 'aborted' };
        if (!userDbMsg || recoveryUserEditId(userDbMsg) !== checkpoint.user_edit_id || userDbMsg.deleted || userDbMsg.role !== 'user' || userDbMsg.thread_id !== checkpoint.thread_id
            || !savedAssistant || savedAssistant.deleted || savedAssistant.pending || savedAssistant.role !== 'assistant'
            || savedAssistant.thread_id !== checkpoint.thread_id || typeof (savedAssistant.data as Record<string, unknown> | null)?.background_job_id === 'string'
            || typeof (savedAssistant.data as Record<string, unknown> | null)?.superseded_by === 'string')
            return unavailable('This saved attempt is no longer available for initial recovery.');
        const assistantData = savedAssistant.data as Record<string, unknown> | null;
        if (savedAssistant.error !== 'context_full' || assistantData?.request_id !== checkpoint.request_id)
            return unavailable('This attempt was not an initial context rejection. Use its normal retry or continuation.');
        if (assistantData.turn_id !== userDbMsg.id || assistantData.parent_turn_id !== userDbMsg.id)
            return unavailable('The saved assistant no longer belongs to this user turn.');
        if (assistantData.content || assistantData.reasoning_text || savedAssistant.file_hashes)
            return unavailable('This generation already has output. Use its normal continuation or compact the conversation.');
        const masterPrompt = useAiSettings().settings.value.masterSystemPrompt; const taskPrompt = ports.taskPrompt();
        if (checkpoint.source_fingerprint !== await recoverySourceFingerprint(db, checkpoint.thread_id, savedAssistant.id, masterPrompt, taskPrompt))
            return unavailable('The saved conversation changed. Edit the draft to prepare a new request.');
        const { resolveChatProject } = await import('~/db/project-workspace');
        const projectId = await resolveChatProject(db, checkpoint.thread_id);
        requestScope.expectedProjectId = projectId;
        const store = useModelStore(); const preference = await useAiSettings().captureContextPreference();
        const selection = resolveOpenRouterLegacySelection({ ...params, model: params.model || ports.defaultModel });
        const modelId = selection.requestModel;
        const readiness = await store.resolveContextModel(modelId, { signal });
        if (!readiness.ok) return { status: 'failed', requestId, reason: readiness.code,
            error: 'Refresh this model’s capacity before recovering the saved turn.', userMessageId: userDbMsg.id, assistantMessageId: savedAssistant.id };
        const metadata = store.catalog.value.find((row) => row.id === readiness.modelId) ?? store.favoriteModels.value.find((row) => row.id === readiness.modelId);
        const reasoning = selection.thinking
            ? resolveReasoningConfig({ model: metadata, enabled: true, effort: params.reasoningEffort }) : undefined;
        if (projectId) {
            if (typeof checkpoint.project_query !== 'string')
                return unavailable('The saved attempt lacks its admitted project query. Edit the draft to prepare a fresh request.');
            const { buildProjectContext, captureProjectOperation } = await import('~/utils/projects/context');
            const snapshot = await buildProjectContext(captureProjectOperation(signal, checkpoint.thread_id), checkpoint.thread_id,
                checkpoint.project_query,
                readiness.metadata.architecture?.input_modalities?.includes('image') === true, projectId);
            if (!snapshot || !checkpoint.project_fingerprint || await recoveryProjectFingerprint(snapshot) !== checkpoint.project_fingerprint)
                return unavailable('Project context changed. Edit the draft to prepare a fresh request.');
            requestScope.projectContext = snapshot;
        } else if (checkpoint.project_fingerprint) return unavailable('The saved chat changed projects. Prepare a fresh request.');
        const filterProjectTools = (tools: ToolDefinition[]) =>
            filterTurnTools(tools, modelId, { project: requestScope.projectContext?.settings, cloud: cloudMode.value });
        const readOnlyRetry = checkpoint.input.retryReadOnly === true;
        const getAdvertisedTools = async () => openRouterToolCapability(metadata) === 'unsupported' ? []
            : filterProjectTools(useToolRegistry().getEnabledDefinitions({ workspaceId: requestScope.workspaceId, threadId: checkpoint.thread_id }, await readChatToolPreferences(db, checkpoint.thread_id))
                .filter(tool => (!readOnlyRetry || isReadOnlyTool(tool)) && !ports.excludedTools?.includes(tool.function.name)));
        const eligibleTools = await getAdvertisedTools();
        const currentTools = await filterTurnCatalog(eligibleTools, {
            workspaceId: requestScope.workspaceId, threadId: checkpoint.thread_id, requestId,
        });
        const advertisedToolDefs = restoreToolOrder(currentTools, checkpoint.tools);
        if (!advertisedToolDefs)
            return unavailable('The saved attempt’s tools changed or this model cannot use them. Restore its tools or edit the draft for a new request.');
        const connectorForeground = advertisedToolDefs.some(tool => isDeviceConnectorToolName(tool.function.name) ||
            ((cloudMode.value || preference.experimentalToolRouting) && isConnectorToolName(tool.function.name)));
        const forceForeground = readOnlyRetry || connectorForeground || ports.forceForeground;
        let enabledToolDefs = await placeHistoryTools(structuredClone(advertisedToolDefs), { background: !forceForeground && !projectId && ports.backgroundAllowed(), threadId: checkpoint.thread_id, signal });
        const hasBrowserTools = enabledToolDefs.some((tool) => tool.runtime === 'client');
        // A durable retry may outlive the server version that accepted the original turn.
        const browserToolCapability = forceForeground || !hasBrowserTools || !ports.backgroundAllowed()
            ? undefined : await getBackgroundClientToolCapability(signal, { force: true });
        const bridgeReady = (!browserToolCapability || browserToolCapability.available) &&
            (!hasMediaGeneration(advertisedToolDefs) || (browserToolCapability?.durableMedia === true && workspaceFilesAvailable()));
        const modalities = getChatModalities(readiness.metadata); const allowBackgroundStreaming = !forceForeground && !projectId && ports.backgroundAllowed() && bridgeReady && modalities.length === 1 && modalities[0] === 'text';
        enabledToolDefs = placeServerModelSearch(enabledToolDefs, allowBackgroundStreaming && browserToolCapability?.serverModelSearch === true);
        const foregroundToolDefs = enabledToolDefs.filter((tool) => tool.runtime !== 'server');
        const contextPolicy: ContextRequestPolicy = { model: readiness.metadata, source: readiness.source,
            userMaxContextTokens: preference.maxContextTokens, requestedCompletionTokens: params.maxCompletionTokens };
        const orMessages = removeSavedRoutingHint(structuredClone(checkpoint.messages), readToolRouting(userDbMsg.data)?.hint);
        const executionTools = allowBackgroundStreaming ? enabledToolDefs : foregroundToolDefs;
        const providerTools = preference.experimentalToolRouting ? toolsWithToolRouting(executionTools) : executionTools;
        const savedDelegationDefaults = DelegationDefaultsSchema.safeParse(checkpoint.delegation_defaults);
        const delegationDefaults = allowBackgroundStreaming && browserToolCapability?.defaultsCapture
            && enabledToolDefs.some(tool => tool.function.name === DELEGATE_CHAT_TOOL) && savedDelegationDefaults.success
            && !delegationPreparationFilters.some(name => hasUnsafeDelegationFilter(ports.hooks, name)) && !ports.hooks.hasAction('ai.chat.send:action:before')
            ? savedDelegationDefaults.data : undefined;
        const durableDelegation = canUseDurableDelegation(enabledToolDefs, delegationDefaults,
            allowBackgroundStreaming && browserToolCapability?.durableDelegation === true);
        try {
            await prepareOpenRouterRequest({ projectContext: requestScope.projectContext, model: modelId, orMessages, modalities, reasoning, contextPolicy, signal,
                tools: providerTools.length ? providerTools : undefined });
        } catch (error) {
            if (!(error instanceof ChatContextAdmissionError)) throw error;
            return { status: 'failed', requestId, reason: contextAdmissionFailureReason(error) ?? 'context_full',
                error: error.message, userMessageId: userDbMsg.id, assistantMessageId: savedAssistant.id };
        }
        if (!owns()) return { status: 'aborted', requestId, reason: 'aborted' };
        if (JSON.stringify(eligibleTools) !== JSON.stringify(await getAdvertisedTools()))
            return unavailable('Tool selection changed during recovery. Retry the saved attempt again.');
        const newStreamId = newId();
        const prepared = await prepareMessagePatchInDb(db, savedAssistant.id, {
            pending: true, error: null, stream_id: newStreamId,
            data: {
                ...assistantTranscriptData({ turnId: userDbMsg.id, requestId, generationId: newStreamId, mode: 'foreground' }),
                generation_state: 'streaming', content: '', reasoning_text: null, tool_calls: null, background_job_id: undefined,
                background_admission_id: undefined, background_job_status: undefined, ...createForegroundGenerationLease(requestId),
            },
        });
        if (!prepared) return unavailable('The saved attempt is no longer available.');
        const reset = await db.transaction('rw', [...new Set([...getWriteTxTableNames(db, 'messages', { includeTombstones: true }), 'threads', 'projects', 'posts', 'chat_request_recoveries'])], async () => {
            if (!owns() || useAiSettings().settings.value.masterSystemPrompt !== masterPrompt || ports.taskPrompt() !== taskPrompt
                || checkpoint.source_fingerprint !== await recoverySourceFingerprint(db, checkpoint.thread_id, savedAssistant.id, masterPrompt, taskPrompt)) return false;
            if (params.retryRecoveryRequestId) {
                const latest = await latestRetryUser(db, checkpoint.thread_id);
                const currentCheckpoint = await db.chat_request_recoveries.get(checkpoint.thread_id);
                if (latest?.id !== userDbMsg.id || currentCheckpoint?.request_id !== checkpoint.request_id) return false;
            }
            const current = await db.messages.get(savedAssistant.id);
            if (!current || current.clock !== savedAssistant.clock || current.pending || current.deleted) return false;
            return prepared.commit();
        });
        if (!reset) return unavailable('The saved attempt changed before recovery could start.');
        await prepared.afterCommit(reset);
        emitWorkspaceAction(['ai.chat.recovery:action:resumed', { workspaceId: requestScope.workspaceId,
            threadId: checkpoint.thread_id, messageId: savedAssistant.id, requestId, previousRequestId: checkpoint.request_id }]);
        requestScope.userMessageId = userDbMsg.id; requestScope.assistantMessageId = savedAssistant.id;
        const assistantDbMsg = await db.messages.get(savedAssistant.id) as StoredMessage;
        if (!owns()) throw new DOMException('Recovery canceled after admission.', 'AbortError');
        requestScope.userMessageId = userDbMsg.id; requestScope.assistantMessageId = assistantDbMsg.id; requestScope.assistantRecord = assistantDbMsg;
        ports.onAdmitted(requestScope, userDbMsg.id, assistantDbMsg.id, newStreamId);
        return await ports.execute({ requestScope, userDbMsg, assistantDbMsg, newStreamId, modelId, orMessages, modalities, reasoning, contextPolicy,
            enabledToolDefs, foregroundToolDefs, allowBackgroundStreaming, delegationDefaults, durableDelegation, startedAt: Date.now(),
            recoveryInput: { ...checkpoint.input, ...params, content: checkpoint.input.content, retryReadOnly: checkpoint.input.retryReadOnly },
            projectQuery: checkpoint.project_query, advertisedToolDefs,
            capturedPreference: preference });
    }

}
