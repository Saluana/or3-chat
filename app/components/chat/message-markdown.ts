import { prefetchMarkdownAndCode, streamMarkdownComponents } from '~/utils/stream-markdown';
import { processAssistantMarkdown } from '~/composables/chat/useMessageMarkdown';
import { assistantMessageParts } from '~/utils/chat/assistant-message-parts';
import { toolCallForDisplay } from '~/utils/chat/tool-routing';
import { resolveToolCard } from '~/composables/chat/tool-cards';
import type { ToolCallInfo, UiChatMessage } from '~/utils/chat/uiMessages';
import ChatMessageImage from './ChatMessageImage.vue';

export const ALLOWED_IMAGE_PREFIXES = ['data:image/', 'blob:'];
export const CHAT_MARKDOWN_COMPONENTS = { ...streamMarkdownComponents, img: ChatMessageImage };
const CHAT_MARKDOWN_PREFETCH_OPTIONS = {
    allowedImagePrefixes: ALLOWED_IMAGE_PREFIXES,
    components: CHAT_MARKDOWN_COMPONENTS,
    codeBlockShowLineNumbers: true,
    codeBlockSelectable: true,
};
const EMPTY_ARRAY = [] as const;

export function endedToolCall(call: ToolCallInfo): ToolCallInfo {
    if (call.status !== 'loading' && call.status !== 'pending') return call;
    return { ...call, status: 'error', error: call.error ?? 'The response ended before this tool finished.' };
}

export function orderedParts(message: UiChatMessage, calls: ToolCallInfo[] | undefined) {
    if (message.role !== 'assistant') return EMPTY_ARRAY;
    if (Array.isArray(message.parts) && message.parts.length) return message.parts;
    if (!calls?.length) return EMPTY_ARRAY;

    // Internal discovery and deferred cards must not split the reply's Markdown.
    const inlineCalls = calls.filter(raw => {
        const call = toolCallForDisplay(raw);
        if (!call) return false;
        const binding = resolveToolCard(call.name);
        return binding?.placement !== 'end' ||
            (binding.renderWhile !== 'always' && call.status !== 'complete');
    });
    return assistantMessageParts(message.text, inlineCalls, message.pending);
}

export async function prefetchChatMessageMarkdown(message: UiChatMessage, shikiTheme: string) {
    const prefetch = (text: string) => prefetchMarkdownAndCode(
        processAssistantMarkdown(text), shikiTheme, CHAT_MARKDOWN_PREFETCH_OPTIONS,
    );
    const calls = message.error ? message.toolCalls?.map(endedToolCall) : message.toolCalls;
    const parts = orderedParts(message, calls);
    if (parts.length) {
        for (const part of parts) {
            if (part.type === 'text' && part.text) await prefetch(part.text);
        }
    } else if (message.text) {
        await prefetch(message.text);
    }
}
