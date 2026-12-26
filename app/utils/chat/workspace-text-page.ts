import { jsonPointBytes } from '~~/shared/chat/json-point-bytes';

/** Budget excludes JSON quotes. Cursors count UTF-16 units, even inside a pair. */
export function jsonTextPage(text: string, offset: number, budget: number): string {
    let end = offset;
    while (end < text.length) {
        const point = text.codePointAt(end)!;
        const size = jsonPointBytes(point);
        if (size > budget) break;
        budget -= size;
        end += point > 0xffff ? 2 : 1;
    }
    return text.slice(offset, end);
}
