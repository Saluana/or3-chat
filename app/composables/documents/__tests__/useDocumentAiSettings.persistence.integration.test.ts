import Dexie from 'dexie';
import { EditorContent } from '@tiptap/vue-3';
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

async function openQuickActions(withPromptEditor = false) {
    const api = useDocumentAiSettings();
    await api.ensureLoaded();
    const panel = shallowMount(DocumentAiPanel, {
        props: { documentId: 'editing', status: 'idle', resolvedReview: 0, error: '', tokenEstimate: 0,
            proposal: null, stale: false, selectionAvailable: false, selectedText: '',
            pluginActions: [], focusNonce: 0, autocompleteEnabled: false },
        global: { directives: { theme: () => {} }, stubs: {
            ...(withPromptEditor ? { DocumentAiPromptEditor: false, EditorContent: false } : {}),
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

it('keeps both edited quick actions and a peer rename when switching rows before Done', async () => {
    const { api, panel, prompt, button } = await openQuickActions();
    try {
        await prompt().setValue('Keep my first prompt');
        await panel.get('[aria-label="Edit Make concise"]').trigger('click');
        await prompt().setValue('Keep my second prompt');
        const actions = api.settings.value.quickActions.map(action =>
            action.id === 'shorten' ? { ...action, label: 'Peer rename' } : action);
        await setKvByName(key, JSON.stringify({ quickActions: actions }));
        await button('Done').trigger('click');
        await vi.waitFor(() => expect(panel.find('.quick-action-edit').exists()).toBe(false));
        const { row } = await getKvRecordByName(key);
        const saved = JSON.parse(row!.value!) as { quickActions: { id: string; label: string; prompt: string }[] };
        expect(saved.quickActions.slice(0, 2)).toMatchObject([
            { id: 'improve', prompt: 'Keep my first prompt' },
            { id: 'shorten', label: 'Peer rename', prompt: 'Keep my second prompt' },
        ]);
    } finally { panel.unmount(); }
});

it('does not delete a saved action when its prompt is blank while editing a second action', async () => {
    const { api, panel, prompt, button } = await openQuickActions();
    try {
        const original = api.settings.value.quickActions[0]!;
        await api.update({ quickActions: [{ ...original, prompt: 'Saved custom instructions' }, ...api.settings.value.quickActions.slice(1)] });
        await prompt().setValue('   ');
        await panel.get('[aria-label="Edit Make concise"]').trigger('click');
        await prompt().setValue('Shorten the introduction');
        await button('Done').trigger('click');
        await vi.waitFor(() => expect(panel.find('.quick-action-edit').exists()).toBe(false));
        const { row } = await getKvRecordByName(key);
        const saved = JSON.parse(row!.value!) as { quickActions: { id: string; prompt: string }[] };
        expect(saved.quickActions.slice(0, 2)).toMatchObject([
            { id: 'improve', prompt: 'Saved custom instructions' },
            { id: 'shorten', prompt: 'Shorten the introduction' },
        ]);
    } finally { panel.unmount(); }
});

it('retains both quick action drafts for retry if Done cannot persist them', async () => {
    const { panel, prompt, button } = await openQuickActions();
    const storage = await import('~/db/kv');
    const write = vi.spyOn(storage, 'setKvByName').mockRejectedValueOnce(new Error('Storage unavailable'));
    try {
        await prompt().setValue('First unsaved prompt');
        await panel.get('[aria-label="Edit Make concise"]').trigger('click');
        await prompt().setValue('Second unsaved prompt');
        await button('Done').trigger('click');
        await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
        await flushPromises();
        expect((prompt().element as HTMLTextAreaElement).value).toBe('Second unsaved prompt');
        expect(panel.text()).toContain('First unsaved prompt');
        await button('Done').trigger('click');
        await vi.waitFor(() => expect(panel.find('.quick-action-edit').exists()).toBe(false));
        const { row } = await getKvRecordByName(key);
        expect(row!.value).toContain('First unsaved prompt');
        expect(row!.value).toContain('Second unsaved prompt');
    } finally {
        write.mockRestore();
        panel.unmount();
    }
});

it('leaves the next quick action open when an earlier Done finishes', async () => {
    const { panel, prompt, button, api } = await openQuickActions();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    useHooks().addFilter('db.kv.upsertByName:filter:input', async row => {
        if (row.name === key) { entered = true; await gate; }
        return row;
    });
    try {
        await prompt().setValue('Saved first');
        await button('Done').trigger('click');
        await vi.waitFor(() => expect(entered).toBe(true));
        await panel.get('[aria-label="Edit Make concise"]').trigger('click');
        release();
        await vi.waitFor(() => expect(api.settings.value.quickActions[0]!.prompt).toBe('Saved first'));
        await flushPromises();
        expect((prompt().element as HTMLTextAreaElement).value).toBe(api.settings.value.quickActions[1]!.prompt);
    } finally {
        release();
        panel.unmount();
    }
});

it.each(['Remove', 'Duplicate'])('%s commits once in A even if its post-commit hook finishes in B', async operation => {
    const { panel, prompt } = await openQuickActions();
    const dbA = getDb();
    const second = workspace + '-second';
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let commits = 0;
    useHooks().addAction('db.kv.upsertByName:action:after', async row => {
        if (row.name === key && ++commits === 1) await gate;
    });
    try {
        await prompt().setValue('Private prompt in A');
        await panel.get('[aria-label="' + operation + ' Make concise"]').trigger('click');
        await vi.waitFor(() => expect(commits).toBe(1));
        const dbB = setActiveWorkspaceDb(second);
        const settingsB = useDocumentAiSettings();
        await settingsB.ensureLoaded();
        if (operation === 'Remove') panel.unmount();
        release();
        await flushPromises();
        // Drain any follow-up mutation enqueued by the old handler without writing B.
        await expect(settingsB.update(() => { throw new Error('queue drained'); })).rejects.toThrow('queue drained');
        expect((await getKvRecordByName(key, dbB)).row).toBeFalsy();
        expect(commits).toBe(1);
        const { row } = await getKvRecordByName(key, dbA);
        const saved = JSON.parse(row!.value!) as { quickActions: { label: string; prompt: string }[] };
        expect(saved.quickActions[0]!.prompt).toBe('Private prompt in A');
        expect(saved.quickActions.map(item => item.label)).toEqual(operation === 'Remove'
            ? ['Improve writing', 'Summarize', 'Extract actions']
            : ['Improve writing', 'Make concise', 'Make concise copy', 'Summarize', 'Extract actions']);
        if (operation === 'Duplicate') expect(panel.text()).not.toContain('Private prompt in A');
    } finally {
        release();
        if (panel.exists()) panel.unmount();
        const name = setActiveWorkspaceDb(second).name;
        setActiveWorkspaceDb(workspace);
        evictWorkspaceDb(second);
        await Dexie.delete(name);
    }
});

it.each(['Save as new', 'Discard draft'])('keeps a peer-deleted prompt until explicit %s', async choice => {
    const { api, panel, prompt, button } = await openQuickActions();
    try {
        await prompt().setValue('My unpublished instructions');
        await panel.get('[aria-label="Edit Make concise"]').trigger('click');
        await prompt().setValue('My other edit');
        const actions = api.settings.value.quickActions.filter(item => item.id !== 'improve');
        await setKvByName(key, JSON.stringify({ quickActions: actions }));
        await button('Done').trigger('click');
        await vi.waitFor(() => expect(api.settings.value.quickActions[0]?.prompt).toBe('My other edit'));
        await flushPromises();
        expect(panel.text()).toContain('My unpublished instructions');
        expect(api.settings.value.quickActions.map(item => item.id)).toEqual(actions.map(item => item.id));
        await button(choice).trigger('click');
        await vi.waitFor(() => expect(panel.find('.quick-action-recovery').exists()).toBe(false));
        const { row } = await getKvRecordByName(key);
        const saved = JSON.parse(row!.value!) as { quickActions: { id: string; prompt: string }[] };
        expect(saved.quickActions.some(item => item.id === 'improve')).toBe(false);
        expect(saved.quickActions[0]!.prompt).toBe('My other edit');
        expect(saved.quickActions).toHaveLength(actions.length + Number(choice === 'Save as new'));
        if (choice === 'Save as new') {
            expect(saved.quickActions.at(-1)).toMatchObject({
                label: 'Improve writing', prompt: 'My unpublished instructions', defaultScope: 'section',
            });
        } else {
            expect(row!.value).not.toContain('My unpublished instructions');
        }
    } finally { panel.unmount(); }
});

it.each(['online', 'offline'])('preserves the existing document AI request when choosing an action %s', async status => {
    const { api, panel } = await openQuickActions(true);
    try {
        if (status === 'offline') window.dispatchEvent(new Event('offline'));
        const prompt = panel.getComponent(EditorContent).props('editor')!;
        const action = api.settings.value.quickActions[1]!;
        prompt.commands.setContent('Keep my own instructions');
        await flushPromises();
        const row = panel.findAll('.quick-action-row').find(item => item.text().includes(action.label))!;
        await row.get('.action-buttons button').trigger('click');
        await flushPromises();
        expect(prompt.getText({ blockSeparator: '\n' })).toBe('Keep my own instructions\n' + action.prompt);
        expect(panel.emitted('submit')).toBeUndefined();
        expect(row.text()).toContain('Add to prompt');
        window.dispatchEvent(new Event('online'));
        await flushPromises();
        expect(panel.emitted('submit')).toBeUndefined();
        await panel.get('[aria-label="Send to document AI"]').trigger('click');
        expect(panel.emitted('submit')?.[0]?.[0]).toMatchObject({ prompt: 'Keep my own instructions\n' + action.prompt });
    } finally {
        panel.unmount();
        window.dispatchEvent(new Event('online'));
    }
});

it('keeps existing mention nodes when a quick action is added for review', async () => {
    const { api, panel } = await openQuickActions(true);
    try {
        const prompt = panel.getComponent(EditorContent).props('editor')!;
        const reference = { id: 'other-doc', source: 'document', label: 'Private notes' };
        prompt.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [
            { type: 'text', text: 'Compare ' }, { type: 'mention', attrs: reference },
        ] }] });
        await flushPromises();
        expect(panel.text()).toContain('Private notes');
        await panel.get('.quick-action-summary .action-buttons button').trigger('click');
        await flushPromises();
        expect(panel.emitted('submit')).toBeUndefined();
        expect(prompt.state.doc.firstChild?.child(1).toJSON()).toMatchObject({ type: 'mention', attrs: reference });
        await panel.get('[aria-label="Send to document AI"]').trigger('click');
        expect(panel.emitted('submit')?.[0]?.[0]).toMatchObject({
            references: [reference], prompt: 'Compare @Private notes\n' + api.settings.value.quickActions[1]!.prompt,
        });
    } finally { panel.unmount(); }
});

it('still submits a quick action directly from an empty online composer', async () => {
    const { api, panel, button } = await openQuickActions(true);
    try {
        await button('Use').trigger('click');
        expect(panel.emitted('submit')).toHaveLength(1);
        expect(panel.emitted('submit')?.[0]?.[0]).toMatchObject({ prompt: api.settings.value.quickActions[1]!.prompt });
    } finally { panel.unmount(); }
});
