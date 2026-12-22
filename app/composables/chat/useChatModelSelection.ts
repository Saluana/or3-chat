import { DEFAULT_CHAT_MODEL } from '~~/shared/ai/chat-model';
import { LAST_MODEL_KEY, resolveChatDefault } from '~/utils/chat/default-model';
import { useWorkspaceModels } from './useWorkspaceModels';
import {
    computed,
    onBeforeUnmount,
    onMounted,
    ref,
    watch,
    type Ref,
} from 'vue';
import {
    getDb,
    getWorkspaceGeneration,
    subscribeActiveWorkspaceDb,
} from '~/db/client';
import { getKvRecordByName, setKvByName } from '~/db/kv';
import { liveQuery, type Subscription } from 'dexie';
import { resolveChatProject, projectSettingsId } from '~/db/project-workspace';
import { ProjectSettingsSchema, readPersistedProjectRecord } from '~~/shared/projects/workspace';
import { useLocalStorage } from '@vueuse/core';
import { useAiSettings } from './useAiSettings';
import { useModelStore } from './useModelStore';
import { delegatedChatModel } from '~/utils/chat/delegated-chat-runtime';
import {
    getDefaultReasoningEffort,
    getSupportedReasoningEfforts,
    modelSupportsReasoning,
    OPENROUTER_REASONING_EFFORTS,
    type OpenRouterReasoningEffort,
} from '~~/shared/openrouter/reasoning';
import {
    DEFAULT_MODEL_VARIANT,
    appendModelVariant,
    sanitizeModelVariant,
    type OpenRouterModelVariant,
} from '~~/shared/openrouter/model-variants';

import { splitOpenRouterVariant, stripLegacyThinkingSuffix as stripThinkingSuffix } from '~~/shared/openrouter/selection';

export function useChatModelSelection(options: {
    threadId: () => string | undefined;
    onChange: (modelId: string) => void;
    shouldFetchCatalog?: () => boolean;
    isConnected?: (id: string) => boolean;
}): {
    selectedModel: Ref<string>;
    modelVariant: Ref<OpenRouterModelVariant>;
    thinkingEnabled: Ref<boolean>;
    reasoningEffort: Ref<string | undefined>;
    modelReasoningEfforts: Readonly<Ref<OpenRouterReasoningEffort[]>>;
    modelDefaultReasoningEffort: Readonly<Ref<OpenRouterReasoningEffort>>;
    modelSupportsThinking: Readonly<Ref<boolean>>;
    modelInherited: Readonly<Ref<boolean>>;
    useInheritedModel: () => Promise<void>;
    restoreDraftModel: (model: string | undefined, variant: OpenRouterModelVariant) => void;
    /** Call right before a new-chat composer sends; the chat that send creates keeps an explicit choice. */
    armNewChatSelection: () => void;
    /** Switch only this chat (or its unsent draft); unlike a picker choice, other chats' default stays. */
    chooseForThisChat: (model: string) => void;
} {
    const store = useModelStore();
    const { resolveKnownModel, getFavoriteModels, fetchModels, loadCachedModels } = store;
    const { settings } = useAiSettings();
    const workspaceModels = useWorkspaceModels();
    void workspaceModels.load().catch(() => {});
    const selectedModel = ref(DEFAULT_CHAT_MODEL);
    const modelVariant = ref<OpenRouterModelVariant>(DEFAULT_MODEL_VARIANT);
    let chosenEffort: string | undefined;
    let fallbackEffort: string | undefined;
    const thinkingEnabled = ref(true);
    const reasoningEffort = ref<string>();
    const persistedModel = useLocalStorage<string | null | undefined>(LAST_MODEL_KEY, DEFAULT_CHAT_MODEL);
    const modelInherited = ref(true);
    let inheritedProjectModel: string | null = null;
    let policySubscription: Subscription | undefined;
    let applyingSelection = false;
    let persistence = Promise.resolve();

    const selectedModelMeta = computed(() => resolveKnownModel(selectedModel.value).model);
    const modelReasoningEfforts = computed(() =>
        getSupportedReasoningEfforts(selectedModelMeta.value),
    );
    const modelDefaultReasoningEffort = computed(() =>
        getDefaultReasoningEffort(selectedModelMeta.value),
    );
    const modelSupportsThinking = computed(() =>
        modelSupportsReasoning(selectedModelMeta.value),
    );

    function applySelection(
        model: string,
        variant: OpenRouterModelVariant = DEFAULT_MODEL_VARIANT,
    ) {
        applyingSelection = true;
        try {
            selectedModel.value = model;
            modelVariant.value = variant;
        } finally {
            applyingSelection = false;
        }
    }
    const chatDefault = computed(() => resolveChatDefault({
        settings: settings.value,
        policy: workspaceModels.policy.value,
        store,
        lastSelected: persistedModel.value,
        recommended: DEFAULT_CHAT_MODEL,
        isConnected: options.isConnected,
    }).id);
    const defaultVariant = () => sanitizeModelVariant(settings.value.defaultModelVariant);
    function stopPolicySubscription() {
        policySubscription?.unsubscribe();
        policySubscription = undefined;
    }
    let selectionRevision = 0;
    function restoreReasoning(thinking?: unknown, effort?: unknown) {
        applyingSelection = true;
        try {
            thinkingEnabled.value = thinking !== false;
            chosenEffort = typeof effort === 'string' && OPENROUTER_REASONING_EFFORTS.includes(effort as OpenRouterReasoningEffort) ? effort : undefined;
            updateEffort([selectedModelMeta.value, modelReasoningEfforts.value]);
        } finally { applyingSelection = false; }
    }
    const reasoningChosen = () => !thinkingEnabled.value || chosenEffort !== undefined;
    function applyChatDefault(keepReasoning = false) {
        if (!keepReasoning) restoreReasoning();
        inheritedProjectModel = null;
        modelInherited.value = true;
        applySelection(chatDefault.value, defaultVariant());
        return subscribeChatPolicy();
    }
    async function subscribeChatPolicy() {
        const revision = ++selectionRevision;
        stopPolicySubscription();
        const id = options.threadId();
        if (!id) return;
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const current = () =>
            !disposed &&
            revision === selectionRevision &&
            id === options.threadId() &&
            db === getDb() &&
            generation === getWorkspaceGeneration();
        try {
            await persistence;
            if (!current()) return;
            policySubscription = liveQuery(async () => {
                const preference = await getKvRecordByName('chat-model:' + id, db);
                const owner = await resolveChatProject(db, id);
                const row = owner ? await db.posts.get(projectSettingsId(owner)) : undefined;
                const projectModel = row && !row.deleted
                    ? readPersistedProjectRecord(ProjectSettingsSchema, row.content)?.default_model ?? null
                    : null;
                const first = await db.messages.where('[thread_id+index]').equals([id, 1]).first();
                const data = first && !first.deleted && first.role === 'assistant' && first.data && typeof first.data === 'object'
                    ? first.data as Record<string, unknown> : undefined;
                return { preference, projectModel, delegatedModel: data?.delegated_model };
            }).subscribe({ next({ preference, projectModel, delegatedModel }) {
                if (!current()) return;
                type SavedModelPreference = { model?: unknown; variant?: unknown; thinking?: unknown; reasoningEffort?: unknown };
                let saved: SavedModelPreference | null = null;
                try { if (preference.row?.value) saved = JSON.parse(preference.row.value) as SavedModelPreference | null; } catch { /* Invalid preferences inherit. */ }
                if (saved && typeof saved.model === 'string' && saved.model.trim()) {
                    modelInherited.value = false;
                    applySelection(saved.model, sanitizeModelVariant(saved.variant));
                    restoreReasoning(saved.thinking, saved.reasoningEffort);
                    return;
                }
                if (!preference.row && !preference.revision && typeof delegatedModel === 'string' && delegatedModel.trim() && delegatedModel.length <= 200) {
                    const selection = splitOpenRouterVariant(delegatedModel);
                    modelInherited.value = false;
                    applySelection(selection.model, selection.variant);
                    return;
                }
                modelInherited.value = true;
                inheritedProjectModel = projectModel;
                applySelection(projectModel ?? chatDefault.value, defaultVariant());
                restoreReasoning(saved?.thinking, saved?.reasoningEffort);
            }, error() { /* indexeddb-resilience: Invalid project policy is surfaced by request admission. */ } });
        } catch {
            /* Invalid project state is surfaced by request admission. */
        }
    }
    async function useInheritedModel() {
        const id = options.threadId();
        if (!id) { await applyChatDefault(true); return; }
        const revision = ++selectionRevision;
        const db = getDb();
        const generation = getWorkspaceGeneration();
        // Clear through the existing guarded KV writer, serialized with earlier
        // explicit choices. A later user choice must win over this reset.
        const value = reasoningChosen() ? reasoningRecord() : 'null';
        const reset = persistence.then(() => setKvByName('chat-model:' + id, value, db, {
            isValid: () => !disposed && db === getDb() && generation === getWorkspaceGeneration(),
        }));
        persistence = reset.then(() => undefined, () => undefined);
        await reset;
        if (!disposed && revision === selectionRevision && id === options.threadId()
            && db === getDb() && generation === getWorkspaceGeneration()) await applyChatDefault(true);
    }
    function chooseForThisChat(model: string) {
        selectionRevision++;
        modelInherited.value = false;
        stopPolicySubscription();
        applySelection(model, modelVariant.value);
        const id = options.threadId();
        if (id) persistChoice(id, model, modelVariant.value);
    }
    function restoreDraftModel(model: string | undefined, variant: OpenRouterModelVariant) {
        // Existing chats hydrate their durable override or project policy;
        // only unsent, pre-chat drafts own a cached model selection.
        if (options.threadId()) return;
        if (model !== undefined) {
            selectionRevision++;
            modelInherited.value = false;
            stopPolicySubscription();
        }
        applySelection(model ?? selectedModel.value, variant);
    }
    // A delegated follow-up can change the persisted model while this chat is
    // already open. Project that admitted selection into its existing composer
    // without treating it as a new global user preference.
    watch(() => delegatedChatModel(options.threadId()), model => {
        if (!model) return;
        selectionRevision++;
        modelInherited.value = false;
        stopPolicySubscription();
        const selection = splitOpenRouterVariant(model);
        applySelection(selection.model, selection.variant);
    }, { immediate: true, flush: 'sync' });
    let disposed = false;
    watch(() => options.shouldFetchCatalog?.(), (enabled) => {
        if (enabled && !disposed) void fetchModels().catch(() => undefined);
    });
    onMounted(async () => {
        const revision = selectionRevision;
        const catalogHydration = (options.shouldFetchCatalog?.() === false
            ? loadCachedModels() : fetchModels()).catch(() => undefined);
        await getFavoriteModels();
        if (!process.client || disposed) return;
        if (revision === selectionRevision) await applyChatDefault();
        await catalogHydration;
    });
    const stopWorkspace = subscribeActiveWorkspaceDb(() => {
        void applyChatDefault();
    });
    onBeforeUnmount(() => {
        disposed = true;
        stopPolicySubscription();
        stopWorkspace();
    });

    // Set only by this composer's own new-chat send that made an explicit choice.
    let newChatSentAt: number | undefined;
    function armNewChatSelection(): void {
        if (!options.threadId() && (!modelInherited.value || reasoningChosen())) newChatSentAt = Date.now();
    }
    watch(options.threadId, async (id, previous, onCleanup) => {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        let cancelled = false;
        onCleanup(() => { cancelled = true; });
        const current = () => !disposed && !cancelled && db === getDb()
            && generation === getWorkspaceGeneration() && id === options.threadId();
        const sentAt = newChatSentAt;
        newChatSentAt = undefined;
        if (id && !previous && sentAt !== undefined) {
            const thread = await db.threads.get(id);
            if (!current()) return;
            // The thread must have been created by that send, not merely opened afterwards.
            if (thread && thread.created_at * 1000 >= sentAt - 1000 && id === options.threadId()) {
                persistChoice(id, selectedModel.value, modelVariant.value);
                return;
            }
        }
        void applyChatDefault();
    });
    watch([chatDefault, defaultVariant], () => {
        if (modelInherited.value) applySelection(inheritedProjectModel ?? chatDefault.value, defaultVariant());
    });
    // The effort the user chose (medium until they choose). A model without it
    // shows a supported fallback, but the choice returns on the next model that
    // offers it instead of the fallback carrying over to later models.
    watch([thinkingEnabled, reasoningEffort], ([, effort], [previousThinking]) => {
        if (applyingSelection) return;
        if (previousThinking === thinkingEnabled.value) {
            if (effort === undefined || effort === fallbackEffort || effort === (chosenEffort ?? 'medium')) return;
            chosenEffort = effort;
            fallbackEffort = undefined;
        }
        // Reasoning is saved beside an inherited model without pinning it.
        selectionRevision++;
        stopPolicySubscription();
        const id = options.threadId();
        if (id) persistChoice(id, selectedModel.value, modelVariant.value);
    }, { flush: 'sync' });
    function updateEffort([model, efforts]: [typeof selectedModelMeta.value, typeof modelReasoningEfforts.value]) {
        fallbackEffort = undefined;
        if (!modelSupportsReasoning(model)) {
            reasoningEffort.value = undefined;
            return;
        }
        const chosen = chosenEffort ?? 'medium';
        if (efforts.includes(chosen as OpenRouterReasoningEffort)) {
            reasoningEffort.value = chosen;
            return;
        }
        const orderedEfforts = [...efforts].sort(
            (a, b) =>
                OPENROUTER_REASONING_EFFORTS.indexOf(a) -
                OPENROUTER_REASONING_EFFORTS.indexOf(b),
        );
        fallbackEffort =
            orderedEfforts[Math.floor((orderedEfforts.length - 1) / 2)] ??
            getDefaultReasoningEffort(model);
        reasoningEffort.value = fallbackEffort;
    }
    watch([selectedModelMeta, modelReasoningEfforts], updateEffort, { immediate: true });
    watch(
        [selectedModel, modelVariant],
        ([modelId, variant]) => {
            options.onChange(
                modelId ? appendModelVariant(stripThinkingSuffix(modelId), variant) : '',
            );
        },
        { immediate: true },
    );
    watch(
        [selectedModel, modelVariant],
        ([modelId, variant]) => {
            if (!process.client || applyingSelection) return;
            selectionRevision++;
            modelInherited.value = false;
            stopPolicySubscription();
            persistedModel.value = modelId;
            const id = options.threadId();
            if (id) persistChoice(id, modelId, variant);
        },
        { flush: 'sync' },
    );
    function reasoningRecord() {
        return JSON.stringify({ thinking: thinkingEnabled.value, reasoningEffort: chosenEffort });
    }
    function persistChoice(id: string, modelId: string, variant: OpenRouterModelVariant) {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const value = modelInherited.value ? reasoningRecord()
            : JSON.stringify({ model: modelId, variant, thinking: thinkingEnabled.value, reasoningEffort: chosenEffort });
        // Serialize explicit choices so an earlier asynchronous hook cannot
        // overwrite a newer choice. Navigation doesn't cancel captured intent.
        persistence = persistence
            .then(async () => {
                await setKvByName('chat-model:' + id, value, db, {
                    isValid: () =>
                        db === getDb() &&
                        generation === getWorkspaceGeneration(),
                });
            })
            .catch((error) => {
                console.warn(
                    '[chat] Model preference could not be saved',
                    error,
                );
            });
        void subscribeChatPolicy();
    }

    return {
        selectedModel,
        modelVariant,
        thinkingEnabled,
        reasoningEffort,
        modelReasoningEfforts,
        modelDefaultReasoningEffort,
        modelSupportsThinking,
        modelInherited,
        useInheritedModel,
        restoreDraftModel,
        armNewChatSelection,
        chooseForThisChat,
    };
}
