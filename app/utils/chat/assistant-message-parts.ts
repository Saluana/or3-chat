import type { ToolCallInfo, UiChatMessagePart } from './uiMessages';

/** Keep recorded tool positions beside the same words after a reply's text is edited. */
export function moveToolOffsets(calls: readonly unknown[], before: string, after: string): unknown[] {
    const context = 32;
    const offsetOf = (call: unknown) => {
        const offset = call && typeof call === 'object' ? (call as { text_offset?: unknown }).text_offset : undefined;
        // Positions the renderer already rejects stay exactly as they were saved.
        return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && offset <= before.length ? offset : undefined;
    };
    const wordBreak = (at: number) => at <= 0 || at >= after.length || /[\s.,:;!?]/.test(after[at - 1]!);
    const shared = Math.min(before.length, after.length);
    let head = 0;
    while (head < shared && before[head] === after[head]) head += 1;
    let tail = 0;
    while (tail < shared - head && before.at(-1 - tail) === after.at(-1 - tail)) tail += 1;
    let first = head;
    while (!wordBreak(first)) first -= 1;
    let last = after.length - tail;
    while (!wordBreak(last)) last += 1;

    const moved = new Map<number, number>();
    let previous = 0;
    let shift = 0;
    // Ascending order, never behind the previous tool, so an edit cannot reorder them.
    for (const offset of new Set(calls.map(offsetOf).filter(value => value !== undefined).sort((a, b) => a - b))) {
        let best = offset;
        if (offset > before.length - tail) best += after.length - before.length;
        else if (offset >= head) {
            // Inside the edited text, use the word break with the most familiar surroundings.
            let bestMatch = -1;
            for (let at = Math.max(first, previous); at <= last; at += 1) {
                if (!wordBreak(at)) continue;
                let match = 0;
                for (let i = 1; i <= context && i <= at && i <= offset && after[at - i] === before[offset - i]; i += 1) match += 1;
                for (let i = 0; i < context && at + i < after.length && after[at + i] === before[offset + i]; i += 1) match += 1;
                if (match > bestMatch || (match === bestMatch
                    && Math.abs(at - offset - shift) < Math.abs(best - offset - shift))) {
                    best = at;
                    bestMatch = match;
                }
            }
            shift = best - offset;
        }
        previous = Math.max(previous, best);
        moved.set(offset, previous);
    }
    return calls.map((call) => {
        const offset = offsetOf(call);
        return offset === undefined ? call : { ...call as object, text_offset: moved.get(offset) };
    });
}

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
