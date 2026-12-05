import type { ToolCallInfo, UiChatMessagePart } from './uiMessages';

/** Project the same recorded round boundaries for live and restored replies. */
export function assistantMessageParts(
    text: string,
    calls: readonly ToolCallInfo[],
    pending = false,
): UiChatMessagePart[] {
    const placed: { call: ToolCallInfo; offset: number; index: number }[] = [];
    const legacy: UiChatMessagePart[] = [];
    for (const [index, call] of calls.entries()) {
        const offset = call.text_offset;
        if (typeof offset === 'number' && Number.isSafeInteger(offset) &&
            offset >= 0 && (offset <= text.length || pending)) {
            // A tool update can arrive ahead of the throttled text frame.
            placed.push({ call, offset: Math.min(offset, text.length), index });
        } else {
            legacy.push({ type: 'tool', id: `tool:${call.id ?? index}`, toolCall: call });
        }
    }
    // No trustworthy positions: leave the legacy markup and Markdown intact.
    if (!placed.length) return [];
    const last = Number.MAX_SAFE_INTEGER;
    placed.sort((a, b) => a.offset - b.offset ||
        (a.call.tool_round ?? last) - (b.call.tool_round ?? last) ||
        (a.call.tool_round_position ?? last) - (b.call.tool_round_position ?? last) ||
        a.index - b.index);
    const parts: UiChatMessagePart[] = [...legacy];
    let start = 0;
    const appendText = (end: number) => {
        const segment = text.slice(start, end);
        if (segment.trim()) parts.push({ type: 'text', id: `text:${start}`, text: segment });
        start = end;
    };
    for (const { call, offset, index } of placed) {
        appendText(offset);
        parts.push({ type: 'tool', id: `tool:${call.id ?? index}`, toolCall: call });
    }
    appendText(text.length);
    return parts;
}
