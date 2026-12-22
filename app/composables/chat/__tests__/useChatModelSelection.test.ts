import Dexie from 'dexie';
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenRouterModel } from '~~/shared/openrouter/types';
import { getDb } from '~/db/client';
import { setKvByName } from '~/db/kv';
import { emptyWorkspaceModels } from '~~/shared/ai/workspace-models';
import { useChatModelSelection } from '../useChatModelSelection';
import { useModelStore } from '../useModelStore';

const modelStore = vi.hoisted(() => ({
    catalog: undefined as ReturnType<typeof ref<OpenRouterModel[]>> | undefined,
    favoriteModels: undefined as
        | ReturnType<typeof ref<OpenRouterModel[]>>
        | undefined,
    policy: undefined as Ref<ReturnType<typeof emptyWorkspaceModels>> | undefined,
    stored: undefined as Ref<string | null | undefined> | undefined,
    fixedId: null as string | null,
    fetchModels: vi.fn(),
    getFavoriteModels: vi.fn(),
}));

vi.mock('../useModelStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../useModelStore')>();
    return {
        useModelStore: () => ({
            ...actual.useModelStore(),
            fetchModels: modelStore.fetchModels,
            getFavoriteModels: modelStore.getFavoriteModels,
        }),
    };
});

vi.mock('../useWorkspaceModels', () => ({ useWorkspaceModels: () => ({ policy: modelStore.policy, load: async () => {} }) }));

vi.mock('../useAiSettings', () => ({
    useAiSettings: () => ({
        settings: ref({
            defaultModelMode: modelStore.fixedId ? 'fixed' : 'lastSelected',
            fixedModelId: modelStore.fixedId,
        }),
    }),
}));

vi.mock('@vueuse/core', () => ({
    useLocalStorage: (_key: string, defaultValue: string) => modelStore.stored ?? ref(defaultValue),
}));

// Real KV writes need the hook engine; the hooks themselves are not under test here.
vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => ({
        applyFilters: async (_name: string, value: unknown) => value,
        doAction: async () => {},
    }),
}));

function model(
    overrides: Partial<OpenRouterModel> & Pick<OpenRouterModel, 'id'>
): OpenRouterModel {
    return {
        name: overrides.id,
        ...overrides,
    };
}

function mountModelSelection(onChange = vi.fn(), isConnected?: (id: string) => boolean) {
    let selection!: ReturnType<typeof useChatModelSelection>;
    const wrapper = mount(
        defineComponent({
            setup() {
                selection = useChatModelSelection({
                    threadId: () => undefined,
                    isConnected,
                    onChange,
                });
                return () => h('div');
            },
        })
    );
    return { selection, wrapper };
}

beforeEach(() => {
    modelStore.stored = undefined;
    modelStore.fixedId = null;
    modelStore.policy = ref(emptyWorkspaceModels());
    const store = useModelStore();
    store.platformStatus.value = {};
    modelStore.catalog = store.catalog;
    modelStore.favoriteModels = store.favoriteModels;
    modelStore.catalog.value = [];
    modelStore.favoriteModels.value = [];
    modelStore.fetchModels.mockReset().mockResolvedValue([]);
    modelStore.getFavoriteModels.mockReset().mockResolvedValue([]);
});

describe('useChatModelSelection', () => {
    it.each([null, undefined])('uses the default model when saved selection is %s', async value => {
        modelStore.stored = ref(value);
        const { selection, wrapper } = mountModelSelection();
        await selection.useInheritedModel();
        expect(selection.selectedModel.value).toBe('~openai/gpt-luna-latest');
        wrapper.unmount();
    });

    it('propagates the effective route and variant-only changes without synthetic thinking suffixes', async () => {
        const onChange = vi.fn();
        const { selection, wrapper } = mountModelSelection(onChange);
        await flushPromises();
        selection.selectedModel.value = 'provider/model:thinking';
        selection.modelVariant.value = 'nitro';
        await nextTick();
        expect(onChange).toHaveBeenLastCalledWith('provider/model:nitro');
        selection.modelVariant.value = 'floor';
        await nextTick();
        expect(onChange).toHaveBeenLastCalledWith('provider/model:floor');
        expect(selection.selectedModel.value).toBe('provider/model:thinking');
        wrapper.unmount();
    });

    it('skips non-chat models when replacing a hidden default', async () => {
        modelStore.policy!.value.hidden = ['~openai/gpt-luna-latest'];
        modelStore.catalog!.value = [
            model({ id: 'fixture/embedding', architecture: { output_modalities: ['embeddings'] } }),
            model({ id: 'fixture/chat', architecture: { output_modalities: ['text'] } }),
        ];
        const { selection, wrapper } = mountModelSelection();
        await selection.useInheritedModel();
        await flushPromises();
        expect(selection.selectedModel.value).toBe('fixture/chat');
        wrapper.unmount();
    });

    it('resolves a curated default against connected routes and new company models', async () => {
        modelStore.policy!.value = { hidden: [], defaultModel: '@openai/unavailable', pinned: [],
            selection: { platforms: ['openai'], makers: ['anthropic'], models: ['google/chosen'] } };
        modelStore.catalog!.value = [
            model({ id: 'google/another' }), model({ id: 'anthropic/new-release' }), model({ id: '@openai/unavailable' }),
        ];
        const { selection, wrapper } = mountModelSelection(vi.fn(), id => !id.startsWith('@openai/'));
        await selection.useInheritedModel();
        expect(selection.selectedModel.value).toBe('anthropic/new-release');
        modelStore.catalog!.value = [model({ id: 'google/another' })];
        await nextTick();
        expect(selection.selectedModel.value).toBe('');
        wrapper.unmount();
    });

    it('keeps a fixed preference while its platform loads, then honors an available last selection', async () => {
        modelStore.fixedId = 'provider/unavailable';
        modelStore.stored = ref('provider/last');
        modelStore.catalog!.value = [model({ id: 'provider/last' })];
        const { selection, wrapper } = mountModelSelection();
        try {
            await selection.useInheritedModel();
            expect(selection.selectedModel.value).toBe('provider/unavailable');
            useModelStore().platformStatus.value = { openrouter: 'ready' };
            await nextTick();
            expect(selection.selectedModel.value).toBe('provider/last');
        } finally { wrapper.unmount(); }
    });

    it('keeps a curated pin ahead of unrelated models if the fixed model cannot connect', async () => {
        modelStore.fixedId = '@openai/disconnected';
        modelStore.policy!.value = { hidden: [], defaultModel: null, pinned: ['provider/pin'],
            selection: { platforms: ['openai', 'openrouter'], makers: [], models: [] } };
        modelStore.catalog!.value = [model({ id: 'provider/other' }), model({ id: 'provider/pin' }), model({ id: '@openai/disconnected' })];
        const { selection, wrapper } = mountModelSelection(vi.fn(), id => !id.startsWith('@openai/'));
        try {
            await selection.useInheritedModel();
            expect(selection.selectedModel.value).toBe('provider/pin');
        } finally { wrapper.unmount(); }
    });

    it('hydrates the model catalog so capability metadata is available', async () => {
        mountModelSelection();
        await flushPromises();

        expect(modelStore.fetchModels).toHaveBeenCalledOnce();
        expect(modelStore.getFavoriteModels).toHaveBeenCalledOnce();
    });

    it('recognizes reasoning models without an explicit effort list', async () => {
        modelStore.favoriteModels!.value = [
            model({
                id: '~openai/gpt-luna-latest',
                reasoning: {
                    supports_max_tokens: true,
                },
            }),
        ];

        const { selection } = mountModelSelection();
        await nextTick();

        expect(selection.modelSupportsThinking.value).toBe(true);
        expect(selection.modelReasoningEfforts.value).toEqual([]);
        expect(selection.thinkingEnabled.value).toBe(true);
    });

    it('defaults to medium reasoning even when the model advertises a different default', async () => {
        modelStore.favoriteModels!.value = [
            model({
                id: '~openai/gpt-luna-latest',
                reasoning: {
                    default_effort: 'low',
                    supported_efforts: ['low', 'medium', 'high'],
                },
            }),
        ];

        const { selection } = mountModelSelection();
        await nextTick();

        expect(selection.thinkingEnabled.value).toBe(true);
        expect(selection.reasoningEffort.value).toBe('medium');
    });

    it('keeps the default enabled across a model without reasoning support', async () => {
        modelStore.favoriteModels!.value = [
            model({ id: '~openai/gpt-luna-latest' }),
            model({
                id: 'provider/reasoning-model',
                supported_parameters: ['reasoning'],
            }),
        ];

        const { selection } = mountModelSelection();
        selection.selectedModel.value = 'provider/reasoning-model';
        await nextTick();

        expect(selection.thinkingEnabled.value).toBe(true);
        expect(selection.reasoningEffort.value).toBe('medium');
    });

    it('chooses the middle supported level when medium is unavailable', async () => {
        modelStore.favoriteModels!.value = [
            model({
                id: '~openai/gpt-luna-latest',
                reasoning: {
                    default_effort: 'low',
                    supported_efforts: ['xhigh', 'low', 'high'],
                },
            }),
        ];

        const { selection } = mountModelSelection();
        await nextTick();

        expect(selection.reasoningEffort.value).toBe('high');
    });

    // Live: GPT-6 Luna sent medium; GLM (no medium) showed high, and DeepSeek,
    // Qwen and Claude then inherited high although nobody chose it.
    it('returns to the chosen effort after a model that cannot use it', async () => {
        modelStore.favoriteModels!.value = [
            model({ id: 'provider/standard', reasoning: { supported_efforts: ['low', 'medium', 'high'] } }),
            model({ id: 'provider/no-medium', reasoning: { supported_efforts: ['low', 'high', 'xhigh'] } }),
            model({ id: 'provider/wide', reasoning: { supported_efforts: ['low', 'medium', 'high', 'xhigh'] } }),
        ];
        const { selection } = mountModelSelection();
        const select = async (id: string) => { selection.selectedModel.value = id; await nextTick(); await nextTick(); };
        await select('provider/standard');
        expect(selection.reasoningEffort.value).toBe('medium');
        await select('provider/no-medium');
        expect(selection.reasoningEffort.value).toBe('high');
        await select('provider/wide');
        expect(selection.reasoningEffort.value).toBe('medium');

        selection.reasoningEffort.value = 'xhigh';
        await nextTick();
        await select('provider/standard');
        expect(selection.reasoningEffort.value).toBe('medium');
        await select('provider/wide');
        expect(selection.reasoningEffort.value).toBe('xhigh');
    });

    it.each(['catalog', 'favorite'])('uses the exact %s for reasoning even when an earlier alias supports thinking', async source => {
        const alias = model({ id: 'alias/model', canonical_slug: 'route/model', reasoning: { supports_max_tokens: true } });
        const exact = model({ id: 'route/model' });
        modelStore.catalog!.value = source === 'catalog' ? [alias, exact] : [alias];
        modelStore.favoriteModels!.value = source === 'favorite' ? [exact] : [];
        const { selection, wrapper } = mountModelSelection();
        try {
            selection.selectedModel.value = 'route/model:nitro:thinking';
            await nextTick();
            expect(selection.modelSupportsThinking.value).toBe(false);
            modelStore.catalog!.value = [exact, alias];
            await nextTick();
            expect(selection.modelSupportsThinking.value).toBe(false);
        } finally { wrapper.unmount(); }
    });

    it('matches capability metadata by canonical model slug', async () => {
        modelStore.favoriteModels!.value = [
            model({
                id: 'provider/model-versioned',
                canonical_slug: 'provider/model',
                supported_parameters: ['include_reasoning'],
            }),
        ];

        const { selection } = mountModelSelection();
        selection.selectedModel.value = 'provider/model';
        await nextTick();

        expect(selection.modelSupportsThinking.value).toBe(true);
        expect(selection.modelReasoningEfforts.value).toEqual([
            'low',
            'medium',
            'high',
        ]);
    });
});

// A composer's explicit choice survives its own new-chat send, but never a later navigation.
describe('new-chat model choice', () => {
    const db = getDb();
    const thread = (id: string, created_at: number) => ({
        id, title: id, clock: 0, created_at, updated_at: created_at, deleted: false,
        status: 'ready', forked: false, pinned: false,
    });
    // The composable records explicit choices only on the client, as in the browser.
    const client = process as unknown as { client?: boolean };
    beforeEach(async () => {
        client.client = true;
        await db.open();
        await Promise.all([db.threads.clear(), db.kv.clear()]);
    });
    afterEach(() => {
        delete client.client;
    });

    function mountWithThread() {
        const threadId = ref<string | undefined>(undefined);
        let selection!: ReturnType<typeof useChatModelSelection>;
        const wrapper = mount(
            defineComponent({
                setup() {
                    selection = useChatModelSelection({
                        threadId: () => threadId.value,
                        onChange: vi.fn(),
                    });
                    return () => h('div');
                },
            }),
        );
        return { selection, threadId, wrapper };
    }

    it('keeps the explicit model and variant chosen in a new chat after its first send', async () => {
        const { selection, threadId, wrapper } = mountWithThread();
        await flushPromises();
        selection.selectedModel.value = 'provider/explicit';
        selection.modelVariant.value = 'online';
        selection.armNewChatSelection();
        await db.threads.put(thread('fresh-chat', Math.floor(Date.now() / 1000)));
        threadId.value = 'fresh-chat';
        await flushPromises();
        expect(selection.selectedModel.value).toBe('provider/explicit');
        expect(selection.modelVariant.value).toBe('online');
        await vi.waitFor(async () => {
            const row = await db.kv.where('name').equals('chat-model:fresh-chat').first();
            expect(JSON.parse(row!.value as string)).toEqual({ model: 'provider/explicit', variant: 'online', thinking: true });
        });
        wrapper.unmount();
    });

    it('restores explicit thinking and effort, resetting both for a legacy choice', async () => {
        modelStore.favoriteModels!.value = [model({ id: 'provider/r', reasoning: {
            default_effort: 'low', supported_efforts: ['low', 'medium', 'high'],
        } })];
        await db.threads.bulkPut([thread('a', 1), thread('b', 1)]);
        for (const id of ['a', 'b']) await setKvByName('chat-model:' + id,
            JSON.stringify({ model: 'provider/r', variant: 'off' }), db, { isValid: () => true });
        const { selection, threadId, wrapper } = mountWithThread();
        threadId.value = 'a';
        await vi.waitFor(() => expect(selection.selectedModel.value).toBe('provider/r'));
        selection.reasoningEffort.value = 'high';
        selection.thinkingEnabled.value = false;
        threadId.value = 'b';
        await vi.waitFor(() => {
            expect(selection.selectedModel.value).toBe('provider/r');
            expect(selection.thinkingEnabled.value).toBe(true);
            expect(selection.reasoningEffort.value).toBe('medium');
        });
        threadId.value = 'a';
        await vi.waitFor(() => {
            expect(selection.thinkingEnabled.value).toBe(false);
            expect(selection.reasoningEffort.value).toBe('high');
        });
        wrapper.unmount();
    });

    const savedChoice = async (id: string) => {
        const row = await db.kv.where('name').equals('chat-model:' + id).first();
        return JSON.parse((row?.value as string | undefined) ?? 'null') as Record<string, unknown> | null;
    };

    it('remembers thinking without pinning the default model', async () => {
        await db.threads.put(thread('inherits', 1));
        const { selection, threadId, wrapper } = mountWithThread();
        threadId.value = 'inherits';
        await flushPromises();
        selection.thinkingEnabled.value = false;
        await vi.waitFor(async () => expect(await savedChoice('inherits')).toEqual({ thinking: false }));
        expect(selection.modelInherited.value).toBe(true);
        threadId.value = undefined;
        await vi.waitFor(() => expect(selection.thinkingEnabled.value).toBe(true));
        threadId.value = 'inherits';
        await vi.waitFor(() => expect(selection.thinkingEnabled.value).toBe(false));
        expect(selection.modelInherited.value).toBe(true);
        wrapper.unmount();
    });

    it('carries thinking into the chat its first send creates', async () => {
        const { selection, threadId, wrapper } = mountWithThread();
        await flushPromises();
        selection.thinkingEnabled.value = false;
        selection.armNewChatSelection();
        await db.threads.put(thread('quiet-chat', Math.floor(Date.now() / 1000)));
        threadId.value = 'quiet-chat';
        await vi.waitFor(async () => expect(await savedChoice('quiet-chat')).toEqual({ thinking: false }));
        expect(selection.thinkingEnabled.value).toBe(false);
        expect(selection.modelInherited.value).toBe(true);
        wrapper.unmount();
    });

    it('keeps thinking off when the chat returns to the default model', async () => {
        await setKvByName('chat-model:reset', JSON.stringify({ model: 'provider/saved', variant: 'off', thinking: false }), db, { isValid: () => true });
        await db.threads.put(thread('reset', 1));
        const { selection, threadId, wrapper } = mountWithThread();
        threadId.value = 'reset';
        await vi.waitFor(() => expect(selection.selectedModel.value).toBe('provider/saved'));
        await selection.useInheritedModel();
        await vi.waitFor(() => expect(selection.modelInherited.value).toBe(true));
        await flushPromises();
        expect(selection.thinkingEnabled.value).toBe(false);
        expect(await savedChoice('reset')).toEqual({ thinking: false });
        wrapper.unmount();
    });

    it('sends the effort picked last when it matches the first fallback', async () => {
        modelStore.favoriteModels!.value = [model({ id: 'provider/two', reasoning: {
            default_effort: 'low', supported_efforts: ['low', 'high'],
        } })];
        const { selection, threadId, wrapper } = mountWithThread();
        await flushPromises();
        selection.selectedModel.value = 'provider/two';
        await vi.waitFor(() => expect(selection.reasoningEffort.value).toBe('low'));
        selection.reasoningEffort.value = 'high';
        selection.reasoningEffort.value = 'low';
        selection.armNewChatSelection();
        await db.threads.put(thread('effort', Math.floor(Date.now() / 1000)));
        threadId.value = 'effort';
        await vi.waitFor(async () => expect(await savedChoice('effort')).toMatchObject({ reasoningEffort: 'low' }));
        wrapper.unmount();
    });

    it('does not save a new-chat choice after its composer unmounts during the thread read', async () => {
        const { selection, threadId, wrapper } = mountWithThread();
        await flushPromises();
        selection.selectedModel.value = 'provider/retired'; selection.armNewChatSelection();
        let release!: () => void; let entered = false;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const get = vi.spyOn(db.threads, 'get').mockImplementation(() => {
            entered = true;
            return Dexie.Promise.resolve(gate).then(() => thread('retired-chat', Math.floor(Date.now() / 1000)));
        });
        try {
            threadId.value = 'retired-chat';
            await vi.waitFor(() => expect(entered).toBe(true));
            wrapper.unmount(); release(); await flushPromises();
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(await db.kv.where('name').equals('chat-model:retired-chat').first()).toBeUndefined();
        } finally { release(); get.mockRestore(); wrapper.unmount(); }
    });

    it('does not apply a new-chat choice to an older chat that is opened afterwards', async () => {
        await setKvByName('chat-model:old-chat', JSON.stringify({ model: 'provider/saved', variant: 'off' }), db, { isValid: () => true });
        await db.threads.put(thread('old-chat', 1));
        const { selection, threadId, wrapper } = mountWithThread();
        await flushPromises();
        selection.selectedModel.value = 'provider/explicit';
        selection.armNewChatSelection();
        threadId.value = 'old-chat';
        await vi.waitFor(() => expect(selection.selectedModel.value).toBe('provider/saved'));
        const row = await db.kv.where('name').equals('chat-model:old-chat').first();
        expect(JSON.parse(row!.value as string)).toEqual({ model: 'provider/saved', variant: 'off' });
        wrapper.unmount();
    });
});
