export const CONTINUE_TAIL_CHARS = 1200;
export const CONTINUATION_PREFIX = '>>';
/** Stop keeps short held text. Longer held text is almost always a replay cut short. */
const STOPPED_TAIL_CHARS = 24;

export interface ContinuationDeltaNormalizer {
    push(value: unknown): string;
    finish(reason?: 'interrupted' | 'stopped'): string;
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
    let marked = false;
    let overlapPending = overlapSource.length > 0;
    let overlapBuffer = '';
    let boundaryPending = true;

    const withBoundary = (value: string): string => {
        if (!value || !boundaryPending) return value;
        boundaryPending = false;
        return !marked && needsContinuationBoundarySpace(existingText, value)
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
        if (marked && overlap) {
            // A marked continuation can legitimately repeat digits, punctuation,
            // a syllable or a space followed by the same word. Only trim a
            // substantial word or phrase echoed from a word boundary.
            const start = existingText.length - overlap;
            if (
                overlap < 3 ||
                !/^\p{L}/u.test(overlapBuffer) ||
                (start > 0 && !/\s/.test(existingText.charAt(start - 1)))
            ) {
                overlap = 0;
            } else if (!atEnd && overlap === overlapBuffer.length) {
                // Wait for a boundary. "bar" could still grow into "barian".
                return '';
            } else if (/^[\p{L}\p{M}\p{N}_]/u.test(overlapBuffer.slice(overlap))) {
                overlap = 0;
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
            marked = true;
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
            // A disconnect or Stop between the two marker characters must not append
            // a stray ">" to the saved reply. Keep other one-character text.
            if (reason && prefixPending && prefix.startsWith(prefixBuffer)) prefixBuffer = '';
            const unprefixed = consumePrefix('', true);
            if (unprefixed) overlapBuffer += unprefixed;
            const tail = resolveOverlap(true);
            return reason === 'stopped' && tail.length > STOPPED_TAIL_CHARS ? '' : tail;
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
