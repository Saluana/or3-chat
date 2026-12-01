import { getKvRecordByName, prepareKvByName, readKvRevisionState, setKvByName } from '~/db/kv';
import { CONNECTOR_GRANT_PREFIX } from '~~/shared/chat/connector-tool-names';
import type { Or3DB } from '~/db/client';

/** The master gate never changes the remembered individual selection. */
export interface ChatToolPreferences {
    enabled: boolean;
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
    return Object.entries(preferences.tools).some(([name, enabled]) => enabled && name.startsWith(CONNECTOR_GRANT_PREFIX));
}

export async function readChatToolPreferences(db: Or3DB, threadId?: string | null, draftId?: string): Promise<ChatToolPreferences> {
    return (await readChatToolPreferenceSnapshot(db, threadId, draftId)).preferences;
}

export async function readChatToolPreferenceSnapshot(db: Or3DB, threadId?: string | null, draftId?: string) {
    const { row, revision } = await getKvRecordByName(chatToolPreferenceKey(threadId, draftId), db);
    const snapshot = (preferences: ChatToolPreferences) => ({
        preferences, revision, cleared: row?.value === null && row.deleted !== true,
    });
    if (row?.value) {
        try {
            const saved = JSON.parse(row.value) as Partial<ChatToolPreferences> | null;
            if (typeof saved?.enabled !== 'boolean' || !saved.tools || typeof saved.tools !== 'object'
                || Array.isArray(saved.tools) || Object.values(saved.tools).some(value => typeof value !== 'boolean')) {
                return snapshot({ enabled: false, tools: {} });
            }
            return snapshot({ enabled: saved.enabled, tools: saved.tools });
        } catch { return snapshot({ enabled: false, tools: {} }); }
    }
    const { row: defaults } = await getKvRecordByName('ai_settings', db);
    try {
        return snapshot({ enabled: defaults?.value ? JSON.parse(defaults.value)?.defaultToolsEnabled === true : false, tools: {} });
    } catch { return snapshot({ enabled: false, tools: {} }); }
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
        Object.entries(preferences.tools).filter(([name]) => !name.startsWith(CONNECTOR_GRANT_PREFIX)));
    const clearDraft = await prepareKvByName(draftKey, null, db, { isValid });
    // Prepare both inputs before the write lock so extension filters can await
    // freely. Only the transaction-selected variant is written and notified.
    const withGrant = input.cloud ? undefined
        : await prepareKvByName(threadKey, JSON.stringify(preferences), db, { isValid, ifClock: null });
    const withoutGrant = await prepareKvByName(threadKey, JSON.stringify({ ...preferences, tools: ordinaryTools }), db, { isValid, ifClock: null });
    let transferred = false;
    const selectedWrite = () => (transferred ? withGrant : undefined) ?? withoutGrant;
    return {
        async commit() {
            const state = await readKvRevisionState(db, draftKey);
            const { row: draft, clock } = state;
            transferred = Boolean(draft?.value) && draft?.deleted !== true && clock === input.revision;
            if (!transferred && !(draft?.value === null && draft.deleted !== true && clock === input.revision + 1))
                throw new DraftToolPreferencesChanged();
            if (transferred) await clearDraft.commit(state);
            // Cloud selections become visible only after the server confirms the grant.
            await selectedWrite().commit();
            return transferred;
        },
        async afterCommit() {
            if (transferred) await clearDraft.afterCommit();
            await selectedWrite().afterCommit();
        },
    };
}
