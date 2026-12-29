/**
 * Isomorphic OpenRouter SSE parser shared by foreground and background paths.
 * Framing follows the EventSource processing model; payload interpretation is
 * intentionally OpenRouter/OpenAI-specific.
 */
import {
    MAX_SSE_EVENT_BYTES,
    MAX_TOOL_ARGUMENT_BYTES,
    utf8Bytes,
} from '../chat/tool-limits';
import {
    OpenRouterProtocolError,
    OpenRouterProviderError,
    OpenRouterStreamError,
} from './errors';

import { normalizeProviderRequestUsage, type AiCompletionNotice, type AiEvent } from '../ai/events';
export { normalizeProviderRequestUsage } from '../ai/events';
export type { ProviderRequestUsage } from '../ai/events';
export type ORStreamEvent = AiEvent;

/**
 * Standard OpenAI-compatible providers send deltas. A small number of adapters
 * send the whole field on every update; they must opt into cumulative snapshots
 * explicitly so repeated standard deltas are never mistaken for replays.
 */
export type StreamedFieldMode = 'delta' | 'cumulative-snapshot';

export interface ParseOpenRouterSSEOptions {
    onToolArgumentProgress?: () => void;
    streamedFieldMode?: StreamedFieldMode;
}

interface ImageUrlObject { url?: string }
interface ContentPart {
    type?: string;
    text?: string;
    url?: string;
    image_url?: string | ImageUrlObject;
    media?: { url?: string };
    inline_data?: { url?: string };
}
interface ImagePart { url?: string; image_url?: ImageUrlObject }
interface ToolCallDelta {
    index?: number;
    id?: string | null;
    function?: { name?: string; arguments?: string };
}
interface ReasoningDetail { type?: string; text?: string; summary?: string }
interface Delta {
    refusal?: string;
    reasoning?: string;
    reasoning_details?: ReasoningDetail[];
    content?: string | ContentPart[];
    text?: string;
    tool_calls?: ToolCallDelta[];
    images?: ImagePart[];
}
interface Message { images?: ImagePart[]; content?: string | ContentPart[]; refusal?: string }
interface ProviderErrorEnvelope {
    message?: string;
    code?: string | number;
    status?: number;
    metadata?: { raw?: string };
}
interface Choice {
    delta?: Delta;
    message?: Message;
    finish_reason?: string | null;
    error?: ProviderErrorEnvelope | string;
}
interface ParsedChunk {
    id?: unknown;
    model?: unknown;
    usage?: unknown;
    choices?: Choice[];
    error?: ProviderErrorEnvelope | string;
}
interface AccumulatedToolCall {
    choiceIndex: number;
    id: string | undefined;
    type: 'function';
    function: { name: string; arguments: string };
    yielded: boolean;
    argumentsExceeded: boolean;
    argumentBytes: number;
    endsWithHighSurrogate: boolean;
}

const ERROR_FINISH_REASONS = new Set([
    'error',
    'failed',
    'cancelled',
]);

function mergeStreamedField(
    previous: string,
    next: string,
    mode: StreamedFieldMode
): string {
    if (!next) return previous;
    return mode === 'cumulative-snapshot' ? next : previous + next;
}

function providerErrorMessage(error: ProviderErrorEnvelope | string): string {
    if (typeof error === 'string') return error || 'Provider stream failed';
    return error.message || error.metadata?.raw || 'Provider stream failed';
}

function throwProviderError(
    error: ProviderErrorEnvelope | string,
    finishReason?: string
): never {
    const envelope = typeof error === 'string' ? undefined : error;
    throw new OpenRouterProviderError(providerErrorMessage(error), {
        status: envelope?.status,
        providerCode: envelope?.code,
        finishReason,
        retryable:
            envelope?.status === 429 ||
            (typeof envelope?.status === 'number' && envelope.status >= 500),
    });
}

/** Parse an upstream OpenRouter SSE byte stream into normalized events. */
export async function* parseOpenRouterSSE(
    stream: ReadableStream<Uint8Array>,
    options: ParseOpenRouterSSEOptions = {}
): AsyncGenerator<ORStreamEvent, void, unknown> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const streamedFieldMode = options.streamedFieldMode ?? 'delta';
    const emittedImages = new Set<string>();
    const textStreamedByChoice = new Map<number, boolean>();
    const toolCallMap = new Map<string, AccumulatedToolCall>();
    const callKeysById = new Map<string, string>();
    const nextImplicitIndex = new Map<number, number>();
    const latestCallKey = new Map<number, string>();
    let buffer = '';
    let bufferBytes = 0;
    let trailingCR = false;
    let dataLines: string[] = [];
    let dataBytes = 0;
    let sourceDone = false;
    /**
     * Verified termination: `[DONE]` or a recognized finish reason. EOF
     * without one means the transport ended early and the output is partial.
     * Held in an object so closure mutation survives TypeScript narrowing.
     */
    const termination: { verified: boolean; truncated: boolean; notice?: AiCompletionNotice } = { verified: false, truncated: false };
    const doneEvent = (): AiEvent => ({
        type: 'done',
        ...(termination.notice ? { notice: termination.notice } : {}),
        ...(termination.truncated ? { truncated: true } : {}),
        ...(termination.notice === 'provider_refused' ? { refused: true } : {}),
    });
    let responseModel: string | undefined;
    let responseId: string | undefined;
    let lastUsageIdentity: string | undefined;

    const extractImageUrl = (part: ContentPart): string | null => {
        if (typeof part !== 'object') return null;
        const imageUrl = part.image_url;
        const imageUrlString =
            typeof imageUrl === 'string' ? imageUrl : imageUrl?.url;
        return (
            imageUrlString ||
            part.url ||
            (part.type === 'media' ? part.media?.url : undefined) ||
            (part.type === 'image' ? part.inline_data?.url : undefined) ||
            null
        );
    };

    const imageEvent = (
        url: string | undefined | null,
        index: number,
        final: boolean
    ): ORStreamEvent | null => {
        if (!url || emittedImages.has(url)) return null;
        emittedImages.add(url);
        return { type: 'image', url, final, index };
    };

    const parsePayload = (data: string): ORStreamEvent[] | 'done' => {
        if (data.trim() === '[DONE]') {
            if (!termination.notice && [...toolCallMap.values()].some(call => !call.yielded))
                throw new OpenRouterProtocolError('OpenRouter stream ended with an unfinished tool call');
            return 'done';
        }
        if (data.length === 0) return [];

        let decoded: unknown;
        try {
            decoded = JSON.parse(data);
        } catch {
            throw new OpenRouterProtocolError('Malformed JSON in OpenRouter SSE event');
        }

        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))
            throw new OpenRouterProtocolError('Invalid OpenRouter SSE envelope');
        const parsed = decoded as ParsedChunk;
        if (parsed.error) throwProviderError(parsed.error);

        const events: ORStreamEvent[] = [];
        if (typeof parsed.model === 'string' && parsed.model.trim()) responseModel = parsed.model;
        if (typeof parsed.id === 'string' && parsed.id.trim()) responseId = parsed.id;
        const measured = normalizeProviderRequestUsage(parsed.usage);
        if (measured) {
            const usage = { ...measured, ...(responseModel ? { model: responseModel } : {}), ...(responseId ? { response_id: responseId } : {}) };
            const identity = JSON.stringify(usage);
            if (identity !== lastUsageIdentity) { events.push({ type: 'usage', usage }); lastUsageIdentity = identity; }
        }
        const choices = parsed.choices ?? [];
        for (let choiceIndex = 0; choiceIndex < choices.length; choiceIndex += 1) {
            const choice = choices[choiceIndex];
            if (!choice) continue;
            if (choice.error) throwProviderError(choice.error);
            const finishReason = choice.finish_reason ?? undefined;
            if (finishReason && ERROR_FINISH_REASONS.has(finishReason)) {
                throwProviderError(
                    `Provider ended the stream with finish reason: ${finishReason}`,
                    finishReason
                );
            }
            if (finishReason) {
                termination.verified = true;
                if (finishReason === 'length') {
                    termination.truncated = true;
                    termination.notice ??= 'output_limit';
                }
            }

            const delta = choice.delta ?? {};
            if (finishReason === 'content_filter' || typeof delta.refusal === 'string' && delta.refusal.trim()
                || typeof choice.message?.refusal === 'string' && choice.message.refusal.trim())
                termination.notice = 'provider_refused';
            let reasoningYielded = false;
            if (Array.isArray(delta.reasoning_details)) {
                for (const detail of delta.reasoning_details) {
                    const text =
                        detail.type === 'reasoning.text'
                            ? detail.text
                            : detail.type === 'reasoning.summary'
                              ? detail.summary
                              : undefined;
                    if (text) {
                        events.push({ type: 'reasoning', text });
                        reasoningYielded = true;
                    }
                }
            }
            if (!reasoningYielded && delta.reasoning) {
                events.push({ type: 'reasoning', text: delta.reasoning });
            }

            const stageText = (text: string) => {
                textStreamedByChoice.set(choiceIndex, true);
                events.push({ type: 'text', text });
            };
            if (Array.isArray(delta.content)) {
                for (const part of delta.content) {
                    if (part.type === 'text' && part.text) stageText(part.text);
                }
            } else if (delta.text) {
                stageText(delta.text);
            } else if (typeof delta.content === 'string' && delta.content) {
                stageText(delta.content);
            }

            if (Array.isArray(delta.tool_calls)) {
                for (const toolCallDelta of delta.tool_calls) {
                    const id = toolCallDelta.id;
                    const idKey = id ? `${choiceIndex}:${id}` : undefined;
                    // Without an index, a known ID or the latest call identifies the continuation.
                    let mapKey = toolCallDelta.index != null ? undefined
                        : idKey ? callKeysById.get(idKey) : latestCallKey.get(choiceIndex);
                    if (!mapKey) {
                        let index = toolCallDelta.index ?? 0;
                        if (toolCallDelta.index == null && idKey) {
                            index = nextImplicitIndex.get(choiceIndex) ?? 0;
                            while (toolCallMap.has(`idx_${choiceIndex}_${index}`)) index++;
                            nextImplicitIndex.set(choiceIndex, index + 1);
                        }
                        mapKey = `idx_${choiceIndex}_${index}`;
                    }
                    latestCallKey.set(choiceIndex, mapKey);
                    let accumulated = toolCallMap.get(mapKey);
                    if (!accumulated) {
                        accumulated = {
                            choiceIndex,
                            id: undefined,
                            type: 'function',
                            function: { name: '', arguments: '' },
                            yielded: false,
                            argumentsExceeded: false,
                            argumentBytes: 0,
                            endsWithHighSurrogate: false,
                        };
                        toolCallMap.set(mapKey, accumulated);
                    }
                    if (id !== undefined && !(accumulated.id && (id === null || id === ''))) {
                        if (typeof id !== 'string' || !id.trim() || (accumulated.id && accumulated.id !== id))
                            throw new OpenRouterProtocolError('Invalid or conflicting streamed tool call ID');
                        accumulated.id = id;
                        if (idKey) callKeysById.set(idKey, mapKey);
                    }
                    const fn = toolCallDelta.function;
                    if (fn?.name) {
                        accumulated.function.name = mergeStreamedField(
                            accumulated.function.name,
                            fn.name,
                            streamedFieldMode
                        );
                    }
                    const args = fn?.arguments;
                    if (typeof args === 'string' && args.length && !accumulated.argumentsExceeded) {
                        const append = streamedFieldMode === 'delta';
                        // A surrogate pair split across JSON strings encodes
                        // as four UTF-8 bytes, versus two three-byte replacements.
                        const joinedPair = append && accumulated.endsWithHighSurrogate && /^[\uDC00-\uDFFF]/.test(args);
                        accumulated.argumentBytes = (append ? accumulated.argumentBytes : 0) + utf8Bytes(args) - (joinedPair ? 2 : 0);
                        accumulated.endsWithHighSurrogate = /[\uD800-\uDBFF]$/.test(args);
                        if (accumulated.argumentBytes > MAX_TOOL_ARGUMENT_BYTES) {
                            accumulated.function.arguments = JSON.stringify({
                                _or3_error: `Tool arguments exceed ${MAX_TOOL_ARGUMENT_BYTES} UTF-8 bytes`,
                            });
                            accumulated.argumentsExceeded = true;
                        } else {
                            const previous = accumulated.function.arguments;
                            accumulated.function.arguments = mergeStreamedField(previous, args, streamedFieldMode);
                            if (accumulated.function.arguments.length > previous.length) options.onToolArgumentProgress?.();
                        }
                    }
                }
            }

            if (finishReason && !termination.notice && toolCallMap.size > 0) {
                for (const toolCall of toolCallMap.values()) {
                    if (toolCall.choiceIndex !== choiceIndex || toolCall.yielded) continue;
                    if (!toolCall.id || !toolCall.function.name.trim())
                        throw new OpenRouterProtocolError('Tool call is missing its ID or function name');
                    events.push({
                        type: 'tool_call',
                        tool_call: {
                            id: toolCall.id,
                            type: 'function',
                            function: { ...toolCall.function },
                        },
                    });
                    toolCall.yielded = true;
                }
            }

            if (Array.isArray(delta.images)) {
                delta.images.forEach((img, index) => {
                    const event = imageEvent(img.image_url?.url || img.url, index, false);
                    if (event) events.push(event);
                });
            }
            if (Array.isArray(delta.content)) {
                delta.content.forEach((part, index) => {
                    const event = imageEvent(extractImageUrl(part), index, false);
                    if (event) events.push(event);
                });
            }
            if (Array.isArray(choice.message?.images)) {
                choice.message.images.forEach((img, index) => {
                    const event = imageEvent(img.image_url?.url || img.url, index, true);
                    if (event) events.push(event);
                });
            }

            const finalContent = choice.message?.content;
            if (Array.isArray(finalContent)) {
                const alreadyStreamed = textStreamedByChoice.get(choiceIndex);
                finalContent.forEach((part, index) => {
                    if (
                        part.type === 'text' &&
                        part.text &&
                        !alreadyStreamed
                    ) {
                        stageText(part.text);
                    }
                    const event = imageEvent(extractImageUrl(part), index, true);
                    if (event) events.push(event);
                });
            } else if (
                typeof finalContent === 'string' &&
                finalContent.length > 0 &&
                !textStreamedByChoice.get(choiceIndex)
            ) {
                stageText(finalContent);
            }
        }
        return events;
    };

    const acceptLine = (line: string): string | null => {
        if (line.length === 0) {
            if (dataLines.length === 0) return null;
            const data = dataLines.join('\n');
            dataLines = [];
            dataBytes = 0;
            return data;
        }
        if (line.startsWith(':')) return null;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'data') {
            dataBytes += utf8Bytes(value) + (dataLines.length ? 1 : 0);
            if (dataBytes > MAX_SSE_EVENT_BYTES) {
                throw new OpenRouterProtocolError(
                    `SSE event exceeds ${MAX_SSE_EVENT_BYTES} UTF-8 bytes`
                );
            }
            dataLines.push(value);
        }
        return null;
    };

    const checkLineBytes = (bytes: number) => {
        if (bytes > MAX_SSE_EVENT_BYTES)
            throw new OpenRouterProtocolError(`SSE line exceeds ${MAX_SSE_EVENT_BYTES} UTF-8 bytes`);
    };

    const pullLine = (atEof: boolean): string | null => {
        const index = buffer.search(/[\r\n]/);
        if (index >= 0) {
            const char = buffer[index];
            if (char === '\r' && index === buffer.length - 1 && !atEof) return null;
            const line = buffer.slice(0, index);
            const width = char === '\r' && buffer[index + 1] === '\n' ? 2 : 1;
            buffer = buffer.slice(index + width);
            return line;
        }
        if (atEof && buffer.length > 0) {
            const line = buffer;
            buffer = '';
            return line;
        }
        return null;
    };

    try {
        for (;;) {
            const { done, value } = await reader.read();
            sourceDone = done;
            const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });
            if (!done && !chunk) continue;
            buffer += chunk;
            bufferBytes += utf8Bytes(chunk);
            // A large image can span many network reads. Only inspect the
            // assembled line when a delimiter arrives or a split CRLF resolves.
            if (!done && !trailingCR && !/[\r\n]/.test(chunk)) {
                checkLineBytes(bufferBytes);
                continue;
            }

            for (;;) {
                const line = pullLine(done);
                if (line === null) break;
                // A single read can contain several individually bounded lines.
                if (bufferBytes > MAX_SSE_EVENT_BYTES) checkLineBytes(utf8Bytes(line));
                const payload = acceptLine(line);
                if (payload === null) continue;
                const result = parsePayload(payload);
                if (result === 'done') {
                    yield doneEvent();
                    return;
                }
                for (const event of result) yield event;
            }
            bufferBytes = buffer ? utf8Bytes(buffer) : 0;
            trailingCR = buffer.endsWith('\r');
            checkLineBytes(bufferBytes - (trailingCR ? 1 : 0));

            if (done) {
                if (dataLines.length > 0) {
                    const result = parsePayload(dataLines.join('\n'));
                    dataLines = [];
                    if (result === 'done') {
                        yield doneEvent();
                        return;
                    }
                    for (const event of result) yield event;
                }
                if (!termination.notice && [...toolCallMap.values()].some(call => !call.yielded))
                    throw new OpenRouterProtocolError('OpenRouter stream ended with an unfinished tool call');
                if (!termination.verified) {
                    // The transport ended without [DONE] or a recognized finish
                    // reason. Partial output must be treated as interrupted, not
                    // as a successful completion.
                    throw new OpenRouterProtocolError(
                        'OpenRouter stream ended before a terminal finish reason'
                    );
                }
                yield doneEvent();
                return;
            }
        }
    } catch (error) {
        if (
            error instanceof OpenRouterStreamError ||
            (error instanceof Error && error.name === 'AbortError')
        ) {
            throw error;
        }
        throw new OpenRouterStreamError(
            error instanceof Error ? error.message : 'OpenRouter stream transport failed',
            { status: 0, retryable: true, kind: 'transport' }
        );
    } finally {
        if (!sourceDone) {
            await reader.cancel().catch(() => undefined);
        }
        reader.releaseLock();
    }
}
