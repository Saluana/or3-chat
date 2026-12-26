/* @vitest-environment node */
import { describe, expect, it, vi } from 'vitest';

const emitMessageCompletedWebhookEventMock = vi.hoisted(() => vi.fn());

vi.mock('../hook-emissions', () => ({
    emitMessageCompletedWebhookEvent:
        (...args: unknown[]) => emitMessageCompletedWebhookEventMock(...args),
}));

function createStream() {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new Uint8Array([1]));
            controller.close();
        },
    });
}

async function completions(...chunks: string[]): Promise<number> {
    emitMessageCompletedWebhookEventMock.mockReset().mockResolvedValue(undefined);
    const { monitorForegroundStreamForClient } = await import('../foreground-stream-monitor');
    await new Response(monitorForegroundStreamForClient({
        stream: new ReadableStream<Uint8Array>({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                controller.close();
            },
        }),
        workspaceId: 'ws-1', threadId: 'thread-1', messageId: 'message-1', modelId: null,
    })).text();
    return emitMessageCompletedWebhookEventMock.mock.calls.length;
}

describe('foreground stream monitor', () => {
    it.each([
        ['a finished reply', 1, ['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n']],
        ['a reply that hit its length limit', 1, ['data: {"choices":[{"finish_reason":"length"}]}\n\n']],
        ['text that quotes a finish reason', 1, [`data: ${JSON.stringify({ choices: [{ delta: { content: '{"finish_reason":"tool_calls","error":{}}' }, finish_reason: 'stop' }] })}\n\n`]],
        ['a tool round', 0, ['data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n', 'data: [DONE]\n\n']],
        ['a tool round split across chunks', 0, ['data: {"choices":[{"finish_rea', 'son":"tool_calls"}]}\n\n']],
        ['a provider error', 0, ['data: {"error":{"code":502},"choices":[{"finish_reason":"error"}]}\n\n']],
        ['a finished Responses reply', 1, ['data: {"type":"response.completed","response":{"error":null,"tools":[{"type":"function"}]}}\n\n']],
        ['a Responses tool round', 0, ['data: {"type":"response.output_item.added","item":{"type":"function_call"}}\n\n', 'data: {"type":"response.completed"}\n\n']],
        ['a failed Responses reply', 0, ['data: {"type":"response.failed","response":{}}\n\n']],
    ])('after %s emits %i completion event(s)', async (_label, expected, chunks) => {
        expect(await completions(...chunks)).toBe(expected);
    });

    it('emits completion from the client stream without teeing the upstream', async () => {
        emitMessageCompletedWebhookEventMock.mockReset().mockResolvedValue(undefined);
        const { monitorForegroundStreamForClient } = await import(
            '../foreground-stream-monitor'
        );

        const monitored = monitorForegroundStreamForClient({
            stream: createStream(),
            workspaceId: 'ws-1',
            threadId: 'thread-1',
            messageId: 'message-1',
            modelId: 'openai/gpt-4o-mini',
        });
        const reader = monitored.getReader();

        await expect(reader.read()).resolves.toMatchObject({ done: false });
        await expect(reader.read()).resolves.toMatchObject({ done: true });
        await Promise.resolve();

        expect(emitMessageCompletedWebhookEventMock).toHaveBeenCalledWith({
            workspaceId: 'ws-1',
            threadId: 'thread-1',
            messageId: 'message-1',
            modelId: 'openai/gpt-4o-mini',
        });
    });
});
