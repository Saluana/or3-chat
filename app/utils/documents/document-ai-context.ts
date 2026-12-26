import { getDb, getWorkspaceGeneration } from '~/db/client';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import type { MentionItem } from '~/plugins/ChatMentions/useChatMentions';

export interface DocumentAiContextReference {
    id: string;
    source: 'document' | 'chat';
    label: string;
}

export interface DocumentAiMentionSearchOptions {
    currentDocumentId: string;
    documentsEnabled: boolean;
    conversationsEnabled: boolean;
    maxPerGroup?: number;
    maxContextBytes?: number;
}

function normalizeQuery(value: string) {
    return value.trim().toLocaleLowerCase();
}

function matchesQuery(label: string, query: string) {
    return !query || label.toLocaleLowerCase().includes(query);
}

function dedupeReferences(references: readonly DocumentAiContextReference[]) {
    const seen = new Set<string>();
    return references.filter((reference) => {
        const key = `${reference.source}:${reference.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

async function fallbackSearch(
    query: string,
    options: DocumentAiMentionSearchOptions,
): Promise<MentionItem[]> {
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const limit = Math.max(1, options.maxPerGroup ?? 5);
    const normalized = normalizeQuery(query);

    const [documents, conversations] = await Promise.all([
        options.documentsEnabled
            ? db.posts
                  .where('postType')
                  .equals('doc')
                  .and((document) => isVisibleWorkspaceItem(document) && document.id !== options.currentDocumentId)
                  .toArray()
            : [],
        options.conversationsEnabled
            ? db.threads.filter(isVisibleWorkspaceItem).toArray()
            : [],
    ]);

    if (getDb() !== db || getWorkspaceGeneration() !== generation) return [];
    return [
        ...documents
            .filter((document) => matchesQuery(document.title || 'Untitled', normalized))
            .slice(0, limit)
            .map((document) => ({
                id: document.id,
                source: 'document' as const,
                label: document.title || 'Untitled',
                subtitle: 'Document',
            })),
        ...conversations
            .filter((thread) => matchesQuery(thread.title || 'Untitled Chat', normalized))
            .slice(0, limit)
            .map((thread) => ({
                id: thread.id,
                source: 'chat' as const,
                label: thread.title || 'Untitled Chat',
                subtitle: 'Chat',
            })),
    ];
}

export async function searchDocumentAiMentions(
    query: string,
    options: DocumentAiMentionSearchOptions,
): Promise<MentionItem[]> {
    const generation = getWorkspaceGeneration();
    const current = () => generation === getWorkspaceGeneration();
    const mentionApi = await import('~/plugins/ChatMentions/useChatMentions');
    if (!current()) return [];

    try {
        await mentionApi.initMentionsIndex();
        if (!current()) return [];
        const normalized = normalizeQuery(query);
        const results = await mentionApi.searchMentionIndex(query, options, title => matchesQuery(title, normalized));
        if (!current()) return [];
        if (results?.length === 0) return [];
        const indexed = results?.filter(
            (item) => (item.source === 'document' && options.documentsEnabled && item.id !== options.currentDocumentId)
                || (item.source === 'chat' && options.conversationsEnabled),
        );
        if (indexed?.length) return indexed;
    } catch {
        // Fall through to the workspace-scoped Dexie search.
    }

    if (!current()) return [];
    return fallbackSearch(query, options);
}

export async function resolveDocumentAiReference(
    reference: DocumentAiContextReference,
): Promise<string | null> {
    const generation = getWorkspaceGeneration();
    const { resolveMention } = await import('~/plugins/ChatMentions/useChatMentions');
    if (generation !== getWorkspaceGeneration()) return null;
    return resolveMention(reference);
}

function escapeXml(value: string) {
    return value
        .replace(/&/gu, '&amp;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
        .replace(/"/gu, '&quot;')
        .replace(/'/gu, '&apos;');
}

export function formatDocumentAiReferenceContext(
    entries: readonly { reference: DocumentAiContextReference; content: string }[],
) {
    return entries
        .map(({ reference, content }) =>
            `<context type="reference" source="${reference.source}" id="${escapeXml(reference.id)}">\n${escapeXml(content)}\n</context>`,
        )
        .join('\n');
}

export function uniqueDocumentAiReferences(
    references: readonly DocumentAiContextReference[],
) {
    return dedupeReferences(references);
}
