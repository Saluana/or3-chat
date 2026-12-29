const DEFAULT_SNIPPET_RADIUS = 80;

/** Locate a lowercased phrase or one of its words in the original text. */
export function matchOffset(text: string, needle: string, matchWords = true): number {
    if (!needle) return -1;
    const normalized = text.normalize();
    const lower = normalized.toLowerCase();
    let index = lower.indexOf(needle);
    if (index < 0 && matchWords) {
        // Earlier query words may match a different field, such as the title.
        for (const token of needle.split(/\s+/)) {
            index = lower.indexOf(token);
            if (index >= 0) break;
        }
    }
    if (index < 0 || (normalized === text && lower.length === text.length)) return index;

    // Compare decomposed lengths when NFC combined several source characters.
    // Also account for lowercasing expansions such as İ without rewriting excerpts.
    const decompose = normalized !== text;
    if (decompose) index = lower.slice(0, index).normalize('NFD').length;
    let offset = 0;
    for (const char of text) {
        const folded = char.toLowerCase();
        const width = decompose ? folded.normalize('NFD').length : folded.length;
        if (index < width) break;
        index -= width;
        offset += char.length;
    }
    return offset;
}

/** Keep clipped excerpts within their budget without leaving half an emoji. */
export function sliceExcerpt(text: string, start: number, end: number): string {
    return text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
}

/**
 * Build a plain-text snippet centered near the first match of `term`.
 * Consumers must render this as text (Vue interpolation/textContent), which
 * escapes markup without exposing entity strings such as `&lt;` to users.
 */
export function buildEscapedSnippet(
    text: string | null | undefined,
    term: string,
    radius = DEFAULT_SNIPPET_RADIUS
): string {
    const input = text ?? '';
    // Markdown parsing contains patterns that can backtrack on malformed input.
    // Search the raw text first and only parse a bounded window around it.
    const needle = term.trim();
    const lowerNeedle = needle.normalize().toLowerCase();
    const rawMatch = matchOffset(input, lowerNeedle);
    const windowSize = 2048;
    const windowStart = rawMatch < 0 ? 0 : Math.max(0, rawMatch - Math.min(radius * 2, windowSize / 2));
    const windowEnd = Math.min(input.length, windowStart + windowSize);
    const source = stripMarkdown(sliceExcerpt(input, windowStart, windowEnd));
    if (!source) return '';
    const matchIndex = matchOffset(source, lowerNeedle);
    if (matchIndex < 0) {
        const result = truncate(source, radius * 2);
        return windowEnd < input.length && !result.endsWith('…') ? `${result}…` : result;
    }

    const start = Math.max(0, matchIndex - radius);
    const end = Math.min(source.length, matchIndex + needle.length + radius);
    let snippet = sliceExcerpt(source, start, end).replace(/\s+/g, ' ').trim();
    if (start > 0 || windowStart > 0) snippet = `…${snippet}`;
    if (end < source.length || windowEnd < input.length) snippet = `${snippet}…`;
    return snippet;
}

function truncate(text: string, max: number): string {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length <= max) return normalized;
    return `${sliceExcerpt(normalized, 0, max).trim()}…`;
}

/**
 * Reduce Markdown to the text a reader sees, so snippets do not show `**`,
 * link URLs or heading marks. Conservative: emphasis is removed only when it
 * wraps text at word boundaries, so `snake_case` and `2*3*4` survive.
 */
export function stripMarkdown(text: string): string {
    return text
        .replace(/^\s*(```|~~~).*$/gm, '')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(/^\s{0,3}>\s?/gm, '')
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, '')
        .replace(/(^|[^\w*])\*\*(?=\S)([^\n]*?\S)\*\*(?![\w*])/g, '$1$2')
        .replace(/(^|[^\p{L}\p{M}\p{N}_*])__(?=\S)([^\n]*?\S)__(?![\p{L}\p{M}\p{N}_*])/gu, '$1$2')
        .replace(/(^|[^\w*])\*(?=\S)([^\n*_]*?\S)\*(?![\w*])/g, '$1$2')
        .replace(/(^|[^\p{L}\p{M}\p{N}_*])_(?=\S)([^\n*_]*?\S)_(?![\p{L}\p{M}\p{N}_*])/gu, '$1$2')
        .replace(/~~(?=\S)([^\n]*?\S)~~/g, '$1');
}
