import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, effectScope, nextTick, ref } from 'vue';

const registry = vi.hoisted(() => ({
    workspace: vi.fn((): string | null => 'workspace'),
    definitions: vi.fn((): unknown[] => []),
}));
const mocks = vi.hoisted(() => ({ projection: vi.fn(), countTokens: vi.fn(async (text: string) => text.length), db: { file_meta: { get: vi.fn() } }, generation: 1, listener: undefined as undefined | (() => void), settings: undefined as any }));
vi.mock('~/db/client', () => ({ getDb: () => mocks.db, getWorkspaceGeneration: () => mocks.generation, getActiveWorkspaceId: registry.workspace, subscribeActiveWorkspaceDb: (fn: () => void) => { mocks.listener = fn; return () => {}; } }));
vi.mock('../useAiSettings', () => ({ useAiSettings: () => ({ settings: mocks.settings, ensureLoaded: async () => {} }) }));
vi.mock('../useModelStore', () => ({ useModelStore: () => ({ catalog: ref([]), favoriteModels: ref([]), refreshModels: async () => {}, resolveContextModel: async () => ({ ok: true, modelId: 'model', metadata: { context_length: 100000 }, source: 'openrouter-cache' }) }) }));
vi.mock('../useChatToolPreferences', () => ({
    useChatToolPreferences: vi.fn(() => ({ preferences: ref({}), ready: ref(true) })),
}));
vi.mock('~/utils/chat/tool-registry-store', () => ({ useToolRegistryRead: () => ({ listTools: ref([]), getEnabledDefinitions: registry.definitions }) }));
vi.mock('~/utils/chat/tool-preferences', () => ({ readChatToolPreferences: vi.fn(async () => ({})) }));
vi.mock('~/utils/chat/compaction/history', () => ({ resolveThreadProjection: mocks.projection }));
vi.mock('~/utils/chat/transcript', () => ({ storedMessagesToCanonicalTranscript: (rows: unknown) => rows, projectTranscriptForOpenRouter: (rows: unknown) => rows }));
vi.mock('~/utils/chat/useAi-internal/messageBuild', () => ({ buildSystemPromptMessage: async ({ masterPrompt, promptSelection }: any) => ({ role: 'system', content: `${masterPrompt}:${promptSelection}` }) }));
vi.mock('~/core/auth/openrouter-build', () => ({ selectOpenRouterImageCandidates: async () => ({ selected: [], inlineImageCandidates: new Set() }) }));
vi.mock('~/utils/chat/tokens', () => ({ countTokensApprox: mocks.countTokens }));
import { useContextPreview } from '../useContextPreview';
import { useChatToolPreferences } from '../useChatToolPreferences';
import { readChatToolPreferences } from '~/utils/chat/tool-preferences';

// A cache hit must retain the same estimate as a cold build, and every history
// identity change or superseded asynchronous fill must force a fresh projection.
describe('context preview history caching', () => {
    beforeEach(() => { vi.useFakeTimers(); mocks.generation = 1; mocks.settings = ref({ masterSystemPrompt: 'system', maxContextTokens: null }); mocks.projection.mockReset().mockImplementation(async (id: string) => ({ messages: [{ role: 'user', content: `history ${id}`, data: {} }] })); });
    afterEach(() => vi.useRealTimers());

    it('shares the composer observer through draft and thread switches without rereading KV on each edit', async () => {
        vi.mocked(useChatToolPreferences).mockClear();
        vi.mocked(readChatToolPreferences).mockClear();
        const preferences = ref({ enabled: false, tools: {} });
        const thread = ref<string>();
        const draft = ref('draft-one');
        const text = ref('draft');
        const scope = effectScope();
        const settle = async () => {
            await nextTick();
            await vi.advanceTimersByTimeAsync(350);
            await vi.dynamicImportSettled();
            await vi.advanceTimersByTimeAsync(0);
        };
        try {
            const preview = scope.run(() => useContextPreview({
                threadId: thread, draftId: draft, model: 'model', text,
                toolPreferences: { preferences: computed(() => preferences.value), ready: ref(true) },
            }))!;
            await settle();
            text.value = 'edited'; await settle();
            draft.value = 'draft-two'; await settle();
            thread.value = 'saved'; await settle();
            preferences.value = { enabled: true, tools: {} };
            await nextTick();
            expect(preview.state.value.pending).toBe(true);
            await settle();
            expect(preview.state.value.admission?.ok).toBe(true);
            expect(useChatToolPreferences).not.toHaveBeenCalled();
            expect(readChatToolPreferences).not.toHaveBeenCalled();
            await preview.refresh();
            expect(readChatToolPreferences).toHaveBeenCalledWith(mocks.db, 'saved', 'draft-two');
        } finally { scope.stop(); }
    });

    it('counts only the provider tool schema for a saved local chat with routing on or off', async () => {
        const scope = effectScope();
        registry.workspace.mockReturnValue(null);
        registry.definitions.mockReturnValue([{ type: 'function', runtime: 'client',
            function: { name: 'workspace_search', description: 'Search files', parameters: { type: 'object', properties: {} } } }]);
        try {
            mocks.settings.value.experimentalToolRouting = true;
            const preview = scope.run(() => useContextPreview({ threadId: 'saved', model: 'model', text: 'draft' }))!;
            const counted = async () => {
                mocks.countTokens.mockClear();
                await preview.refresh();
                expect(preview.state.value.admission?.ok).toBe(true);
                return mocks.countTokens.mock.calls.map(([text]) => text).join(' ');
            };
            const routed = await counted();
            expect(registry.definitions).toHaveBeenCalledWith({ workspaceId: 'local', threadId: 'saved' }, expect.anything());
            expect(routed).toContain('or3_find_or_use');
            expect(routed).not.toContain('workspace_search');
            mocks.settings.value.experimentalToolRouting = false;
            await nextTick();
            const direct = await counted();
            expect(direct).toContain('workspace_search');
            expect(direct).not.toContain('or3_find_or_use');
        } finally {
            scope.stop();
            registry.workspace.mockReturnValue('workspace');
            registry.definitions.mockReturnValue([]);
        }
    });

    it('defers previews while streaming and resumes with the latest draft', async () => {
        mocks.countTokens.mockClear();
        const streaming = ref(true);
        const draft = ref('first');
        const scope = effectScope();
        try {
            const preview = scope.run(() => useContextPreview({
                threadId: 'one', model: 'model', text: draft, enabled: () => !streaming.value,
            }))!;
            draft.value = 'changed while streaming';
            await vi.advanceTimersByTimeAsync(700);
            await preview.refresh();
            expect(mocks.projection).not.toHaveBeenCalled();
            expect(preview.state.value).toEqual({ pending: false });

            streaming.value = false;
            await nextTick();
            await vi.advanceTimersByTimeAsync(349);
            expect(preview.state.value.pending).toBe(true);
            expect(mocks.projection).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            await vi.dynamicImportSettled();
            await vi.advanceTimersByTimeAsync(0);
            expect(mocks.projection).toHaveBeenCalledTimes(1);
            expect(mocks.countTokens).toHaveBeenCalledWith('changed while streaming');
            expect(preview.state.value.admission?.ok).toBe(true);

            streaming.value = true;
            await nextTick();
            expect(preview.state.value).toEqual({ pending: false });
        } finally {
            scope.stop();
        }
    });

    it('reuses draft history, invalidates keys, refreshes and expires', async () => {
        const thread = ref('one'), draft = ref('first'), revision = ref(1), prompt = ref('a');
        const scope = effectScope();
        const preview = scope.run(() => useContextPreview({ threadId: thread, model: 'model', text: draft, revision: () => [revision.value], promptSelection: prompt }))!;
        const settle = async () => { await nextTick(); await vi.advanceTimersByTimeAsync(350); await vi.dynamicImportSettled(); await vi.advanceTimersByTimeAsync(0); };
        await settle(); expect(mocks.projection).toHaveBeenCalledTimes(1);
        draft.value = 'second'; await settle(); expect(mocks.projection).toHaveBeenCalledTimes(1);
        const warm = preview.state.value.admission; expect(warm?.ok).toBe(true);
        await preview.refresh(); expect(mocks.projection).toHaveBeenCalledTimes(2); expect(preview.state.value.admission).toEqual(warm);
        revision.value++; await settle(); expect(mocks.projection).toHaveBeenCalledTimes(3);
        thread.value = 'two'; await settle(); expect(mocks.projection).toHaveBeenCalledTimes(4);
        prompt.value = 'b'; await settle(); expect(mocks.projection).toHaveBeenCalledTimes(5);
        mocks.settings.value = { ...mocks.settings.value, masterSystemPrompt: 'new' }; await settle(); expect(mocks.projection).toHaveBeenCalledTimes(6);
        mocks.generation++; mocks.listener!(); await settle(); expect(mocks.projection).toHaveBeenCalledTimes(7);
        await vi.advanceTimersByTimeAsync(5001); draft.value = 'third'; await settle(); expect(mocks.projection).toHaveBeenCalledTimes(8);
        scope.stop();
    });
    it('does not cache a superseded asynchronous projection', async () => {
        let release!: (value: unknown) => void;
        mocks.projection.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const thread = ref('one'), draft = ref('first'); const scope = effectScope();
        const preview = scope.run(() => useContextPreview({ threadId: thread, model: 'model', text: draft }))!;
        await vi.advanceTimersByTimeAsync(350); await vi.dynamicImportSettled(); thread.value = 'two'; await nextTick(); await vi.advanceTimersByTimeAsync(350);
        release({ messages: [{ role: 'user', content: 'obsolete', data: {} }] }); await Promise.resolve();
        const cold = preview.state.value.admission; expect(cold?.ok).toBe(true); draft.value = 'second'; await nextTick(); await vi.advanceTimersByTimeAsync(350);
        expect(mocks.projection).toHaveBeenCalledTimes(2); const warm = preview.state.value.admission; expect(warm).not.toEqual(cold);
        await preview.refresh(); expect(mocks.projection).toHaveBeenCalledTimes(3); expect(preview.state.value.admission).toEqual(warm);
        scope.stop();
    });
});
