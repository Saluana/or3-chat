import { getKvRecordByName, prepareKvByName, readKvRevisionState, setKvByName } from '~/db/kv';
import { CONNECTOR_GRANT_PREFIX } from '~~/shared/chat/connector-tool-names';
import { toolRegistryState } from './tool-registry-store';
import type { Or3DB } from '~/db/client';

export const DEFAULT_CHAT_TOOL_PREFERENCES = { enabled: true, connectorsEnabled: true };

/** Group switches preserve the remembered individual selections. */
export interface ChatToolPreferences {
    enabled: boolean;
    connectorsEnabled?: boolean;
    automaticConnectorGrants?: string[];
    tools: Record<string, boolean>;
}

export const CHAT_CONFIGURATION_CHANGED = 'Request configuration changed during preparation. Retry the request.';
export class DraftToolPreferencesChanged extends Error {
    constructor() { super(CHAT_CONFIGURATION_CHANGED); }
}

export function chatToolPreferenceKey(threadId?: string | null, draftId?: string): string {
    return threadId ? `chat-tools:${threadId}` : `chat-tools-draft:${draftId ?? 'default'}`;
}

export function hasConnectorGrant(preferences: ChatToolPreferences): boolean {
    return preferences.connectorsEnabled !== false && Object.entries(preferences.tools)
        .some(([name, enabled]) => enabled && name.startsWith(CONNECTOR_GRANT_PREFIX));
}

export async function readChatToolPreferences(db: Or3DB, threadId?: string | null, draftId?: string): Promise<ChatToolPreferences> {
    return (await readChatToolPreferenceSnapshot(db, threadId, draftId)).preferences;
}

export async function readTemplateToolExclusions(db: Or3DB): Promise<string[]> {
    const { row } = await getKvRecordByName('template-tools', db);
    const excluded: unknown = row?.value && !row.deleted ? JSON.parse(row.value) : [];
    return Array.isArray(excluded) ? excluded.filter((name): name is string => typeof name === 'string') : [];
}

export function sanitizeToolOverrides(input: unknown): Record<string, boolean> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    return Object.fromEntries(Object.entries(input).filter(([name, value]) =>
        typeof value === 'boolean' && name.length <= 128 && name.trim().length > 0 &&
        !name.startsWith(CONNECTOR_GRANT_PREFIX) && !Object.hasOwn(Object.prototype, name)).slice(0, 128));
}

// Only called for unsaved chats. The first send freezes these selections in
// the thread row. Linked helpers follow their parent until explicitly changed.
export function defaultToolSelections(excluded: readonly string[], overrides: unknown) {
    const tools = Object.create(null) as Record<string, boolean>;
    for (const tool of toolRegistryState.tools.values()) {
        if (!tool.chatOptInKey && tool.requiresChatOptIn && tool.defaultForNewChats)
            tools[tool.definition.function.name] = true;
    }
    for (const name of excluded) tools[name] = false;
    return Object.assign(tools, sanitizeToolOverrides(overrides));
}

export async function readChatToolPreferenceSnapshot(db: Or3DB, threadId?: string | null, draftId?: string) {
    const { row, revision } = await getKvRecordByName(chatToolPreferenceKey(threadId, draftId), db);
    const snapshot = (preferences: ChatToolPreferences) => ({
        preferences, revision, hasSavedThreadToolPreferences: Boolean(threadId && row?.value && !row.deleted),
        cleared: row?.value === null && row.deleted !== true,
    });
    const disabled = { enabled: false, connectorsEnabled: false, tools: {} };
    if (row?.value) {
        try {
            const saved = JSON.parse(row.value) as Partial<ChatToolPreferences> | null;
            if (typeof saved?.enabled !== 'boolean' || !saved.tools || typeof saved.tools !== 'object'
                || (saved.connectorsEnabled !== undefined && typeof saved.connectorsEnabled !== 'boolean')
                || Array.isArray(saved.tools) || Object.values(saved.tools).some(value => typeof value !== 'boolean')) {
                return snapshot(disabled);
            }
            const automaticConnectorGrants = Array.isArray(saved.automaticConnectorGrants)
                ? saved.automaticConnectorGrants.filter(key => typeof key === 'string' && key.startsWith(CONNECTOR_GRANT_PREFIX))
                : undefined;
            return snapshot({ enabled: saved.enabled, connectorsEnabled: saved.connectorsEnabled ?? true,
                tools: saved.tools, automaticConnectorGrants });
        } catch { return snapshot(disabled); }
    }
    try {
        const [{ row: defaults }, excluded] = await Promise.all([
            getKvRecordByName('ai_settings', db), readTemplateToolExclusions(db),
        ]);
        const saved = defaults?.value ? JSON.parse(defaults.value) as {
            defaultToolsEnabled?: unknown;
            defaultToolOverrides?: unknown;
            defaultConnectorsEnabled?: unknown;
        } | null : null;
        const tools = defaultToolSelections(excluded, saved?.defaultToolOverrides);
        return snapshot({
            enabled: typeof saved?.defaultToolsEnabled === 'boolean' ? saved.defaultToolsEnabled : DEFAULT_CHAT_TOOL_PREFERENCES.enabled,
            connectorsEnabled: typeof saved?.defaultConnectorsEnabled === 'boolean'
                ? saved.defaultConnectorsEnabled : DEFAULT_CHAT_TOOL_PREFERENCES.connectorsEnabled,
            tools,
        });
    } catch { return snapshot(disabled); }
}

export async function updateChatToolPreferences(db: Or3DB, input: {
    threadId?: string; draftId?: string; isValid: () => boolean;
}, merge: (preferences: ChatToolPreferences) => ChatToolPreferences | undefined) {
    const { threadId, draftId, isValid } = input;
    const key = chatToolPreferenceKey(threadId, draftId);
    for (let attempt = 1; attempt <= 3 && isValid(); attempt++) {
        const { preferences, revision } = await readChatToolPreferenceSnapshot(db, threadId, draftId);
        if (!isValid()) break;
        const next = merge(preferences);
        if (!next) return preferences;
        try {
            await setKvByName(key, JSON.stringify(next), db, { isValid, ifClock: revision });
            return next;
        } catch (error) {
            if (attempt === 3 || !(error instanceof Error && 'rpcCode' in error && error.rpcCode === 'conflict')) throw error;
        }
    }
    throw new DOMException('Tool preferences update cancelled.', 'AbortError');
}

/** Prepare the KV writes before the first turn opens its message transaction. */
export async function prepareDraftConnectorHandoff(db: Or3DB, input: {
    threadId: string;
    draftId?: string;
    preferences: ChatToolPreferences;
    revision: number;
    cloud: boolean;
    isValid: () => boolean;
}) {
    const threadKey = chatToolPreferenceKey(input.threadId);
    const draftKey = chatToolPreferenceKey(undefined, input.draftId);
    const { preferences, isValid } = input;
    const ordinaryTools = Object.fromEntries(
        Object.entries(preferences.tools).filter(([name, enabled]) => !enabled || !name.startsWith(CONNECTOR_GRANT_PREFIX)));
    const clearDraft = await prepareKvByName(draftKey, null, db, { isValid });
    // Prepare both inputs before the write lock so extension filters can await
    // freely. Only the transaction-selected variant is written and notified.
    const withGrant = input.cloud ? undefined
        : await prepareKvByName(threadKey, JSON.stringify(preferences), db, { isValid, ifClock: null });
    const withoutGrant = await prepareKvByName(threadKey, JSON.stringify({ ...preferences, tools: ordinaryTools }), db, { isValid, ifClock: null });
    let transferred = false;
    let clearedDraft = false;
    const selectedWrite = () => (transferred ? withGrant : undefined) ?? withoutGrant;
    return {
        async commit() {
            const state = await readKvRevisionState(db, draftKey);
            const { row: draft, clock } = state;
            // The default can offer ready connectors before a draft has its own row.
            transferred = clock === input.revision;
            if (!transferred && !(draft?.value === null && draft.deleted !== true && clock === input.revision + 1))
                throw new DraftToolPreferencesChanged();
            if (transferred && draft?.value && draft.deleted !== true) {
                await clearDraft.commit(state);
                clearedDraft = true;
            }
            // Cloud selections become visible only after the server confirms the grant.
            await selectedWrite().commit();
            return transferred;
        },
        async afterCommit() {
            if (clearedDraft) await clearDraft.afterCommit();
            await selectedWrite().afterCommit();
        },
    };
}
