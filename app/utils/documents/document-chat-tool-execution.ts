import { assertChatWorkspace } from '~/utils/chat/workspace-access';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import { getDb, getWorkspaceGeneration, type Or3DB } from '~/db/client';
import { prepareDocumentCreate, getDocumentInDb, type CreateDocumentInput } from '~/db/documents';
import { getWriteTxTableNames } from '~/db/util';
import { parseFileHashes } from '~/db/files-util';
import { captureWorkspaceOperation } from '~/utils/chat/workspace-access';
import { useCommandPalette } from '~/composables/search/useCommandPalette';
import type { ToolExecutionContext } from '~/utils/chat/types';
import { getActiveDocumentEditorSession } from '~/composables/documents/useDocumentEditorSessions';
import { getOpenWorkspaceTabs } from '~/core/search/command-palette/sources/workspace-tab-source';
import type { WorkspaceTab } from '~/core/workspace-tabs/types';
import { tiptapToPlainText, normalizeMessageContent } from '~/core/search/command-palette/normalize';
import { useHooks } from '~/core/hooks/useHooks';
import { resolveThreadProjection } from '~/utils/chat/compaction/history';
import { getThread } from '~/db/threads';

const MAX_CONTEXT_CHARS = 18_000;
const MAX_SEARCH_RESULTS = 10;

function isPreviewMessage(row: unknown): row is { role: 'user' | 'assistant'; content?: unknown; data?: unknown } {
    return typeof row === 'object' && row !== null && 'role' in row
        && (row.role === 'user' || row.role === 'assistant')
        && !('deleted' in row && row.deleted);
}

function truncate(text: string): string {
    return text.length > MAX_CONTEXT_CHARS
        ? `${text.slice(0, MAX_CONTEXT_CHARS)}\n…[truncated]`
        : text;
}

function assertWriteOrigin(context: ToolExecutionContext, db: Or3DB, generation: number): void {
    assertChatWorkspace(context);
    if (getDb() !== db || getWorkspaceGeneration() !== generation) {
        throw new Error('The workspace changed before the document could be saved.');
    }
}

/** Preparation may run plugin hooks; authorization is checked again at commit. */
async function saveChatDocument(input: CreateDocumentInput, context: ToolExecutionContext, sourceId?: string) {
    const scope = captureWorkspaceOperation(context);
    scope.assertCurrent('write');
    const prepared = await prepareDocumentCreate(input);
    await scope.db.transaction('rw', getWriteTxTableNames(scope.db, ['posts', 'file_meta', 'projects', 'threads', 'kv']), async () => {
        scope.assertCurrent('write');
        await context.assertToolAuthorized?.();
        if (sourceId) {
            const source = await scope.db.posts.get(sourceId);
            if (!source || !isVisibleWorkspaceItem(source) || source.postType !== 'doc') throw new Error('The source document is no longer available.');
        }
        for (const hash of parseFileHashes(prepared.row.file_hashes)) {
            const file = await scope.db.file_meta.get(hash);
            if (!file || file.deleted) throw new Error('A referenced workspace image is unavailable.');
        }
        scope.assertCurrent('write');
        await scope.db.posts.put(prepared.row);
    });
    try { await prepared.afterCommit(); }
    catch (error) { console.warn('Document saved; after-create hook failed.', error); }
    return prepared.row;
}

export async function duplicateChatDocument(
    documentId: string,
    tabId: string | undefined,
    title: string | undefined,
    context: ToolExecutionContext,
): Promise<string> {
    assertChatWorkspace(context);
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const documentTabs = getOpenWorkspaceTabs().filter((tab) =>
        tab.resource.kind === 'document'
        && tab.resource.documentId === documentId,
    );
    if (tabId && !documentTabs.some((tab) => tab.id === tabId)) {
        throw new Error('That document tab is no longer open. List tabs again.');
    }
    const activeTabs = documentTabs.filter((tab) =>
        getActiveDocumentEditorSession(documentId, tab.id),
    );
    if (!tabId && activeTabs.length > 1) {
        throw new Error('This document is open in multiple editor panes. Specify tabId.');
    }
    const activeTab = tabId
        ? activeTabs.find((tab) => tab.id === tabId)
        : activeTabs[0];
    if (activeTab) {
        await getActiveDocumentEditorSession(documentId, activeTab.id)?.ensureLocalDurability();
    }
    assertWriteOrigin(context, db, generation);
    const source = await getDocumentInDb(db, documentId);
    if (!source || !isVisibleWorkspaceItem(source)) throw new Error('The source document is no longer available.');
    assertWriteOrigin(context, db, generation);
    const copy = await saveChatDocument({
        title: title?.trim() || `${source.title} (copy)`,
        content: source.content,
    }, context, source.id);
    return JSON.stringify({ documentId: copy.id, title: copy.title, sourceDocumentId: source.id });
}

export async function searchDocuments(query: string, context: ToolExecutionContext): Promise<string> {
    assertChatWorkspace(context);
    const normalized = query.trim();
    if (!normalized) throw new Error('Enter a document search term.');
    const originDbName = getDb().name;
    const palette = useCommandPalette();
    if (!palette.getCoordinator()) await palette.warm();
    const coordinator = palette.getCoordinator();
    if (!coordinator) throw new Error('Document search is unavailable right now.');
    const members = context.projectId
        ? await (await import('~/utils/projects/tool-sources')).projectToolSearchCandidates(context)
        : undefined;
    const results = members ? (await coordinator.searchOnce({
        term: normalized, sourceIds: ['document'], limit: MAX_SEARCH_RESULTS,
        signal: context.abortSignal, accepts: (item) => members.has(`document:${item.recordId}`),
    })).results : await coordinator.searchSource('document', normalized, MAX_SEARCH_RESULTS);
    assertChatWorkspace(context);
    if (getDb().name !== originDbName) throw new Error('The workspace changed during document search.');
    const tabs = getOpenWorkspaceTabs();
    const titleNeedle = normalized.normalize().toLowerCase();
    return JSON.stringify({
        query,
        results: results.map((item) => ({
            documentId: item.recordId,
            title: item.title,
            match: item.title.normalize().toLowerCase().includes(titleNeedle) ? 'title' : 'content',
            snippet: item.snippet ?? '',
            openTabIds: tabs.flatMap((tab) =>
                tab.resource.kind === 'document' && tab.resource.documentId === item.recordId
                    ? [tab.id] : [],
            ),
        })),
    });
}

const EMPTY_CHAT_CONTEXT = 'This chat has no messages yet.';

function openTabTitle(tab: WorkspaceTab): string {
    if (tab.cachedTitle) return tab.cachedTitle;
    const resource = tab.resource;
    if (resource.kind === 'chat') return resource.threadId ? 'Chat' : 'New chat';
    if (resource.kind === 'document') return 'Untitled document';
    return resource.appId;
}

function summarizeOpenTab(tab: WorkspaceTab, currentThreadId: string | null) {
    const resource = tab.resource;
    if (resource.kind === 'document') {
        return {
            tabId: tab.id,
            title: openTabTitle(tab),
            kind: resource.kind,
            documentId: resource.documentId,
            editorOpen: Boolean(getActiveDocumentEditorSession(resource.documentId, tab.id)),
        };
    }
    if (resource.kind === 'chat') {
        return {
            tabId: tab.id,
            title: openTabTitle(tab),
            kind: resource.kind,
            ...(resource.threadId
                ? {
                    threadId: resource.threadId,
                    ...(resource.threadId === currentThreadId ? { current: true } : {}),
                }
                : { empty: true }),
        };
    }
    return {
        tabId: tab.id,
        title: openTabTitle(tab),
        kind: resource.kind,
        appId: resource.appId,
        recordId: resource.recordId,
    };
}

function listOpenTabsPayload(tabs: readonly WorkspaceTab[], currentThreadId: string | null) {
    return {
        tabs: tabs.slice(0, 50).map((tab) => summarizeOpenTab(tab, currentThreadId)),
        total: tabs.length,
    };
}

export async function openPaneContext(tabId: string | undefined, context: ToolExecutionContext): Promise<string> {
    assertChatWorkspace(context);
    const requested = tabId?.trim();
    const members = context.projectId
        ? await (await import('~/utils/projects/tool-sources')).projectToolSearchCandidates(context)
        : undefined;
    const visibleTabs = () => getOpenWorkspaceTabs().filter(({ resource }) => !members ||
        (resource.kind === 'document' && members.has(`document:${resource.documentId}`)) ||
        (resource.kind === 'chat' && members.has(`chat:${resource.threadId}`)));
    const tabs = visibleTabs();
    if (!requested) {
        return JSON.stringify(listOpenTabsPayload(tabs, context.threadId));
    }
    const tab = tabs.find((entry) => entry.id === requested);
    if (!tab) {
        return JSON.stringify({
            matched: false,
            message: 'No open tab uses that id. Copy a tabId from tabs and call again to read it. A new chat with no messages has no threadId; it is empty, not closed.',
            ...listOpenTabsPayload(tabs, context.threadId),
        });
    }
    const resource = tab.resource;
    const originDbName = getDb().name;
    let content: string;
    let emptyChat = false;
    if (resource.kind === 'document') {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const row = await getDocumentInDb(db, resource.documentId);
        assertWriteOrigin(context, db, generation);
        if (!row) throw new Error('This document is unavailable.');
        const session = getActiveDocumentEditorSession(resource.documentId, tab.id);
        if (session?.getChatContext) {
            content = session.getChatContext(context.requestId);
        } else {
            content = tiptapToPlainText(row.content);
        }
    } else if (resource.kind === 'chat' && resource.threadId) {
        const db = getDb();
        const thread = await getThread(resource.threadId);
        if (!thread || thread.deleted) throw new Error('This chat is no longer available.');
        // Use the same anchored branch and selected answers as read_thread.
        const { messages } = await resolveThreadProjection(resource.threadId, db);
        const filtered = await useHooks().applyFilters('db.messages.byThread:filter:output', messages);
        const rows: unknown[] = Array.isArray(filtered) ? filtered : [];
        content = rows.filter(isPreviewMessage)
            .slice(-30)
            .map((message) => `${message.role}: ${normalizeMessageContent(message).slice(0, 2_000)}`)
            .join('\n');
        if (!content.trim()) {
            content = EMPTY_CHAT_CONTEXT;
            emptyChat = true;
        }
    } else if (resource.kind === 'chat') {
        content = EMPTY_CHAT_CONTEXT;
        emptyChat = true;
    } else {
        content = '';
    }
    assertChatWorkspace(context);
    if (getDb().name !== originDbName) throw new Error('The workspace changed while reading this tab.');
    const current = getOpenWorkspaceTabs().find((entry) => entry.id === requested);
    if (!current || JSON.stringify(current.resource) !== JSON.stringify(resource)) {
        return JSON.stringify({
            matched: false,
            message: 'That tab changed while it was being read. Copy a tabId from tabs and call again.',
            ...listOpenTabsPayload(visibleTabs(), context.threadId),
        });
    }
    const identity = resource.kind === 'chat'
        ? {
            kind: 'chat' as const,
            ...(resource.threadId
                ? {
                    threadId: resource.threadId,
                    ...(resource.threadId === context.threadId ? { current: true } : {}),
                }
                : {}),
            ...(emptyChat ? { empty: true } : {}),
        }
        : resource;
    return JSON.stringify({
        tabId: requested,
        title: openTabTitle(tab),
        ...identity,
        content: truncate(content),
        readOnly: true,
        editorOpen: resource.kind === 'document'
            && Boolean(getActiveDocumentEditorSession(resource.documentId, tab.id)),
    });
}


export async function executeDocumentEditorTool(name: string, args: Record<string, unknown>, context: ToolExecutionContext) {
    assertChatWorkspace(context);
    const documentId = String(args.documentId);
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const row = await getDocumentInDb(db, documentId);
    assertWriteOrigin(context, db, generation);
    if (!row) throw new Error('This document is unavailable.');
    const candidates = getOpenWorkspaceTabs().filter((entry) =>
        entry.resource.kind === 'document'
        && entry.resource.documentId === documentId
        && getActiveDocumentEditorSession(documentId, entry.id),
    );
    const tab = typeof args.tabId === 'string'
        ? candidates.find((entry) => entry.id === args.tabId)
        : candidates.length === 1 ? candidates[0] : undefined;
    if (!args.tabId && candidates.length > 1) {
        throw new Error('This document is open in multiple editor panes. Specify tabId.');
    }
    const session = getActiveDocumentEditorSession(documentId, tab?.id);
    if (!tab || !session?.executeChatTool) {
        throw new Error('Open this document in a visible editor pane before using its edit tools.');
    }
    const result = session.executeChatTool(
        name,
        JSON.stringify(args),
        context.requestId,
    );
    assertChatWorkspace(context);
    return result;
}
