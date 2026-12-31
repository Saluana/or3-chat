import type { ToolCall } from '../ai/types';

/** Copy only the provider fields. Stream indexes and execution metadata stay local. */
export function copyToolCalls(calls: readonly ToolCall[]): ToolCall[] {
    return calls.map(call => ({
        id: call.id,
        type: 'function',
        function: { name: call.function.name, arguments: call.function.arguments },
    }));
}

/** Native chat replays just this round's preamble, including an empty text part. */
export function assistantToolMessage(text: string, calls: readonly ToolCall[], providerState: Record<string, unknown>[]) {
    return {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text }],
        ...(providerState.length ? { _openai_reasoning: providerState } : {}),
        tool_calls: copyToolCalls(calls),
    };
}

/** Callers choose the model-facing result and keep durable receipts separately. */
export function toolResultMessage(callId: string, name: string, text: string) {
    return {
        role: 'tool' as const,
        tool_call_id: callId,
        name,
        content: [{ type: 'text' as const, text }],
    };
}
