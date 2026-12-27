export const CONTINUE_TAIL_CHARS = 1200;
export const CONTINUATION_PREFIX = '>>';

export interface ContinuationDeltaNormalizer {
    push(value: unknown): string;
    finish(reason?: 'interrupted'): string;
}

function needsContinuationBoundarySpace(
    previous: string,
    next: string
): boolean {
    if (!previous || !next || /\s$/.test(previous) || /^\s/.test(next)) {
        return false;
    }
    // A lone paragraph-initial capital is often a cut-off name. Keep
    // standalone English words A and I and any explicit whitespace intact.
    if (/(?:^|\n)[ \t]*[B-HJ-Z]$/.test(previous) && /^[a-z]/.test(next)) {
        return false;
    }
    const last = previous.slice(-1);
    const first = next[0] ?? '';
    if ('([{<«“‘"`/\\-–—'.includes(last)) return false;
    if (',.…;:!?%)]}>»”’"\'`'.includes(first)) return false;
    return (
        /[\p{L}\p{N}.!?;:…)\]}>'"»”’]/u.test(last) &&
        /[\p{L}\p{N}]/u.test(first)
    );
}

/** Normalize the continuation marker, replay overlap, and join boundary once. */
export function createContinuationDeltaNormalizer(
    existingText: string,
    prefix = CONTINUATION_PREFIX
): ContinuationDeltaNormalizer {
    const overlapSource = existingText.slice(-CONTINUE_TAIL_CHARS);
    let prefixPending = prefix.length > 0;
    let prefixBuffer = '';
    let overlapPending = overlapSource.length > 0;
    let overlapBuffer = '';
    let boundaryPending = true;

    const withBoundary = (value: string): string => {
        if (!value || !boundaryPending) return value;
        boundaryPending = false;
        return needsContinuationBoundarySpace(existingText, value)
            ? ` ${value}`
            : value;
    };

    const resolveOverlap = (atEnd: boolean): string => {
        if (!overlapPending || !overlapBuffer) return '';
        if (!atEnd) {
            // The earliest match leaves the most room for a longer replay.
            const start = overlapSource.indexOf(overlapBuffer);
            if (
                start !== -1 &&
                start + overlapBuffer.length < overlapSource.length
            ) {
                return '';
            }
        }
        let overlap = 0;
        const max = Math.min(overlapSource.length, overlapBuffer.length);
        for (let size = max; size >= 2; size -= 1) {
            if (overlapBuffer.startsWith(overlapSource.slice(-size))) {
                overlap = size;
                break;
            }
        }
        const output = overlapBuffer.slice(overlap);
        overlapBuffer = '';
        overlapPending = false;
        return withBoundary(output);
    };

    const consumePrefix = (value: string, atEnd: boolean): string => {
        if (!prefixPending) return value;
        prefixBuffer += value;
        if (!atEnd && prefixBuffer.length < prefix.length) return '';
        if (prefixBuffer.startsWith(prefix)) {
            // The marker promises the exact next character, including any space.
            boundaryPending = false;
            prefixBuffer = prefixBuffer.slice(prefix.length);
        }
        prefixPending = false;
        const output = prefixBuffer;
        prefixBuffer = '';
        return output;
    };

    return {
        push(value: unknown): string {
            if (typeof value !== 'string' || value.length === 0) return '';
            const unprefixed = consumePrefix(value, false);
            if (!unprefixed) return '';
            if (!overlapPending) return withBoundary(unprefixed);
            overlapBuffer += unprefixed;
            return resolveOverlap(false);
        },
        finish(reason): string {
            // A disconnect between the two marker characters must not append
            // a stray ">" to the saved reply. Keep other one-character text.
            if (reason === 'interrupted' && prefixPending && prefix.startsWith(prefixBuffer)) prefixBuffer = '';
            const unprefixed = consumePrefix('', true);
            if (unprefixed) overlapBuffer += unprefixed;
            return resolveOverlap(true);
        },
    };
}

/** Only a failed provider read should drain pending text. Errors in the
 * consuming loop (budget, persistence, ownership) close this iterator instead. */
export async function* readContinuationEvents<T>(
    events: AsyncIterable<T>,
    onReadFailure: (error: unknown) => void | Promise<void>
): AsyncGenerator<T> {
    try {
        yield* events;
    } catch (error) {
        await onReadFailure(error);
        throw error;
    }
}
