import { readCardOrigin,
    readToolCardStates,
    type CardOrigin,
    type ToolCardStateMap,
} from '~~/shared/chat/tool-card-data';
import { readCompactionData, readRequestUsage, type CompactionData, type RequestUsage } from '~~/shared/chat/compaction';
import { readToolRouting, type ToolRoutingRecord } from '~~/shared/chat/tool-routing';
import type { Message } from '~/db/schema';
import { parseFileHashes } from '~/db/files-util';
import { normalizeStreamingMessage } from './messages';
import type { ChatMessage, ToolCall } from './types';
import { ensureUiMessage, type ToolCallInfo, type UiChatMessage } from './uiMessages';
import {
    canonicalToolResult,
    canonicalToolResultData,
} from '~~/shared/chat/canonical-tool-transcript';

import type { AnswerVersionNavigation } from './answer-revisions';

export const TRANSCRIPT_VERSION = 1 as const;

/**
 * Data key marking a row as replaced by a retry. Rows carrying a
 * `superseded_by` message id are excluded from provider context, history
 * reloads, and future sends. Only the selected turn is superseded by an
 * in-thread retry; earlier turns remain visible. The old rows are
 * preserved for audit and reload stability.
 */
export const SUPERSEDED_BY_KEY = 'superseded_by' as const;

/** True when a stored row was replaced by a later retry turn. */
export function isSupersededMessage(message: { data?: unknown }): boolean {
    const data =
        message.data && typeof message.data === 'object'
            ? (message.data as Record<string, unknown>)
            : null;
    return (
        typeof data?.[SUPERSEDED_BY_KEY] === 'string' &&
        (data[SUPERSEDED_BY_KEY] as string).length > 0
    );
}

/** Drops retry-superseded rows; returns the input array when none match. */
export function withoutSupersededMessages<T extends { data?: unknown }>(
    rows: T[]
): T[] {
    return rows.some(isSupersededMessage)
        ? rows.filter((row) => !isSupersededMessage(row))
        : rows;
}

export type TranscriptKind = 'user' | 'assistant' | 'tool_result' | 'system';
export type TranscriptTerminalState =
    | 'pending'
    | 'streaming'
    | 'complete'
    | 'failed'
    | 'aborted'
    | 'detached';

export interface CanonicalToolCall {
    callId: string;
    parentAssistantId: string;
    name: string;
    arguments: string;
    fingerprint?: string;
    status: ToolCallInfo['status'];
    outcome?: ToolCallInfo['outcome'];
    startedAt?: number;
    executionReceipt?: ToolCallInfo['executionReceipt'];
    result?: string;
    error?: string;
    completedAt?: number;
    /** Length of the assistant text when this call's results arrived; stored as `text_offset`. */
    textOffset?: number;
    toolRound?: number;
    toolRoundPosition?: number;
}

export interface CanonicalGeneration {
    generationId: string;
    requestId: string;
    mode: 'foreground' | 'background' | 'continuation' | 'workflow';
    state: TranscriptTerminalState;
    terminalError?: string | null;
}

export interface CanonicalTranscriptRecord {
    id: string;
    threadId: string;
    role: ChatMessage['role'];
    kind: TranscriptKind;
    content: ChatMessage['content'];
    reasoning: string | null;
    fileHashes: string[];
    /** Multipart history is flattened to text. Keep the omission visible to compaction. */
    hasMedia?: boolean;
    index: number;
    orderKey?: string;
    editId?: string;
    answerVersions?: AnswerVersionNavigation;
    createdAt: number;
    streamId?: string;
    pending: boolean;
    turnId: string;
    parentTurnId?: string;
    parentAssistantId?: string;
    callId?: string;
    toolName?: string;
    toolStatus?: 'complete' | 'error';
    toolCalls: CanonicalToolCall[];
    generation?: CanonicalGeneration;
    compaction?: CompactionData;
    usage?: RequestUsage;
    error?: string | null;
    /** Serialized public error envelope of a failed turn (`data.error_envelope`). */
    errorEnvelope?: string;
cardOrigin?: CardOrigin;
    toolCards?: ToolCardStateMap;
    toolRouting?: ToolRoutingRecord;
}

type StoredTranscriptMessage = Message & {
    answerVersions?: AnswerVersionNavigation;
    content?: ChatMessage['content'];
    reasoning_text?: string | null;
};

const asObject = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

function readParentAssistantId(data: Record<string, unknown>, isTool: boolean): string | undefined {
    return typeof data.parent_assistant_id === 'string' ? data.parent_assistant_id
        : isTool && typeof data.parent_turn_id === 'string' ? data.parent_turn_id : undefined;
}

const safeFileHashes = (value: string | null | undefined): string[] => {
    if (!value) return [];
    try {
        return parseFileHashes(value);
    } catch {
        return [];
    }
};

export function assistantTranscriptData(params: {
    turnId: string;
    requestId: string;
    generationId: string;
    mode: CanonicalGeneration['mode'];
    state?: TranscriptTerminalState;
}): Record<string, unknown> {
    return {
        transcript_version: TRANSCRIPT_VERSION,
        transcript_kind: 'assistant',
        turn_id: params.turnId,
        parent_turn_id: params.turnId,
        generation_id: params.generationId,
        request_id: params.requestId,
        generation_mode: params.mode,
        generation_state: params.state ?? 'pending',
    };
}

export function userTranscriptData(turnId: string): Record<string, unknown> {
    return {
        transcript_version: TRANSCRIPT_VERSION,
        transcript_kind: 'user',
        turn_id: turnId,
    };
}

export function toolResultTranscriptData(params: {
    turnId: string;
    parentAssistantId: string;
    callId: string;
    toolName: string;
    fingerprint?: string;
    status: 'complete' | 'error';
    result: string;
    error?: string;
}): Record<string, unknown> {
    return canonicalToolResultData(canonicalToolResult(params));
}

export function messageToCanonicalTranscript(
    message: StoredTranscriptMessage
): CanonicalTranscriptRecord {
    const data = asObject(message.data);
    const kind: TranscriptKind =
        message.role === 'tool'
            ? 'tool_result'
            : message.role === 'assistant'
              ? 'assistant'
              : message.role === 'system'
                ? 'system'
                : 'user';
    const parentAssistantId = readParentAssistantId(data, kind === 'tool_result');
    const content = data.content ?? message.content;
    const hasMedia = Array.isArray(content) && content.some((part: unknown) => {
        const type = asObject(part).type;
        return typeof type === 'string' && type !== 'text';
    });
    const normalized = normalizeStreamingMessage({
        content: message.content,
        reasoning_text: message.reasoning_text,
        data,
    });
    const toolCalls = normalized.toolCalls.map((call): CanonicalToolCall => ({
            callId: call.id,
            parentAssistantId: message.id,
            name: call.name,
            arguments: call.args ?? '',
            fingerprint: call.fingerprint,
            status: call.status,
            outcome: call.outcome,
            startedAt: call.startedAt,
            executionReceipt: call.executionReceipt,
            result: call.result,
            error: call.error,
            textOffset: call.text_offset,
            toolRound: call.tool_round,
            toolRoundPosition: call.tool_round_position,
        }));
    const generationId =
        typeof data.generation_id === 'string' ? data.generation_id : null;

    return {
        id: message.id,
        threadId: message.thread_id,
        role: message.role as ChatMessage['role'],
        kind,
        content: normalized.text,
        toolRouting: kind === 'user' ? readToolRouting(data) : undefined,
        reasoning: normalized.reasoningText,
        fileHashes: safeFileHashes(message.file_hashes),
        ...(hasMedia ? { hasMedia } : {}),
        index: message.index,
        orderKey: message.order_key,
        answerVersions: message.answerVersions,
        editId: typeof data.edit_id === 'string' ? data.edit_id : undefined,
        createdAt: message.created_at,
        streamId: message.stream_id ?? undefined,
        pending: message.pending === true,
        turnId: typeof data.turn_id === 'string' ? data.turn_id : message.id,
        parentTurnId:
            typeof data.parent_turn_id === 'string' ? data.parent_turn_id : undefined,
        parentAssistantId: parentAssistantId || undefined,
        callId: typeof data.tool_call_id === 'string' ? data.tool_call_id : undefined,
        toolName: typeof data.tool_name === 'string' ? data.tool_name : undefined,
        toolStatus: kind === 'tool_result' && (data.tool_status === 'complete' || data.tool_status === 'error')
            ? data.tool_status : undefined,
        toolCalls,
        generation: generationId
            ? {
                  generationId,
                  requestId:
                      typeof data.request_id === 'string' ? data.request_id : generationId,
                  mode:
                      data.generation_mode === 'background' ||
                      data.generation_mode === 'continuation' ||
                      data.generation_mode === 'workflow'
                          ? data.generation_mode
                          : 'foreground',
                  state: (
                      data.generation_state === 'pending' ||
                      data.generation_state === 'streaming' ||
                      data.generation_state === 'complete' ||
                      data.generation_state === 'failed' ||
                      data.generation_state === 'aborted' ||
                      data.generation_state === 'detached'
                  )
                      ? data.generation_state
                      : message.pending
                        ? 'streaming'
                        : 'complete',
                  terminalError:
                      typeof data.generation_error === 'string'
                          ? data.generation_error
                          : null,
              }
            : undefined,
        compaction: data.kind === 'compaction' ? readCompactionData(data.compaction) : undefined,
        usage: readRequestUsage(data.usage),
        cardOrigin: readCardOrigin(data.card_origin),
        toolCards: readToolCardStates(data.tool_cards),
        error:
            message.error ??
            (typeof data.tool_error === 'string' ? data.tool_error
                : kind === 'assistant' && typeof data.error === 'string' ? data.error : null),
        errorEnvelope:
            typeof data.error_envelope === 'string' ? data.error_envelope : undefined,
    };
}

export function toolResultKey(threadId: string, parentAssistantId: string | undefined, callId: string): string {
    return JSON.stringify([threadId, parentAssistantId, callId]);
}

/** Legacy adjacent results omit their parent; infer only a matching call in the same thread. */
function resolveLegacyToolParents(records: CanonicalTranscriptRecord[]): CanonicalTranscriptRecord[] {
    const assistantByThread = new Map<string, CanonicalTranscriptRecord>();
    return records.map(record => {
        if (record.kind !== 'tool_result') {
            if (record.kind === 'assistant') assistantByThread.set(record.threadId, record);
            else assistantByThread.delete(record.threadId);
            return record;
        }
        if (record.parentAssistantId) return record;
        const assistant = assistantByThread.get(record.threadId);
        return assistant?.toolCalls.some(call => call.callId === record.callId)
            ? { ...record, parentAssistantId: assistant.id } : record;
    });
}

/** Reconciles completed tool rows into their parent assistant call state. */
export function reconcileTranscriptToolState(
    records: CanonicalTranscriptRecord[]
): CanonicalTranscriptRecord[] {
    records = resolveLegacyToolParents(records);
    const resultByCall = new Map(
        records
            .filter((record) => record.kind === 'tool_result' && record.callId)
            .map((record) => [toolResultKey(record.threadId, record.parentAssistantId, record.callId!), record])
    );
    return records.map((record) => {
        if (record.kind !== 'assistant' || !record.toolCalls.length) return record;
        return {
            ...record,
            toolCalls: record.toolCalls.map((call) => {
                const result = resultByCall.get(toolResultKey(record.threadId, record.id, call.callId));
                if (!result) return call;
                return {
                    ...call,
                    status: result.toolStatus ?? (result.error ? 'error' : 'complete'),
                    result: typeof result.content === 'string' ? result.content : '',
                    error: result.error ?? undefined,
                };
            }),
        };
    });
}

/** Shared by the pane seed and the provider transcript. */
export function projectToolCall(call: CanonicalToolCall) {
    return {
        id: call.callId,
        name: call.name,
        outcome: call.outcome,
        ...(call.startedAt === undefined ? {} : { startedAt: call.startedAt }),
        executionReceipt: call.executionReceipt,
        args: call.arguments,
        status: call.status,
        result: call.result,
        error: call.error,
        fingerprint: call.fingerprint,
        ...(call.textOffset === undefined ? {} : { text_offset: call.textOffset }),
        ...(call.toolRound === undefined ? {} : { tool_round: call.toolRound }),
        ...(call.toolRoundPosition === undefined ? {} : { tool_round_position: call.toolRoundPosition }),
    };
}

export function projectTranscriptForOpenRouter(
    input: CanonicalTranscriptRecord[]
): ChatMessage[] {
    const records = reconcileTranscriptToolState(input);
    const durableResultByCall = new Map(records.filter((record) => record.kind === 'tool_result' && record.callId)
        .map((record) => [toolResultKey(record.threadId, record.parentAssistantId, record.callId!), record]));
    function project(record: CanonicalTranscriptRecord): ChatMessage {
        const toolCalls: ToolCall[] | undefined = record.toolCalls.length
            ? record.toolCalls.map((call) => ({
                  id: call.callId,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
              }))
            : undefined;
        return {
            thread_id: record.threadId,
            id: record.id,
            ...(record.answerVersions ? { answerVersions: record.answerVersions } : {}),
            role: record.role,
            content: record.content,
            file_hashes: record.fileHashes.length
                ? JSON.stringify(record.fileHashes)
                : undefined,
            reasoning_text: record.reasoning,
            error: record.error,
            index: record.index,
            order_key: record.orderKey,
            created_at: record.createdAt,
            stream_id: record.streamId,
            pending: record.pending,
            name: record.toolName,
            tool_call_id: record.callId,
            tool_calls: toolCalls,
            data: {
                ...(record.editId ? { edit_id: record.editId } : {}),
                ...(record.compaction ? { kind: 'compaction', compaction: record.compaction } : {}),
                ...(record.usage ? { usage: record.usage } : {}),
                ...(record.cardOrigin
                    ? { card_origin: record.cardOrigin }
                    : {}),
                ...(record.toolCards ? { tool_cards: record.toolCards } : {}),
                ...(record.toolRouting ? { tool_routing: record.toolRouting } : {}),
                ...(record.errorEnvelope ? { error_envelope: record.errorEnvelope } : {}),
                transcript_version: TRANSCRIPT_VERSION,
                transcript_kind: record.kind,
                turn_id: record.turnId,
                parent_turn_id: record.parentTurnId,
                parent_assistant_id: record.parentAssistantId,
                tool_calls: record.toolCalls.map(projectToolCall),
            },
        };
    }
    // A late result can sort after the next user turn. Emit results only
    // beside their matching calls, without reordering the stored records.
    return records.flatMap((record) => {
        if (record.kind === 'tool_result') return [];
        const message = project(record);
        if (record.kind !== 'assistant') return [message];
        const results = record.toolCalls.map((call): ChatMessage => {
            const durable = durableResultByCall.get(toolResultKey(record.threadId, record.id, call.callId));
            if (durable) return project(durable);
            // Older/background projections keep results on the assistant. A
            // branch anchored at this reply also leaves its later result rows behind.
            const savedResult = call.result ?? (call.status === 'error' && call.error
                ? `Error executing tool "${call.name}": ${call.error}` : undefined);
            return { id: `${record.id}:tool-result:${call.callId}`, role: 'tool', thread_id: record.threadId,
                // This is provider context only, never a successful save or
                // permission to replay an operation with an unknown outcome.
                content: call.outcome !== 'unresolved' && call.executionReceipt?.state !== 'running'
                    && call.executionReceipt?.state !== 'unresolved' && typeof savedResult === 'string'
                    && (call.status === 'complete' || call.status === 'error') ? savedResult
                    : JSON.stringify({ error: { code: 'TOOL_OUTCOME_UNRESOLVED',
                        message: 'No durable tool result is available. The operation outcome is uncertain. Do not repeat it automatically.' } }),
                name: call.name, tool_call_id: call.callId,
                data: { parent_assistant_id: record.id, tool_call_id: call.callId, tool_name: call.name } };
        });
        return [message, ...results];
    });
}

/**
 * A new send must not turn an unanswered instruction into part of the next
 * user message. Only filter saved history, before adding the current draft
 * or Retry prompt. Keep the original rows for display and recovery.
 */
export function requestHistoryRows<T extends StoredTranscriptMessage>(rows: T[]): T[] {
    const emptyReplies = new Set<T>();
    for (const row of rows) {
        if (row.role !== 'assistant') continue;
        const data = asObject(row.data);
        const failed = !!row.error || (typeof data.error === 'string' && !!data.error) || data.generation_state === 'interrupted'
            || data.generation_state === 'aborted' || data.generation_state === 'failed' || data.generation_state === 'error';
        if (!failed || (Array.isArray(data.tool_calls) && data.tool_calls.length)) continue;
        const reply = messageToCanonicalTranscript(row);
        if (typeof reply.content === 'string' && !reply.content.trim() && !reply.hasMedia && !reply.fileHashes.length)
            emptyReplies.add(row);
    }
    if (!emptyReplies.size) return rows;

    // Preserve a question if another reply in its turn has output. A branch
    // can include more than one thread, and legacy replies may lack links.
    const turnKey = (row: T, id: string) => JSON.stringify([row.thread_id, id]);
    const userTurn = (row: T) => {
        const id = asObject(row.data).turn_id;
        return turnKey(row, typeof id === 'string' && id ? id : row.id);
    };
    const answered = new Map<string, boolean>();
    let user: T | undefined;
    for (const row of rows) {
        if (row.role === 'user') user = row;
        if (row.role !== 'assistant') continue;
        const parent = asObject(row.data).parent_turn_id;
        const key = typeof parent === 'string' && parent ? turnKey(row, parent)
            : user?.thread_id === row.thread_id ? userTurn(user) : undefined;
        if (key) answered.set(key, answered.get(key) || !emptyReplies.has(row));
    }
    return rows.filter(row => row.role === 'user' ? answered.get(userTurn(row)) !== false : !emptyReplies.has(row));
}

/** Projects saved rows for a model request, with each tool call closed by its result. */
export function projectProviderHistory(rows: StoredTranscriptMessage[]): ChatMessage[] {
    return projectTranscriptForOpenRouter(storedMessagesToCanonicalTranscript(rows));
}

/**
 * Projects saved rows for a chat view. Provider history omits presentation
 * metadata, so keep the saved fields, as a pane's own rows do. Reloading a
 * message must not drop its workflow, delegation, files or project receipt.
 */
export function projectStoredHistory(rows: StoredTranscriptMessage[]): ChatMessage[] {
    const stored = new Map(rows.map((row) => [row.id, asObject(row.data)]));
    return projectProviderHistory(rows).map((message) => {
        const data = message.id ? stored.get(message.id) : undefined;
        if (!data) return message;
        const saved = new Map((Array.isArray(data.tool_calls) ? data.tool_calls : [])
            .map((call: unknown) => [asObject(call).id, asObject(call)]));
        const calls = (message.data?.tool_calls ?? []) as Record<string, unknown>[];
        return { ...message, data: { ...data, ...message.data,
            tool_calls: calls.map((call) => ({ ...saved.get(call.id), ...call })) } };
    });
}

export function projectTranscriptForUi(
    input: CanonicalTranscriptRecord[]
): UiChatMessage[] {
    return associateUiToolResultMessages(projectTranscriptForOpenRouter(input)
        .filter((message) => message.role !== 'tool').map(ensureUiMessage), input);
}

/** UI-only navigation hints; callers retain their established presentation projection. */
export function associateUiToolResultMessages(messages: UiChatMessage[], input: readonly (CanonicalTranscriptRecord | ChatMessage)[]): UiChatMessage[] {
    // Plain chat rows have neither canonical source IDs nor separate tool
    // results to attach. Avoid normalizing and cloning every message again.
    if (!input.some(row => 'kind' in row || row.role === 'tool')) return messages;
    // Durable navigation identities only: never fabricate storage records for
    // a provider projection or normalize its historical text a second time.
    const identities = input.flatMap<{
        id: string; role: ChatMessage['role']; threadId?: string;
        parentAssistantId?: string; callId?: string; toolCalls: readonly { callId: string }[];
    }>(row => {
        if ('kind' in row) return [row];
        if (!row.id) return [];
        const data = asObject(row.data);
        return [{ id: row.id, role: row.role, threadId: row.thread_id,
            parentAssistantId: readParentAssistantId(data, row.role === 'tool'),
            callId: row.tool_call_id ?? (typeof data.tool_call_id === 'string' ? data.tool_call_id : undefined),
            toolCalls: normalizeStreamingMessage({ data: { tool_calls: data.tool_calls } }).toolCalls.map(call => ({ callId: call.id })) }];
    });
    const owners = new Map(identities.filter(row => row.role === 'assistant').map(row => [row.id, row]));
    const resultIds = new Map<string, string[]>();
    for (const row of identities) {
        const parent = row.parentAssistantId && owners.get(row.parentAssistantId);
        if (row.role !== 'tool' || !parent || row.threadId !== parent.threadId || !row.callId
            || !parent.toolCalls.some(call => call.callId === row.callId)) continue;
        const ids = resultIds.get(parent.id) ?? []; ids.push(row.id); resultIds.set(parent.id, ids);
    }
    return messages.map(ui => {
        const ids = resultIds.get(ui.id);
        const sourceThreadId = owners.get(ui.id)?.threadId ?? ui.sourceThreadId;
        return { ...ui, ...(sourceThreadId ? { sourceThreadId } : {}),
            ...(ids?.length ? { toolResultMessageIds: [...new Set(ids)] } : {}) };
    });
}

/** Older adjacent results can point to the turn or have no parent at all.
 * Match raw call IDs because the result itself may supply a missing tool name. */
export function matchesAdjacentLegacyResult(assistant: StoredTranscriptMessage, result: StoredTranscriptMessage): boolean {
    if (result.thread_id !== assistant.thread_id) return false;
    const { parent_assistant_id, parent_turn_id, tool_call_id } = asObject(result.data);
    if (parent_assistant_id || typeof tool_call_id !== 'string' || !tool_call_id) return false;
    const data = asObject(assistant.data);
    if (parent_turn_id && parent_turn_id !== data.parent_turn_id && parent_turn_id !== data.turn_id) return false;
    return Array.isArray(data.tool_calls) && data.tool_calls.some((call: unknown) => asObject(call).id === tool_call_id);
}

export function storedMessagesToCanonicalTranscript(
    messages: StoredTranscriptMessage[]
): CanonicalTranscriptRecord[] {
    const records = messages.map(messageToCanonicalTranscript);
    // Older assistants can store just a call ID, with its name on the
    // adjacent result. Recover only calls actually listed on that assistant.
    for (const [index, assistant] of records.entries()) {
        if (assistant.kind !== 'assistant' || records[index + 1]?.kind !== 'tool_result') continue;
        const data = asObject(messages[index]!.data);
        const calls = data.tool_calls;
        if (!Array.isArray(calls)) continue;
        const names = new Map<string, string>();
        for (let i = index + 1; records[i]?.kind === 'tool_result'; i++) {
            const result = records[i]!;
            if (result.threadId !== assistant.threadId || !result.callId) continue;
            // Some legacy results link to the user turn, rather than the reply.
            if (result.parentTurnId && matchesAdjacentLegacyResult(messages[index]!, messages[i]!)) {
                result.parentAssistantId = assistant.id;
            }
            if (result.toolName && (!result.parentAssistantId || result.parentAssistantId === assistant.id))
                names.set(result.callId, result.toolName);
        }
        if (!names.size || calls.length === assistant.toolCalls.length) continue;
        const repaired = calls.map((value: unknown) => {
            const call = asObject(value);
            const name = typeof call.id === 'string' && names.get(call.id);
            return name && !call.name && !asObject(call.function).name ? { ...call, name } : value;
        });
        records[index] = messageToCanonicalTranscript({ ...messages[index]!, data: { ...data, tool_calls: repaired } });
    }
    return reconcileTranscriptToolState(records);
}
