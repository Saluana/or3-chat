import Dexie from 'dexie';
import { ref } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import DocumentAiPanel from '~/components/documents/DocumentAiPanel.vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDb, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { getKvRecordByName, setKvByName } from '~/db/kv';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine, useHooks } from '~/core/hooks/useHooks';
import { DOCUMENT_AI_SETTINGS_KEY as key, useDocumentAiSettings } from '../useDocumentAiSettings';

let workspace: string;
beforeEach(() => {
    workspace = `document-settings-${crypto.randomUUID()}`;
    setActiveWorkspaceDb(workspace);
    setHookEngine(createTypedHookEngine(createHookEngine()));
});
afterEach(async () => {
    const name = getDb().name;
    setActiveWorkspaceDb(null); evictWorkspaceDb(workspace);
    await Dexie.delete(name); setHookEngine(null);
});

// A second tab/sync can change preferences after hydration, or while a save's
// hook is awaiting. Test the real durable merge/CAS boundary, not a fake KV map.
it('merges an update into the latest durable preferences', async () => {
    const api = useDocumentAiSettings();
    await api.ensureLoaded();
    await setKvByName(key, JSON.stringify({ systemInstruction: 'New instruction from another tab' }));
    await api.update({ modelId: 'chosen-model' });
    const { row } = await getKvRecordByName(key);
    expect(JSON.parse(row!.value!)).toMatchObject({ modelId: 'chosen-model', systemInstruction: 'New instruction from another tab' });
});

it('refuses to overwrite a concurrent preference write during a save hook', async () => {
    const api = useDocumentAiSettings(); await api.ensureLoaded();
    let release!: () => void; let entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    useHooks().addFilter('db.kv.upsertByName:filter:input', async row => {
        if (row.name === key && !entered) { entered = true; await gate; }
        return row;
    });
    const pending = api.update({ modelId: 'stale-model' });
    const outcome = pending.then(() => null, error => error);
    await vi.waitFor(() => expect(entered).toBe(true));
    try {
        await setKvByName(key, JSON.stringify({ modelId: 'concurrent-model' }));
        release();
        expect(await outcome).toMatchObject({ rpcCode: 'conflict' });
        const { row } = await getKvRecordByName(key);
        expect(JSON.parse(row!.value!).modelId).toBe('concurrent-model');
    } finally { release(); await outcome; }
});

vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('~/composables/core/useResponsiveState', () => ({ useResponsiveState: () => ({ isMobile: ref(false) }) }));
vi.mock('~/composables/chat/useModelStore', () => ({ useModelStore: () => ({
    catalog: ref([]), favoriteModels: ref([]), fetchModels: async () => [], loadCachedModels: async () => [], getFavoriteModels: async () => [],
}) }));

async function openQuickActions() {
    const api = useDocumentAiSettings();
    await api.ensureLoaded();
    const panel = shallowMount(DocumentAiPanel, {
        props: { documentId: 'editing', status: 'idle', resolvedReview: 0, error: '', tokenEstimate: 0,
            proposal: null, stale: false, selectionAvailable: false, selectedText: '',
            pluginActions: [], focusNonce: 0, autocompleteEnabled: false },
        global: { directives: { theme: () => {} }, stubs: {
            ChatComposerShell: { template: '<section><slot /></section>' },
            ResponsiveSettingsSurface: { template: '<div><slot name="content" /></div>' },
            UFormField: { template: '<div><slot /></div>' },
            UButton: { props: ['label'], template: '<button>{{ label }}</button>' },
            UTextarea: { props: ['modelValue'], template: '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />' },
            UIcon: true, USwitch: true, UInput: true,
        } },
    });
    const button = (label: string) => panel.findAll('button').find(item => item.text() === label)!;
    await button('Quick actions').trigger('click');
    await panel.get('[aria-label="Edit Improve writing"]').trigger('click');
    const prompt = () => panel.get('textarea[aria-label="Quick action prompt"]');
    return { api, panel, prompt, button };
}

it.each(['Remove', 'Duplicate'])('%s targets the clicked quick action after a peer inserts a row', async operation => {
    const { api, panel, prompt } = await openQuickActions();
    try {
        await prompt().setValue('Keep this custom prompt');
        const actions = api.settings.value.quickActions;
        const peer = { ...actions[0]!, id: 'peer', label: 'From another tab' };
        await setKvByName(key, JSON.stringify({ quickActions: [peer, ...actions] }));
        await panel.get('[aria-label="' + operation + ' Make concise"]').trigger('click');
        await flushPromises();
        await vi.waitFor(async () => {
            const { row } = await getKvRecordByName(key);
            const saved = JSON.parse(row!.value!) as { quickActions: { label: string; prompt: string }[] };
            const labels = saved.quickActions.map(item => item.label);
            expect(labels).toEqual(operation === 'Remove'
                ? ['From another tab', 'Improve writing', 'Summarize', 'Extract actions']
                : ['From another tab', 'Improve writing', 'Make concise', 'Make concise copy', 'Summarize', 'Extract actions']);
            expect(saved.quickActions[1]!.prompt).toBe('Keep this custom prompt');
        });
    } finally { panel.unmount(); }
});
