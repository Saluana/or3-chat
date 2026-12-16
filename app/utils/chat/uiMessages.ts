import {
    readToolCardStates,
    readCardOrigin,
    type ToolCardStateMap,
    type CardOrigin,
} from '~~/shared/chat/tool-card-data';
/**
 * @module app/utils/chat/uiMessages
 *
 * Purpose:
 * Transforms raw message records into UI-ready chat message objects.
 */

// Canonical UI message utilities (content part type no longer needed directly)
import { parseHashes, readAttachmentSelections, type AttachmentSelection } from '~/utils/files/attachments';
import { readCompactionData, readRequestUsage, type CompactionData, type RequestUsage } from '~~/shared/chat/compaction';
import {
    isWorkflowMessageData,
    type UiWorkflowState,
} from '~/utils/chat/workflow-types';
import { TRANSPARENT_PIXEL_GIF_DATA_URI } from '~/utils/chat/imagePlaceholders';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import type { DelegationDisplayActivity } from '~~/shared/chat/delegation-checkpoint';

interface ContentPartLike {
    type?: string;
    text?: string;
    image?: string | Uint8Array | Buffer;
    image_url?: { url?: string };
}

interface RawMessageLike {
    answerVersions?: import('./answer-revisions').AnswerVersionNavigation;
    id?: string;
    thread_id?: string;
    stream_id?: string;
    role?: 'user' | 'assistant' | 'system' | 'tool';
    text?: string;
    content?: string | ContentPartLike[];
    file_hashes?: string[] | string | null;
    reasoning_text?: string | null;
    error?: string | null;
    pending?: boolean;
    data?: {
        reasoning_text?: string | null;
        tool_calls?: ToolCallInfo[];
        [key: string]: unknown;
    } | null;
    index?: number | string | null;
    created_at?: number | null;
}

/**
 * `ToolCallInfo`
 *
 * Purpose:
 * UI representation of a tool call state.
 */
export interface ToolCallInfo {
    id?: string;
    name: string;
    label?: string;
    status: 'loading' | 'complete' | 'error' | 'pending';
    waitingOtherDevice?: boolean;
    /** Start of a durable background tool, in Unix milliseconds. */
    startedAt?: number;
    /** Terminal execution outcome, independent of legacy renderer status. */
    outcome?: 'completed' | 'failed' | 'timed_out' | 'canceled' | 'unresolved';
    /** Saved before invocation; no arguments or result payloads are stored here. */
    executionReceipt?: {
        state: 'running' | 'settled' | 'unresolved';
        argumentFingerprint: string;
        startedAt: number;
        readOnly?: boolean;
    };
    args?: string;
    result?: string;
    error?: string;
    runtime?: 'client' | 'server' | 'hybrid';
    fingerprint?: string;
    completedAt?: number;
    /** Saved child links and outcomes for a durable delegation. */
    delegation?: DelegationDisplayActivity;
    /** Length of the row's text when this call's results arrived (stored as is). */
    text_offset?: number;
    tool_round?: number;
    tool_round_position?: number;
}

export type UiChatMessagePart =
    | {
          id: string;
          type: 'text';
          text: string;
      }
    | {
          id: string;
          type: 'tool';
          toolCall: ToolCallInfo;
      };

/**
 * `UiChatMessage`
 *
 * Purpose:
 * UI-friendly message shape with flattened text and optional workflow data.
 */
export interface UiChatMessage {
    answerVersions?: import('./answer-revisions').AnswerVersionNavigation;
    data?: Record<string, unknown>;
    id: string;
    /** Stored owner of an inherited message; chat actions still use the pane. */
    sourceThreadId?: string;
    role: 'user' | 'assistant' | 'system' | 'tool';
    turnId?: string;
    parentTurnId?: string;
    edited?: boolean;
    text: string; // flattened text + markdown image placeholders
    file_hashes?: string[];
    attachmentSelections?: AttachmentSelection[];
    reasoning_text?: string | null;
    stream_id?: string;
    pending?: boolean;
    /** Local viewer transport state; never persisted as a generation outcome. */
    reconnecting?: boolean;
    toolCalls?: ToolCallInfo[];
    toolCards?: ToolCardStateMap;
    cardOrigin?: CardOrigin;
    /** Canonically associated stored tool-result IDs, for reverse navigation only. */
    toolResultMessageIds?: string[];
    /**
     * Ordered assistant content. When present, text and tool calls are rendered
     * in the same sequence in which the provider emitted them.
     */
    parts?: UiChatMessagePart[];
    error?: string | null;
    /** Serialized public error envelope of a failed turn (`data.error_envelope`); `error` stays the sentinel. */
    errorEnvelope?: string | null;
    /** Validated host summary boundary, preserved through canonical reload. */
    compaction?: CompactionData;
    /** Measured provider usage of an assistant reply (`data.usage`), when valid. */
    usage?: RequestUsage;

    // Workflow-specific fields (optional - no breaking changes)
    /** True if this message represents a workflow execution */
    isWorkflow?: boolean;
    /** Workflow execution state for UI rendering */
    workflowState?: UiWorkflowState;
}

/**
 * `partsToText`
 *
 * Purpose:
 * Flattens content parts into a displayable text string.
 */
export function partsToText(
    parts: string | ContentPartLike[] | null | undefined,
    role?: string
): string {
    if (!parts) return '';
    if (typeof parts === 'string') return parts;
    if (!Array.isArray(parts)) return '';
    let out = '';
    for (const p of parts) {
        if (typeof p === 'object') {
            if (p.type === 'text' && typeof p.text === 'string') out += p.text;
            else if (p.type === 'image') {
                // Skip embedding images for user messages (they're shown via attachments gallery)
                // Only convert assistant-generated images to markdown
                if (role === 'assistant') {
                    const src = p.image || p.image_url?.url;
                    if (typeof src === 'string') {
                        out +=
                            (out ? '\n\n' : '') + `![generated image](${src})`;
                    }
                }
            }
        }
    }
    return out;
}

/**
 * `ensureUiMessage`
 *
 * Purpose:
 * Converts a raw message record into a UI-ready message object.
 */
export function ensureUiMessage(raw: RawMessageLike): UiChatMessage {
    const id = raw.id || raw.stream_id || createRuntimeUuid();
    const role = raw.role || 'user';
    let file_hashes: string[] | undefined;
    if (Array.isArray(raw.file_hashes)) file_hashes = raw.file_hashes.slice();
    else if (typeof raw.file_hashes === 'string') {
        try {
            file_hashes = parseHashes(raw.file_hashes);
        } catch {
            // ignore
        }
    }
    // Extract reasoning_text from data field (if present) or top level
    const reasoning_text =
        raw.data && typeof raw.data.reasoning_text === 'string'
            ? raw.data.reasoning_text
            : typeof raw.reasoning_text === 'string'
            ? raw.reasoning_text
            : null;

    // Extract tool calls from data field
    let toolCalls: ToolCallInfo[] | undefined;
    if (raw.data && Array.isArray(raw.data.tool_calls)) {
        toolCalls = raw.data.tool_calls;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Handle workflow messages (check discriminator in data field)
    // ─────────────────────────────────────────────────────────────────────
    let isWorkflow = false;
    let workflowState: UiChatMessage['workflowState'] = undefined;

    if (isWorkflowMessageData(raw.data)) {
        isWorkflow = true;
        workflowState = {
            workflowId: raw.data.workflowId,
            workflowName: raw.data.workflowName,
            prompt: raw.data.prompt,
            attachments: raw.data.attachments,
            imageCaption: raw.data.imageCaption,
            executionState: raw.data.executionState,
            nodeStates: raw.data.nodeStates,
            executionOrder: raw.data.executionOrder,
            nodeOrder: raw.data.nodeOrder,
            currentNodeId: raw.data.currentNodeId,
            branches: raw.data.branches,
            hitlRequests: raw.data.hitlRequests,
            finalOutput: raw.data.finalOutput,
            failedNodeId:
                raw.data.failedNodeId ?? raw.data.resumeState?.startNodeId,
            nodeOutputs: raw.data.nodeOutputs,
            sessionMessages: raw.data.sessionMessages,
            resumeState: raw.data.resumeState,
            version: raw.data.version ?? 0,
        };
    }

    let text: string;
    // For workflow messages, use finalOutput as the primary text
    if (isWorkflow && isWorkflowMessageData(raw.data)) {
        text = raw.data.finalOutput || '';
    } else if (typeof raw.text === 'string' && !Array.isArray(raw.text)) {
        text = raw.text;
    } else if (typeof raw.content === 'string') {
        text = raw.content;
    } else {
        text = partsToText(raw.content, role);
    }
    // Inject markdown placeholders for assistant file_hashes with de-duplication logic.
    // Goal: avoid showing the same logical image twice when the model already emitted
    // a markdown image (e.g. data: URL) for a hash we also have stored.
    if (role === 'assistant' && file_hashes && file_hashes.length) {
        const IMG_RE = /!\[[^\]]*]\(([^)]+)\)/g; // basic markdown image matcher
        const existingImages = [...text.matchAll(IMG_RE)];
        const existingCount = existingImages.length;
        if (existingCount < file_hashes.length) {
            // Determine how many placeholders we still need to represent each hash once.
            const needed = file_hashes.length - existingCount;
            // Candidate hashes: those not already present via a file-hash placeholder.
            const candidate = file_hashes.filter(
                (h) => h && !text.includes(`file-hash:${h}`)
            );
            // Only take up to the number we still need to avoid duplication.
            const missing = candidate.slice(0, needed);
            if (missing.length) {
                // Use transparent placeholder image with hash in alt to avoid browser errors
                const placeholders = missing.map(
                    (h) =>
                        `![file-hash:${h}](${TRANSPARENT_PIXEL_GIF_DATA_URI})`
                );
                text += (text ? '\n\n' : '') + placeholders.join('\n\n');
                if (import.meta.dev) {
                    console.debug(
                        '[uiMessages.ensureUiMessage] appended placeholders',
                        {
                            id,
                            added: missing.length,
                            totalHashes: file_hashes.length,
                            existingCount,
                        }
                    );
                }
            } else if (import.meta.dev) {
                console.debug(
                    '[uiMessages.ensureUiMessage] no additional placeholders needed',
                    { id, totalHashes: file_hashes.length, existingCount }
                );
            }
        } else if (import.meta.dev) {
            console.debug(
                '[uiMessages.ensureUiMessage] existing images >= hashes; skipping placeholder injection',
                { id, totalHashes: file_hashes.length, existingCount }
            );
        }
    }
    const pending = workflowState
        ? workflowState.executionState === 'running'
        : Boolean(raw.pending);

    const errorValue = raw.error ??
        (raw.data && typeof raw.data === 'object'
            ? (raw.data as { error?: string | null }).error ?? null
            : null);

    const attachmentSelections = role === 'user'
        ? readAttachmentSelections(file_hashes, raw.data?.attachments)
        : undefined;
    return {
        id,
        ...(raw.answerVersions ? { answerVersions: raw.answerVersions } : {}),
        ...(raw.thread_id ? { sourceThreadId: raw.thread_id } : {}),
        ...(typeof raw.data?.turn_id === 'string' ? { turnId: raw.data.turn_id } : {}),
        ...(typeof raw.data?.parent_turn_id === 'string' ? { parentTurnId: raw.data.parent_turn_id } : {}),
        ...(typeof raw.data?.edit_id === 'string' ? { edited: true } : {}),
        role,
        text,
        file_hashes,
        ...(attachmentSelections ? { attachmentSelections } : {}),
        reasoning_text,
        stream_id: raw.stream_id,
        pending,
        toolCalls,
        toolCards: readToolCardStates(raw.data?.tool_cards),
        cardOrigin: readCardOrigin(raw.data?.card_origin),
        error: errorValue,
        errorEnvelope:
            typeof raw.data?.error_envelope === 'string'
                ? raw.data.error_envelope
                : null,
        isWorkflow,
        workflowState,
        ...(raw.data?.project_context ? { data: { project_context: raw.data.project_context, project_context_iterations: raw.data.project_context_iterations } } : {}),
        ...(role === 'system' && raw.data?.kind === 'compaction'
            ? { compaction: readCompactionData(raw.data.compaction) } : {}),
        ...(role === 'assistant' && raw.data?.usage ? { usage: readRequestUsage(raw.data.usage) } : {}),
    };
}
