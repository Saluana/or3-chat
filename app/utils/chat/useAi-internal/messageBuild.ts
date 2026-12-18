import { maxChatModelImages } from '~~/shared/chat/attachment-limits';
/**
 * @module app/utils/chat/useAi-internal/messageBuild.ts
 *
 * Purpose:
 * System prompt resolution and OpenRouter message build glue for useAi.
 *
 * Responsibilities:
 * - Resolve the thread's saved prompt selection into a final system prompt
 * - Prepend system message to raw message history when applicable
 * - Build OpenRouter-compatible messages from model input
 * - Inject context hashes into the most recent user message
 * - Trim image payloads to safety limits
 *
 * Constraints:
 * - Must remain client safe and avoid server-only imports
 * - Image trimming and max limits must match existing behavior
 *
 * Non-Goals:
 * - Hook orchestration and filter timing
 * - Streaming and tool loop execution
 */

import { newId } from '~/db/util';
import { getThreadSystemPrompt } from '~/db/threads';
import { getPrompt } from '~/db/prompts';
import { getMaxMessageFileHashes } from '~/db/files-util';
import {
    promptJsonToString,
    composeSystemPrompt,
    DEFAULT_PROMPT_SELECTION,
    DISABLED_PROMPT_SELECTION,
} from '~/utils/chat/prompt-utils';
import { getDefaultPromptId } from '~/composables/chat/useDefaultPrompt';
import type { ChatMessage, ContentPart, ToolCall } from '~/utils/chat/types';
import type { ModelInputMessage } from '../../../../types/chat-internal';
import type { OpenRouterMessage } from './types';
import { hashToContentPart } from './files';
import { parseHashes } from '~/utils/files/attachments';
import { readToolRouting } from '~~/shared/chat/tool-routing';
type OpenRouterBuildModule = typeof import('~/core/auth/openrouter-build');

let openRouterBuildModulePromise: Promise<OpenRouterBuildModule> | null = null;

async function getOpenRouterBuildModule(): Promise<OpenRouterBuildModule> {
    if (!openRouterBuildModulePromise) {
        openRouterBuildModulePromise = import('~/core/auth/openrouter-build');
    }
    return openRouterBuildModulePromise;
}

/**
 * `ResolveSystemPromptParams`
 *
 * Purpose:
 * Parameters for resolving the effective system prompt text.
 */
export type ResolveSystemPromptParams = {
    threadId: string | null | undefined;
    activePromptContent: unknown | null | undefined;
    /** Saved selection for a new conversation, before a thread row exists. */
    promptSelection?: string | null;
};

/**
 * `resolveSystemPromptText`
 *
 * Purpose:
 * Resolves the thread's selected or default system prompt text.
 */
export async function resolveSystemPromptText(
    params: ResolveSystemPromptParams
): Promise<string | null> {
    return (await resolveThreadPrompt(params.threadId, params.promptSelection)).text;
}

async function resolveThreadPrompt(threadId: string | null | undefined, promptSelection?: string | null): Promise<{
    disabled: boolean;
    text: string | null;
}> {
    if (!threadId && promptSelection === undefined) return { disabled: false, text: null };
    try {
        const selection = threadId ? await getThreadSystemPrompt(threadId) : promptSelection;
        if (selection === DISABLED_PROMPT_SELECTION)
            return { disabled: true, text: null };
        const promptId =
            !selection || selection === DEFAULT_PROMPT_SELECTION
                ? await getDefaultPromptId()
                : selection;
        if (promptId) {
            const prompt = await getPrompt(promptId);
            if (prompt)
                return {
                    disabled: false,
                    text: promptJsonToString(prompt.content),
                };
        }
    } catch (e) {
        console.warn('Failed to load thread system prompt', e);
    }
    return { disabled: false, text: null };
}

/**
 * `BuildSystemPromptParams`
 *
 * Purpose:
 * Parameters for building the final system prompt message.
 */
export type BuildSystemPromptParams = ResolveSystemPromptParams & {
    masterPrompt?: string;
};

/**
 * `buildSystemPromptMessage`
 *
 * Purpose:
 * Builds a system message suitable for the chat history.
 */
export async function buildSystemPromptMessage(
    params: BuildSystemPromptParams
): Promise<ChatMessage | null> {
    const resolved = await resolveThreadPrompt(params.threadId, params.promptSelection);
    if (resolved.disabled) return null;
    const threadSystemText = resolved.text;
    let finalSystem: string | null = null;
    try {
        finalSystem = composeSystemPrompt(
            params.masterPrompt ?? '',
            threadSystemText || null
        );
    } catch {
        finalSystem = (threadSystemText || '').trim() || null;
    }
    if (!finalSystem || !finalSystem.trim()) return null;
    return {
        role: 'system',
        content: finalSystem,
        id: `system-${newId()}`,
    };
}

/**
 * `BuildOpenRouterMessagesParams`
 *
 * Purpose:
 * Parameters for building OpenRouter-compatible messages for send.
 */
export type BuildOpenRouterMessagesParams = {
    uploadHint?: (message: ChatMessage) => string | undefined;
    cloudStorage?: import('../attachment-identity').AttachmentStorage;
    deferOriginals?: boolean;
    signal?: AbortSignal;
    effectiveMessages: ChatMessage[];
    assistantHashes: string[];
    prevAssistantId?: string | null;
    contextHashes?: string[] | null;
    fileHashes?: string[] | null;
    maxImageInputs?: number;
    imageInclusionPolicy?:
        | 'all'
        | 'recent'
        | 'recent-user'
        | 'recent-assistant';
    /**
     * False when the selected model's catalog entry lacks image input. Unknown
     * metadata keeps images (the provider decides).
     */
    acceptsImageInput?: boolean;
    acceptsAudioInput?: boolean;
    acceptsVideoInput?: boolean;
    toolRouting?: boolean;
};

type ToolReplayOrder = { offset: number; round?: number; position?: number };
type ToolReplayGroup = { offset: number; calls: ToolCall[] };

function recordedToolRounds(calls: ToolCall[], order: Map<string, ToolReplayOrder>): ToolReplayGroup[] | undefined {
    const ordered = [];
    for (const call of calls) {
        const metadata = order.get(call.id);
        if (!metadata || metadata.round === undefined || metadata.position === undefined) return undefined;
        ordered.push({ call, offset: metadata.offset, round: metadata.round, position: metadata.position });
    }
    ordered.sort((a, b) => a.round - b.round || a.position - b.position);

    const groups: ToolReplayGroup[] = [];
    for (const [index, entry] of ordered.entries()) {
        const previous = ordered[index - 1];
        if (previous && entry.round === previous.round) {
            if (entry.position === previous.position || entry.offset !== previous.offset) return undefined;
            groups[groups.length - 1]!.calls.push(entry.call);
        } else {
            if (previous && entry.offset < previous.offset) return undefined;
            groups.push({ offset: entry.offset, calls: [entry.call] });
        }
    }
    return groups;
}

// Replay the provider's assistant/tool rounds from the single stored assistant
// row. Older rows can still place tools by text offset alone.
function splitReplayedToolTurns(source: readonly ChatMessage[], messages: ModelInputMessage[]): ModelInputMessage[] {
    const out: ModelInputMessage[] = [];
    for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i]!;
        const text = message.content;
        const calls = message.tool_calls ?? [];
        if (message.role !== 'assistant' || typeof text !== 'string' || !calls.length) {
            out.push(message);
            continue;
        }
        const order = new Map<string, ToolReplayOrder>();
        for (const saved of Array.isArray(source[i]?.data?.tool_calls) ? source[i]!.data!.tool_calls as unknown[] : []) {
            if (!saved || typeof saved !== 'object') continue;
            const { id, text_offset, tool_round, tool_round_position } = saved as Record<string, unknown>;
            if (typeof id === 'string' && typeof text_offset === 'number' && Number.isSafeInteger(text_offset)) {
                order.set(id, {
                    offset: text_offset,
                    round: typeof tool_round === 'number' && Number.isSafeInteger(tool_round) && tool_round >= 0 ? tool_round : undefined,
                    position: typeof tool_round_position === 'number' && Number.isSafeInteger(tool_round_position) && tool_round_position >= 0 ? tool_round_position : undefined,
                });
            }
        }
        if (!order.size || [...order.values()].some(({ offset }) => offset < 0 || offset > text.length)) {
            out.push(message);
            continue;
        }
        let end = i + 1;
        while (messages[end]?.role === 'tool') end += 1;
        const results = messages.slice(i + 1, end);
        const rounds = recordedToolRounds(calls, order);
        let groups = rounds;
        if (!groups) {
            const byOffset = new Map<number, ToolCall[]>();
            for (const call of calls) {
                const offset = order.get(call.id)?.offset ?? text.length;
                const group = byOffset.get(offset);
                if (group) group.push(call);
                else byOffset.set(offset, [call]);
            }
            groups = [...byOffset].sort(([a], [b]) => a - b).map(([offset, calls]) => ({ offset, calls }));
        }
        let start = 0;
        const sent = new Set<ModelInputMessage>();
        for (const { offset, calls: groupCalls } of groups) {
            out.push({ ...message, content: text.slice(start, offset), tool_calls: groupCalls, file_hashes: null });
            const groupResults = rounds
                ? groupCalls.flatMap((call) => results.filter((row) => row.tool_call_id === call.id))
                : results.filter((row) => groupCalls.some((call) => call.id === row.tool_call_id));
            for (const row of groupResults) {
                out.push(row);
                sent.add(row);
            }
            start = offset;
        }
        out.push(...results.filter((row) => !sent.has(row)));
        const later = text.slice(start);
        if (later.trim()) out.push({ ...message, content: later, tool_calls: undefined });
        else {
            // The current assistant precedes its results. Never copy and
            // reverse the entire conversation for each replayed tool turn.
            const last = out.findLast((row) => row.role === 'assistant' && row.id === message.id);
            if (last) last.file_hashes = message.file_hashes;
        }
        i = end - 1;
    }
    return out;
}

/**
 * `buildOpenRouterMessagesForSend`
 *
 * Purpose:
 * Builds OpenRouter-compatible messages, injecting context hashes when needed.
 */
export async function buildOpenRouterMessagesForSend(
    params: BuildOpenRouterMessagesParams
): Promise<OpenRouterMessage[]> {
    // Capture caller-owned content and policy before context/file resolution
    // awaits. A reactive message array is not a request snapshot by itself.
    const maxImageInputs = params.maxImageInputs ?? maxChatModelImages;
    const imageInclusionPolicy = params.imageInclusionPolicy ?? 'all';
    const acceptsImageInput = params.acceptsImageInput !== false;
    // User rows already send their own images; a carried copy would send the
    // same image twice per turn. Assistant-row images still need carrying.
    const historyHashes = new Set(params.effectiveMessages.flatMap((m) => m.role === 'user' ? parseHashes(m.file_hashes) : []));
    const captured: (ModelInputMessage & { toolRoutingHint?: string; uploadHint?: string })[] = params.effectiveMessages.map(
        (m) => {
            const calls = m.tool_calls ??
                (Array.isArray(m.data?.tool_calls)
                    ? (m.data.tool_calls as ModelInputMessage['tool_calls'])
                    : undefined);
            return {
                role: m.role,
                content: Array.isArray(m.content)
                    ? m.content.map((part): ContentPart => {
                        if (part.type === 'text') return { ...part };
                        if (part.type === 'image') return {
                            ...part,
                            image: typeof part.image === 'string'
                                ? part.image : new Uint8Array(part.image),
                        };
                        return {
                            ...part,
                            data: typeof part.data === 'string'
                                ? part.data : new Uint8Array(part.data),
                        };
                    })
                    : m.content,
                id: m.id,
                uploadHint: m.role === 'user' && m.file_hashes ? params.uploadHint?.(m) : undefined,
                toolRoutingHint: params.toolRouting && m.role === 'user' ? readToolRouting(m.data)?.hint : undefined,
                file_hashes: m.file_hashes,
                name:
                    m.name ??
                    (typeof m.data?.tool_name === 'string'
                        ? m.data.tool_name
                        : undefined),
                tool_call_id:
                    m.tool_call_id ??
                    (typeof m.data?.tool_call_id === 'string'
                        ? m.data.tool_call_id
                        : undefined),
                // Canonical calls are JSON wire records. JSON serialization
                // also detaches Vue proxies without changing their wire shape.
                tool_calls: calls === undefined ? undefined
                    : JSON.parse(JSON.stringify(calls)) as ModelInputMessage['tool_calls'],
            };
        }
    );

    const modelInputMessages = splitReplayedToolTurns(params.effectiveMessages, captured);

    let lastUserIdx = -1;
    for (let i = modelInputMessages.length - 1; i >= 0; i -= 1) {
        if (modelInputMessages[i]?.role === 'user') {
            lastUserIdx = i;
            break;
        }
    }

    if (params.assistantHashes.length && params.prevAssistantId) {
        // A replayed tool turn can span several messages with this id.
        for (const target of modelInputMessages) {
            if (target.id === params.prevAssistantId) target.file_hashes = null;
        }
    }

    const maxMessageFileHashes = getMaxMessageFileHashes();
    const contextHashesList = Array.isArray(params.contextHashes)
        ? params.contextHashes.slice(0, maxMessageFileHashes)
        : [];
    if (contextHashesList.length && lastUserIdx >= 0) {
        const seenContext = new Set<string>([
            ...(Array.isArray(params.fileHashes) ? params.fileHashes : []),
        ]);
        const uniqueContextHashes: string[] = [];
        for (const hash of contextHashesList) {
            if (!hash || seenContext.has(hash)) continue;
            seenContext.add(hash);
            uniqueContextHashes.push(hash);
            if (uniqueContextHashes.length >= maxMessageFileHashes) break;
        }

        const resolvedContextParts = await Promise.all(
            uniqueContextHashes.map((hash) => hashToContentPart(hash))
        );
        const contextParts: ContentPart[] = resolvedContextParts.filter(
            (part, index): part is ContentPart => part !== null && (part.type !== 'image'
                || acceptsImageInput && !historyHashes.has(uniqueContextHashes[index]!))
        );

        if (contextParts.length) {
            const target = modelInputMessages[lastUserIdx];
            if (target) {
                if (!Array.isArray(target.content)) {
                    if (typeof target.content === 'string') {
                        target.content = [
                            { type: 'text', text: target.content },
                        ];
                    } else {
                        target.content = [];
                    }
                }
                target.content.push(...contextParts);
            }
        }
    }

    const { buildOpenRouterMessages } = await getOpenRouterBuildModule();
    const orMessages: OpenRouterMessage[] = await buildOpenRouterMessages(
        modelInputMessages,
        {
            maxImageInputs,
            imageInclusionPolicy,
            acceptsImageInput,
            acceptsAudioInput: params.acceptsAudioInput,
            acceptsVideoInput: params.acceptsVideoInput,
            signal: params.signal,
            cloudStorage: params.cloudStorage,
            deferOriginals: params.deferOriginals,
            debug: false,
        }
    );

    return orMessages;
}
