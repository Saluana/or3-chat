import { computed, onScopeDispose, ref, watch } from 'vue';
import { liveQuery, type Subscription } from 'dexie';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { toolRegistryState } from '~/utils/chat/tool-registry-store';
import { chatToolPreferenceKey, readChatToolPreferences, updateChatToolPreferences, type ChatToolPreferences } from '~/utils/chat/tool-preferences';

/** Reactive, workspace-owned chat/draft preferences using the same KV store as model overrides. */
export function useChatToolPreferences(options: { threadId: () => string | undefined; draftId?: () => string | undefined }) {
    const preferences = ref<ChatToolPreferences>({ enabled: false, connectorsEnabled: false, tools: {} });
    const ready = ref(false);
    const saving = ref(false);
    const error = ref('');
    const workspaceRevision = ref(getWorkspaceGeneration());
    const unsubscribe = subscribeActiveWorkspaceDb(() => { workspaceRevision.value = getWorkspaceGeneration(); });
    let subscription: Subscription | undefined;
    let revision = 0;
    // A plugin may finish loading after the popover first reads an empty draft.
    const pluginDefaults = computed(() => Array.from(toolRegistryState.tools.values())
        .filter(tool => tool.requiresChatOptIn && tool.defaultForNewChats)
        .map(tool => tool.definition.function.name).sort().join(','));
    let refresh: (() => void) | undefined;
    watch(pluginDefaults, () => refresh?.());
    const stop = watch([options.threadId, () => options.draftId?.(), workspaceRevision], () => {
        const token = ++revision;
        subscription?.unsubscribe();
        preferences.value = { enabled: false, connectorsEnabled: false, tools: {} };
        ready.value = false;
        saving.value = false;
        error.value = '';
        if (import.meta.server) return;
        const db = getDb();
        const threadId = options.threadId();
        const draftId = options.draftId?.();
        const key = chatToolPreferenceKey(threadId, draftId);
        let readRevision = 0;
        const reportLoadError = () => {
            if (token === revision) error.value = 'Couldn’t load chat settings. Reopen settings to try again.';
        };
        // Observe the indexed rows directly. The filtered snapshot read can
        // await outside Dexie's live-query scope.
        refresh = () => {
            const read = ++readRevision;
            void readChatToolPreferences(db, threadId, draftId).then(value => {
                if (token !== revision || read !== readRevision) return;
                preferences.value = value;
                ready.value = true;
                error.value = '';
            }, () => {
                if (read === readRevision) reportLoadError();
            });
        };
        subscription = liveQuery(() => db.kv.where('name').anyOf(key, 'ai_settings', 'template-tools').toArray()).subscribe({
            next: refresh,
            error: reportLoadError,
        });
    }, { immediate: true });

    async function update(patch: Partial<ChatToolPreferences>, applyTo?: (preferences: ChatToolPreferences) => boolean) {
        if (!ready.value || saving.value) return;
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const token = revision;
        const threadId = options.threadId();
        const draftId = options.draftId?.();
        const current = () => token === revision && db === getDb() && generation === getWorkspaceGeneration()
            && options.threadId() === threadId && options.draftId?.() === draftId;
        saving.value = true;
        error.value = '';
        try {
            const next = await updateChatToolPreferences(db, { threadId, draftId, isValid: current }, base =>
                applyTo?.(base) === false ? undefined
                    : {
                        enabled: patch.enabled ?? base.enabled,
                        connectorsEnabled: patch.connectorsEnabled ?? base.connectorsEnabled,
                        tools: { ...base.tools, ...patch.tools },
                        automaticConnectorGrants: base.automaticConnectorGrants?.filter(key => !Object.hasOwn(patch.tools ?? {}, key)),
                    });
            if (current()) preferences.value = next;
        } catch {
            if (current()) error.value = 'Couldn’t save this change. Try again.';
        } finally {
            if (current()) saving.value = false;
        }
    }
    onScopeDispose(() => { revision++; subscription?.unsubscribe(); unsubscribe(); stop(); });
    return {
        preferences: computed(() => preferences.value), ready, saving, error,
        setEnabled: (enabled: boolean) => update({ enabled }),
        setConnectorsEnabled: (connectorsEnabled: boolean) => update({ connectorsEnabled }),
        setAllEnabled: (enabled: boolean) => update({ enabled, connectorsEnabled: enabled }),
        setTools: (tools: Record<string, boolean>, applyTo?: (preferences: ChatToolPreferences) => boolean) => update({ tools }, applyTo),
    };
}
