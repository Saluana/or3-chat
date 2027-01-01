import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, ref, nextTick } from 'vue';
import { shallowMount, flushPromises, type VueWrapper } from '@vue/test-utils';
import type { Editor } from '@tiptap/vue-3';
import { setActiveWorkspaceDb, evictWorkspaceDb, type Or3DB } from '~/db/client';
import { createDocumentInDb } from '~/db/documents';
import * as documents from '~/db/documents';
import { flush, setDocumentContent, useDocumentState } from '~/composables/documents/useDocumentsStore';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import DocumentEditorRoot from '~/components/documents/DocumentEditorRoot.vue';
import DocumentInspector from '~/components/documents/DocumentInspector.vue';
import { getActiveDocumentEditorSession } from '~/composables/documents/useDocumentEditorSessions';
import ToolbarButton from '~/components/documents/ToolbarButton.vue';

const controls = vi.hoisted(() => ({ checkpoint: vi.fn(), status: undefined as any, pending: undefined as unknown as import('vue').Ref<number> }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('~/composables/core/useResponsiveState', () => ({ useResponsiveState: () => ({ isMobile: ref(false), hydrated: ref(true) }) }));
vi.mock('~/db/document-revisions', () => ({ createDocumentRevision: controls.checkpoint }));
vi.mock('~/composables/documents/useDocumentAiAgent', () => ({ useDocumentAiAgent: () => ({
    status: controls.status = ref('idle'), error: ref(''), tokenEstimate: ref(0), proposal: ref(null),
    stale: ref(false), accepting: ref(false), agentStatus: ref(''), pendingHunkCount: controls.pending = ref(0), focusedHunkId: ref(null),
    reset() {}, abort() {}, syncScopeHighlight() {},
}) }));

const Title = defineComponent({ props: ['modelValue'], emits: ['update:model-value'], template: '<textarea :value="modelValue" @input="$emit(\'update:model-value\', $event.target.value)" />' });
const Button = defineComponent({ props: ['label'], emits: ['click'], template: '<button @click="$emit(\'click\')">{{ label }}<slot /></button>' });
const content = (text: string) => ({ type: 'doc' as const, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
let wrapper: VueWrapper;
let db: Or3DB;
let workspace: string;
let id: string;
let editor: Editor;

async function mountEditor(raw?: string) {
    controls.checkpoint.mockReset().mockResolvedValue(null);
    workspace = `editor-ui-audit-${crypto.randomUUID()}`;
    db = setActiveWorkspaceDb(workspace);
    await db.open();
    const hooks = createTypedHookEngine(createHookEngine());
    setHookEngine(hooks);
    hooks.addAction('editor.created:action:after', payload => { editor = payload.editor as Editor; });
    id = (await createDocumentInDb(db, { title: 'Current title', content: content('Current saved body') })).id;
    if (raw !== undefined) await db.posts.update(id, { content: raw });
    wrapper = shallowMount(DocumentEditorRoot, { props: { documentId: id, paneId: 'audit-pane', tabId: 'audit-tab' },
        global: { directives: { theme: () => {} }, stubs: { UButton: Button, UTextarea: Title, USelect: true, UDropdownMenu: true, UFormField: true, USwitch: true } } });
    await vi.waitFor(() => expect(wrapper.emitted('ready')).toEqual([[id]]));
    if (raw === undefined) await vi.waitFor(() => expect(editor.isEditable).toBe(true));
}
afterEach(async () => {
    vi.useRealTimers();
    wrapper?.unmount();
    await flushPromises();
    if (db) { await flush(id, db); setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name); }
    setHookEngine(null);
    vi.restoreAllMocks();
});

it('retries the original manual checkpoint after both title and body change', async () => {
    await mountEditor();
    await wrapper.get('[aria-label="Outline & info"]').trigger('click');
    const checkpoint = wrapper.getComponent(DocumentInspector).props('createCheckpoint') as (retry?: boolean) => Promise<void>;
    controls.checkpoint.mockRejectedValueOnce(new Error('Storage busy'));
    await expect(checkpoint(false)).rejects.toThrow('Storage busy');
    await wrapper.get('textarea').setValue('New title');
    editor.commands.setContent(content('New body'));
    await checkpoint(true);
    expect(controls.checkpoint.mock.calls[1]![0]).toMatchObject({
        title: 'Current title', content: content('Current saved body'), source: 'manual',
    });
    expect(editor.getText()).toBe('New body');
    await checkpoint(false);
    expect(controls.checkpoint.mock.calls[2]![0]).toMatchObject({
        title: 'New title', content: content('New body'), source: 'manual',
    });
});

it('preserves intervening typing while history restore prepares its checkpoint', async () => {
    await mountEditor();
    let resume!: () => void;
    controls.checkpoint.mockReturnValueOnce(new Promise<void>(resolve => { resume = resolve; }));
    await wrapper.get('[aria-label="Outline & info"]').trigger('click');
    wrapper.getComponent(DocumentInspector).vm.$emit('restore', {
        manifest: { documentId: id, revisionId: 'old-version' }, snapshot: { title: 'Historical title', content: content('Historical body') },
    });
    await vi.waitFor(() => expect(controls.checkpoint).toHaveBeenCalledTimes(1));
    expect(editor.isEditable).toBe(false);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.commands.insertContent(' NEW TYPING WHILE RESTORING');
    resume();
    await flushPromises();
    expect(editor.getText()).toContain('NEW TYPING WHILE RESTORING');
    expect((await db.posts.get(id))?.content).not.toContain('Historical body');
    expect(JSON.stringify(controls.checkpoint.mock.calls[0]![0])).not.toContain('NEW TYPING');
});

it('restores both fields when a local draft has no competing pane', async () => {
    await mountEditor();
    editor.commands.setContent(content('Local unsaved edit'), { emitUpdate: true });
    await wrapper.get('[aria-label="Outline & info"]').trigger('click');
    wrapper.getComponent(DocumentInspector).vm.$emit('restore', {
        manifest: { documentId: id, revisionId: 'old-version' }, snapshot: { title: 'Historical title', content: content('Historical body') },
    });
    await vi.waitFor(async () => {
        const row = await db.posts.get(id);
        expect(row?.title).toBe('Historical title');
        expect(row?.content).toContain('Historical body');
    });
    expect(editor.getText()).toBe('Historical body');
    expect(JSON.stringify(controls.checkpoint.mock.calls[0]![0])).toContain('Local unsaved edit');
});

it('does not turn a pane conflict into historical text and a staged historical title during restore', async () => {
    await mountEditor();
    editor.commands.setContent(content('Local unsaved edit'), { emitUpdate: true });
    let resume!: () => void;
    controls.checkpoint.mockReturnValueOnce(new Promise<void>(resolve => { resume = resolve; }));
    await wrapper.get('[aria-label="Outline & info"]').trigger('click');
    wrapper.getComponent(DocumentInspector).vm.$emit('restore', {
        manifest: { documentId: id, revisionId: 'old-version' }, snapshot: { title: 'Historical title', content: content('Historical body') },
    });
    await vi.waitFor(() => expect(controls.checkpoint).toHaveBeenCalledTimes(1));
    setDocumentContent(id, content('Peer pane edit'), db);
    await nextTick();
    resume();
    await vi.waitFor(() => expect(editor.isEditable).toBe(true));
    expect.soft(editor.getText()).toBe('Local unsaved edit');
    expect(wrapper.text()).toContain('This document changed in another tab or pane');
    await flush(id, db);
    const row = await db.posts.get(id);
    expect.soft(row?.title).toBe('Current title');
    expect(row?.content).toContain('Peer pane edit');
    const recover = () => wrapper.findAll('button').find(button => button.text() === 'Save local copy and reload')!.trigger('click');
    await recover();
    await vi.waitFor(() => expect(wrapper.text()).toContain('Your local edits were saved as'));
    expect(wrapper.text()).toContain('The original has been reloaded.');
    await vi.waitFor(() => expect(editor.getText()).toBe('Peer pane edit'));
    const copies = await db.posts.where('postType').equals('doc').and(item => item.id !== id).toArray();
    expect(copies).toHaveLength(1);
    expect(copies[0]!.content).toContain('Local unsaved edit');
});

it('warns on unload only while AI edits await review and never commits the proposal', async () => {
    await mountEditor();
    const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(unload()).toBe(true);
    controls.status.value = 'preview';
    controls.pending.value = 1;
    await nextTick();
    expect(unload()).toBe(false);
    expect((await db.posts.get(id))?.content).toContain('Current saved body');
    controls.pending.value = 0;
    controls.status.value = 'idle';
    await nextTick();
    expect(unload()).toBe(true);
});

it('refuses toolbar mutations while the AI preview has locked the editor', async () => {
    await mountEditor();
    editor.commands.setTextSelection({ from: 1, to: 8 });
    controls.status.value = 'preview';
    await nextTick();
    expect(editor.isEditable).toBe(false);
    expect(wrapper.get('[role="toolbar"]').attributes('inert')).toBeDefined();
    wrapper.findAllComponents(ToolbarButton).find(button => button.props('label')?.startsWith('Bold'))!.vm.$emit('activate');
    expect(JSON.stringify(editor.getJSON())).not.toContain('"type":"bold"');
});


it.each(['{truncated', JSON.stringify({ type: 'doc', content: [{ type: 'missingPluginNode', attrs: { original: 'preserve me' } }] })])('preserves unreadable native content and offers raw recovery and retry: %s', async raw => {
    await mountEditor(raw);
    expect(wrapper.find('.document-editor-toolbar').exists()).toBe(false);
    expect(wrapper.text()).toContain('Download original document');
    expect((await db.posts.get(id))?.content).toBe(raw);
    await db.posts.update(id, { content: JSON.stringify(content('Recovered storage read')) });
    const retry = wrapper.findAll('button').find(button => button.text() === 'Try again')!;
    await retry.trigger('click');
    await vi.waitFor(() => expect(wrapper.find('.document-editor-toolbar').exists()).toBe(true));
    expect(editor.getText()).toBe('Recovered storage read');
});

it('warns that an oversized locally saved document cannot sync without truncating it', async () => {
    await mountEditor();
    const text = 'Large local document '.repeat(16000);
    await db.posts.update(id, { content: JSON.stringify(content(text)) });
    await vi.waitFor(() => expect(wrapper.text()).toContain('too large to sync'));
    expect(wrapper.text()).toContain('Download Markdown');
    expect((await db.posts.get(id))?.content).toContain(text);
});

it('shows failed automatic history separately from body durability and retries without another edit', async () => {
    await mountEditor();
    controls.checkpoint.mockRejectedValueOnce(new Error('Synthetic checkpoint failure'));
    vi.useFakeTimers({ toNotFake: ['setImmediate', 'clearImmediate'] });
    editor.commands.insertContent(' Local edit');
    await vi.advanceTimersByTimeAsync(30000);
    await flushPromises();
    await vi.waitFor(() => expect(controls.checkpoint).toHaveBeenCalledTimes(1));
    expect(wrapper.text()).toContain('Saved version could not be created');
    editor.commands.setContent(content('Newer draft after failed checkpoint'), { emitUpdate: true });
    const retry = wrapper.findAll('button').find(button => button.text() === 'Retry saved version')!;
    await retry.trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(controls.checkpoint).toHaveBeenCalledTimes(2));
    expect(wrapper.text()).not.toContain('Saved version could not be created');
    expect(JSON.stringify(controls.checkpoint.mock.calls[1]![0].content)).toContain('Local edit');
    expect((await db.posts.get(id))?.content).toContain('Newer draft after failed checkpoint');
});

async function failRecoveryReload(kind: string) {
    await mountEditor();
    const session = getActiveDocumentEditorSession(id, 'audit-tab')!;
    editor.commands.setContent(content('Local draft'), { emitUpdate: true });
    if (kind === 'pane') setDocumentContent(id, content('Other pane'), db);
    session.captureContent();
    await db.posts.update(id, { content: JSON.stringify(content('Remote winner')), clock: 10 });
    await expect(session.ensureLocalDurability()).rejects.toThrow();
    await nextTick();
    const button = () => wrapper.findAll('button').find(button => button.text() === 'Save local copy and reload')!;
    const recover = async () => {
        await button().trigger('click');
        await vi.waitFor(() => expect(button().attributes('loading')).toBe('false'));
    };
    const get = vi.spyOn(documents, 'getDocumentInDb');
    get.mockRejectedValue(new Error('Read failed'));
    await recover();
    await vi.waitFor(() => expect(wrapper.text()).toContain('The original could not be reloaded'));
    const link = () => {
        const href = wrapper.get('a[target="_blank"]').attributes('href');
        if (!href?.startsWith('/docs/')) throw new Error('Expected a recovered document link');
        return href;
    };
    const saved = link();
    const state = useDocumentState(id, db);
    expect(editor.getText()).toBe('Local draft');
    return { get, recover, button, saved, link, state };
}

it.each(['shared', 'pane'])('keeps one linked copy through repeated reload failures for a %s draft', async kind => {
    const { get, recover, button, saved, link, state } = await failRecoveryReload(kind);
    get.mockResolvedValue(undefined);
    await recover();
    get.mockRestore();
    expect(link()).toBe(saved);
    expect(editor.getText()).toBe('Local draft');
    expect(JSON.stringify(state.pendingContent)).toContain(kind === 'pane' ? 'Other pane' : 'Local draft');
    await button().trigger('click');
    await vi.waitFor(() => expect(wrapper.text()).toContain('The original has been reloaded'));
    expect(link()).toBe(saved);
    expect(editor.getText()).toBe(kind === 'pane' ? 'Other pane' : 'Remote winner');
    expect(await db.posts.count()).toBe(2);
    expect((await db.posts.get(id))?.content).toContain('Remote winner');
});

it.each([
    ['shared', 'deleted'], ['pane', 'deleted'],
    ['shared', 'edited'], ['pane', 'edited'],
] as const)('retains the %s draft when the recovered copy was %s before retry', async (kind, change) => {
    const { get, recover, button, saved, link } = await failRecoveryReload(kind);
    get.mockRestore();
    const copyId = decodeURIComponent(saved.slice('/docs/'.length));
    if (change === 'deleted') await documents.softDeleteDocumentInDb(db, copyId);
    else await documents.updateDocumentInDb(db, copyId, { content: content('Independent edit') });

    await recover();
    expect(editor.getText()).toBe('Local draft');
    expect(wrapper.find('a[target="_blank"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('in Files');
    expect(wrapper.text()).toContain('The recovered copy changed or is unavailable');
    expect(await db.posts.count()).toBe(2);

    await button().trigger('click');
    await vi.waitFor(() => expect(wrapper.text()).toContain('The original has been reloaded'));
    expect(link()).not.toBe(saved);
    expect((await db.posts.get(decodeURIComponent(link().slice('/docs/'.length))))?.content).toContain('Local draft');
    const previous = await db.posts.get(copyId);
    if (change === 'deleted') expect(previous?.deleted).toBe(true);
    else expect(previous?.content).toContain('Independent edit');
});

it.each([
    ['shared', 'intact'], ['pane', 'intact'],
    ['shared', 'deleted'], ['pane', 'deleted'],
] as const)('keeps the %s draft when verification throws for a copy marked %s', async (kind, condition) => {
    const { get, recover, button, saved, link } = await failRecoveryReload(kind);
    get.mockRestore();
    const copyId = decodeURIComponent(saved.slice('/docs/'.length));
    if (condition === 'deleted') await documents.softDeleteDocumentInDb(db, copyId);
    const read = documents.getDocumentInDb;
    const verification = vi.spyOn(documents, 'getDocumentInDb').mockImplementation(async (origin, key) => {
        if (key === copyId) throw new Error('Verification read failed');
        return read(origin, key);
    });
    await recover();
    expect(verification).toHaveBeenCalledWith(db, copyId);
    verification.mockRestore();
    expect(wrapper.find('a[target="_blank"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('in Files');
    expect(wrapper.text()).toContain('The recovered copy could not be verified. Your draft is still retained.');
    expect(editor.getText()).toBe('Local draft');
    expect(await db.posts.count()).toBe(2);

    const originalRead = vi.spyOn(documents, 'getDocumentInDb').mockRejectedValue(new Error('Original still offline'));
    await recover();
    originalRead.mockRestore();
    expect(wrapper.find('a[target="_blank"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('The recovered copy could not be verified');
    expect(await db.posts.count()).toBe(2);

    if (condition === 'deleted') {
        await recover();
        expect(wrapper.text()).toContain('The recovered copy changed or is unavailable');
        expect(editor.getText()).toBe('Local draft');
        expect(await db.posts.count()).toBe(2);
    }
    await button().trigger('click');
    await vi.waitFor(() => expect(wrapper.text()).toContain('The original has been reloaded'));
    if (condition === 'intact') expect(link()).toBe(saved);
    else expect(link()).not.toBe(saved);
    expect(await db.posts.count()).toBe(condition === 'intact' ? 2 : 3);
});

it('recovers a stale buffer into a separate copy, preserves the remote save and resumes editing', async () => {
    await mountEditor();
    const session = getActiveDocumentEditorSession(id, 'audit-tab')!;
    editor.commands.setContent(content('My unsaved local draft'), { emitUpdate: true });
    session.captureContent();
    await db.posts.update(id, { content: JSON.stringify(content('Remote committed version')), clock: 10 });
    await expect(session.ensureLocalDurability()).rejects.toThrow();
    await nextTick();
    const recover = wrapper.findAll('button').find(button => button.text() === 'Save local copy and reload');
    expect(recover).toBeDefined();
    await recover!.trigger('click');
    await vi.waitFor(() => expect(editor.getText()).toBe('Remote committed version'));
    await vi.waitFor(() => expect(wrapper.text()).toContain('Your local edits were saved as'));
    const copies = await db.posts.where('postType').equals('doc').and(row => row.id !== id).toArray();
    expect(copies).toHaveLength(1);
    expect(copies[0]!.content).toContain('My unsaved local draft');
    expect(wrapper.get('a[target="_blank"]').attributes('href')).toBe('/docs/' + copies[0]!.id);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.commands.insertContent(' continued editing');
    await getActiveDocumentEditorSession(id, 'audit-tab')!.ensureLocalDurability();
    expect((await db.posts.get(id))?.content).toContain('Remote committed version continued editing');
});

it('discards a failed draft only after confirmation and reloads the current saved row', async () => {
    await mountEditor();
    editor.commands.setContent(content('Failed draft'), { emitUpdate: true });
    const session = getActiveDocumentEditorSession(id, 'audit-tab')!;
    session.captureContent();
    await db.posts.update(id, { title: 'Remote winner', clock: 10 });
    await expect(session.ensureLocalDurability()).rejects.toThrow();
    await nextTick();
    const discard = wrapper.findAll('button').find(button => button.text() === 'Discard local edits')!;
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    await discard.trigger('click');
    expect(editor.getText()).toBe('Failed draft');
    await discard.trigger('click');
    await vi.waitFor(() => expect(editor.getText()).toBe('Current saved body'));
    expect(wrapper.getComponent(Title).props('modelValue')).toBe('Remote winner');
    expect(wrapper.text()).not.toContain('Discard local edits');
});

it.each([
    { name: 'empty body', body: { type: 'doc', content: [] } },
    { name: 'final heading', body: { type: 'doc', content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Original heading' }] },
    ] } },
])('recovers a title-only conflict with a normalized $name', async ({ body }) => {
    await mountEditor(JSON.stringify(body));
    await vi.waitFor(() => expect(editor.isEditable).toBe(true));
    const visibleBody = editor.getJSON();
    await wrapper.get('textarea').setValue('My renamed draft');
    expect(useDocumentState(id, db).pendingContent).toBeUndefined();
    await db.posts.update(id, { title: 'Peer title', content: JSON.stringify(content('Peer edit')), clock: 10 });
    await expect(getActiveDocumentEditorSession(id, 'audit-tab')!.ensureLocalDurability()).rejects.toThrow();
    await nextTick();
    await wrapper.findAll('button').find(button => button.text() === 'Save local copy and reload')!.trigger('click');
    await vi.waitFor(() => expect(wrapper.text()).toContain('The original has been reloaded'));
    expect(editor.getText()).toBe('Peer edit');
    expect(wrapper.getComponent(Title).props('modelValue')).toBe('Peer title');
    const copies = await db.posts.where('postType').equals('doc').and(row => row.id !== id).toArray();
    expect(copies).toHaveLength(1);
    expect(copies[0]!.title).toBe('My renamed draft (recovered copy)');
    expect(JSON.parse(copies[0]!.content)).toEqual(visibleBody);
});
