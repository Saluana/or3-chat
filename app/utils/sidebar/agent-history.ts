import { stripMarkdown } from '~/core/search/command-palette/snippets';
import type { AgentDraft, AgentThread } from '~~/shared/agents/types';

export function untouchedMetadata(thread: AgentThread) {
    // Opening the model picker may advance infoSeq, but doesn't bind a destination.
    return !thread.archived && !thread.titleLocked && thread.title === 'New chat' &&
        thread.updatedAt === thread.createdAt && !thread.remoteSessionId && !thread.channelConversationId &&
        !thread.previousThreadId && !thread.summaryText && !thread.errorCode && !thread.usage && !thread.unreadCount;
}

export function previewText(text: string, query = '') {
    const index = query ? text.toLowerCase().indexOf(query) : 0;
    if (index < 0) return '';
    // Keep the hit near the leading edge, even in a narrow sidebar.
    const start = Math.max(0, index - 8);
    const raw = text.slice(start, start + 2048);
    const plain = stripMarkdown(raw)
        .replace(/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/gm, '')
        .replace(/^\s*\||\|\s*$/gm, '')
        .replace(/\s+/g, ' ').trim();
    // A URL or literal Markdown may itself be what the owner searched for.
    const result = query && !plain.toLowerCase().includes(query) ? raw : plain;
    return (start ? '…' : '') + result.slice(0, Math.max(160, query.length + 32));
}

export function draftLabel(draft: AgentDraft) {
    const block = draft.largeTexts[0] as { text?: string } | undefined;
    const text = previewText(draft.text.trim() || block?.text || '');
    return text ? 'Draft · ' + text : 'Draft';
}
