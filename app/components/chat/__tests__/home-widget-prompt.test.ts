import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import Dexie from 'dexie';
import { getDb } from '~/db/client';
import { useWorkspaceTabDrafts } from '~/composables/core/useWorkspaceTabDrafts';
import { appendHomePrompt } from '~/composables/chat/useChatInputBridge';
import ChatInputDropper from '../ChatInputDropper.vue';

vi.mock('#imports', () => ({
    useToast: () => ({ add: vi.fn(), remove: vi.fn() }),
    useRuntimeConfig: () => ({ public: { ssrAuthEnabled: false, openRouter: {}, limits: {} } }),
    useUserApiKey: () => ({ apiKey: ref('test'), connected: ref(true) }),
    useOpenRouterAuth: () => ({ startLogin: vi.fn() }),
    useComposerActions: () => ref([]),
    useModelStore: () => ({ catalog: ref([]), getFavoriteModels: async () => [] }),
    useAiSettings: () => ({ settings: ref({}) }),
    useIcon: (name: string) => ref(name),
}));
vi.mock('~/composables/chat/useAiSettings', () => ({
    useAiSettings: () => ({ settings: ref({ defaultModelVariant: 'off' }), ensureLoaded: async () => {} }),
}));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ref({}) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('#app', () => ({ useNuxtApp: () => ({ $iconRegistry: { getIcon: () => 'icon-name' } }) }));

vi.mock('~/composables/auth/useSessionContext', async importOriginal => ({
    ...(await importOriginal<typeof import('~/composables/auth/useSessionContext')>()),
    useSessionContext: () => ({ data: ref(null) }),
}));
vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => ({ doAction: vi.fn(), applyFilters: async (_name: string, value: unknown) => value }),
}));

it.each(['restored', 'failed', 'switched'])('protects a pending draft when a widget prompt is clicked (%s)', async outcome => {
    const client = process.client;
    process.client = true;
    const drafts = useWorkspaceTabDrafts();
    const tabId = crypto.randomUUID();
    const paneId = 'home-widget-pane';
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const read = vi.spyOn(getDb().file_blobs, 'get').mockImplementation(() => Dexie.Promise.resolve(wait).then(() => {
        if (outcome === 'failed') throw new Error('unreadable');
        return undefined;
    }));
    drafts.write(tabId, {
        version: 1, text: 'Existing draft', attachments: [], largeTextBlocks: [], updatedAt: Date.now(),
        attachmentRefs: [{ hash: 'held-blob', name: 'held.png', mime: 'image/png', kind: 'image' }],
    });
    const wrapper = mount(ChatInputDropper, {
        props: { loading: false, paneId, tabId },
        global: { mocks: { $theme: { activeComponents: ref({}) } } },
    });
    try {
        await vi.waitFor(() => expect(read).toHaveBeenCalled());
        const append = appendHomePrompt(paneId, tabId, 'Plan my day');
        expect(append).toBeDefined();
        if (outcome === 'switched') await wrapper.setProps({ tabId: 'other' });
        release();
        await append;
        wrapper.unmount();
        expect(drafts.read(tabId)?.text).toMatch(outcome === 'restored'
            ? /^Existing draft\s+Plan my day$/ : /^Existing draft$/);
        expect(drafts.read('other')?.text ?? '').toBe('');
    } finally {
        release();
        read.mockRestore();
        if (wrapper.exists()) wrapper.unmount();
        drafts.discard(tabId);
        drafts.discard('other');
        await drafts.flush();
        process.client = client;
    }
});
