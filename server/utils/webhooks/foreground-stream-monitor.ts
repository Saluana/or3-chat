import { emitMessageCompletedWebhookEvent } from './hook-emissions';

type ForegroundCompletionParams = {
    workspaceId: string | null;
    threadId: string | null;
    messageId: string | null;
    modelId: string | null;
    onError?: (error: unknown) => void;
};

// Unfinished rounds in Chat Completions and Responses streams: the reply
// continues after a tool call, or the provider reported an error in-band. Quotes
// inside generated text are escaped in SSE JSON, so it cannot match.
const UNFINISHED_REPLY =
    /"finish_reason"\s*:\s*"(?:tool_calls|error|failed|cancelled)"|"type"\s*:\s*"(?:function_call|error|response\.failed)"|"error"\s*:\s*\{/;
/** Longer than any match, so one split across chunks is still found. */
const SCAN_OVERLAP_CHARS = 64;

async function emitCompletion(
    params: ForegroundCompletionParams
): Promise<void> {
    if (!params.workspaceId || !params.threadId || !params.messageId) {
        return;
    }

    await emitMessageCompletedWebhookEvent({
        workspaceId: params.workspaceId,
        threadId: params.threadId,
        messageId: params.messageId,
        modelId: params.modelId,
    });
}

function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
    try {
        reader.releaseLock();
    } catch {
        /* the reader was already released */
    }
}

/**
 * Return a client stream that emits its completion webhook only after the
 * client-facing stream naturally reaches EOF with a finished reply. Reading
 * occurs from `pull()`, so the upstream honors downstream backpressure instead
 * of `tee()` retaining an unbounded branch for a slow client.
 */
export function monitorForegroundStreamForClient(params: {
    stream: ReadableStream<Uint8Array>;
} & ForegroundCompletionParams): ReadableStream<Uint8Array> {
    const reader = params.stream.getReader();
    let settled = false;
    let unfinished = false;
    let overlap = '';

    const scan = (chunk: Uint8Array) => {
        if (unfinished) return;
        const text = overlap + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1');
        unfinished = UNFINISHED_REPLY.test(text);
        overlap = text.slice(-SCAN_OVERLAP_CHARS);
    };

    const notifyCompletion = () => {
        void emitCompletion(params).catch((error) => {
            params.onError?.(error);
        });
    };

    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            if (settled) return;
            try {
                const { done, value } = await reader.read();
                if (done) {
                    settled = true;
                    releaseReader(reader);
                    controller.close();
                    if (!unfinished) notifyCompletion();
                    return;
                }
                scan(value);
                controller.enqueue(value);
            } catch (error) {
                settled = true;
                releaseReader(reader);
                if (!(error instanceof Error && error.name === 'AbortError')) {
                    params.onError?.(error);
                }
                controller.error(error);
            }
        },
        async cancel(reason) {
            if (settled) return;
            settled = true;
            try {
                await reader.cancel(reason);
            } finally {
                releaseReader(reader);
            }
        },
    });
}
