import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick, ref } from 'vue';
import { shallowMount, type VueWrapper } from '@vue/test-utils';
import Dexie from 'dexie';
import { setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { createDocumentRevision } from '~/db/document-revisions';

vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
import DocumentHistoryPanel from '../DocumentHistoryPanel.vue';

const Button = defineComponent({
    props: ['label'], emits: ['click'],
    template: '<button @click="$emit(\'click\')">{{ label }}<slot /></button>',
});
const Modal = defineComponent({
    props: ['open'],
    template: '<section v-if="open"><slot /><slot name="footer" /></section>',
});
let wrapper: VueWrapper | undefined;
const workspaces: Array<{ id: string; name: string }> = [];

afterEach(async () => {
    wrapper?.unmount(); wrapper = undefined;
    setActiveWorkspaceDb(null);
    for (const { id, name } of workspaces.splice(0)) {
        evictWorkspaceDb(id);
        await Dexie.delete(name);
    }
    vi.unstubAllGlobals();
});

describe('mounted checkpoint history workspace isolation', () => {
    it('refreshes externally saved versions in an open read-only history panel', async () => {
        vi.stubGlobal('CompressionStream', undefined);
        const id = `history-readonly-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        await createDocumentRevision({ documentId: 'history-document', title: 'Preserved', source: 'manual',
            content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Earlier content' }] }] } });
        wrapper = shallowMount(DocumentHistoryPanel, {
            props: { documentId: 'history-document', readOnly: true, createCheckpoint: vi.fn(async () => {}) },
            global: { directives: { theme: () => {} }, stubs: { UButton: Button, UBadge: true, AppModal: Modal }, renderStubDefaultSlot: true },
        });
        await vi.waitFor(() => expect(wrapper!.findAll('.revision-item')).toHaveLength(1));
        expect(wrapper.text()).not.toContain('Save version');
        await wrapper.get('.revision-item').trigger('click');
        expect(wrapper.get('.preview-body').text()).toContain('Earlier content');
        expect(wrapper.get('.preview-actions').text()).toContain('Cancel');
        expect(wrapper.get('.preview-actions').text()).not.toContain('Restore this version');
        expect(wrapper.emitted('restore')).toBeUndefined();
        await createDocumentRevision({ documentId: 'history-document', title: 'New version', source: 'auto',
            content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'New automatic checkpoint' }] }] } }, db);
        await vi.waitFor(() => expect(wrapper!.findAll('.revision-item')).toHaveLength(2));
        expect(wrapper.get('.preview-body').text()).toContain('Earlier content');
    });
    it('keeps a failed restore visible in its preview through a live refresh and retries that version', async () => {
        vi.stubGlobal('CompressionStream', undefined);
        const id = `history-restore-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const save = (title: string) => createDocumentRevision({
            documentId: 'history-document', title, source: 'manual',
            content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: title }] }] },
        }, db);
        await save('First revision');
        const restore = vi.fn(async () => {}).mockRejectedValueOnce(new Error('Storage is busy'));
        wrapper = shallowMount(DocumentHistoryPanel, {
            props: { documentId: 'history-document', restoreRevision: restore },
            global: { directives: { theme: () => {} }, stubs: { UButton: Button, UBadge: true, AppModal: Modal }, renderStubDefaultSlot: true },
        });
        await vi.waitFor(() => expect(wrapper!.findAll('.revision-item')).toHaveLength(1));
        await wrapper.get('.revision-item').trigger('click');
        await wrapper.get('.preview-actions button:last-child').trigger('click');
        await vi.waitFor(() => expect(restore).toHaveBeenCalledOnce());
        await nextTick();
        expect(wrapper.get('section').text()).toContain('could not be restored');
        expect(wrapper.text()).not.toContain('Retry history');
        await save('New revision');
        await vi.waitFor(() => expect(wrapper!.findAll('.revision-item')).toHaveLength(2));
        expect(wrapper.get('section [role="alert"]').text()).toContain('could not be restored');
        const retry = wrapper.get('.preview-actions button:last-child');
        expect(retry.text()).toBe('Retry restore');
        await retry.trigger('click');
        await vi.waitFor(() => expect(wrapper!.find('section').exists()).toBe(false));
        expect(restore).toHaveBeenCalledTimes(2);
        expect(restore.mock.calls[1]).toEqual(restore.mock.calls[0]);
        expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });

    it('retries a failed manual save without offering to reload the history list', async () => {
        const id = `history-save-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(id);
        workspaces.push({ id, name: db.name });
        const checkpoint = vi.fn(async (_retry?: boolean) => {}).mockRejectedValueOnce(new Error('Storage is busy'));
        wrapper = shallowMount(DocumentHistoryPanel, {
            props: { documentId: 'history-document', createCheckpoint: checkpoint },
            global: { directives: { theme: () => {} }, stubs: { UButton: Button, UBadge: true, AppModal: Modal }, renderStubDefaultSlot: true },
        });
        await vi.waitFor(() => expect(wrapper!.find('.empty-state').exists()).toBe(true));
        await wrapper.get('.checkpoint-button').trigger('click');
        await nextTick();
        expect(wrapper.text()).not.toContain('Retry history');
        expect(wrapper.get('[role="alert"]').text()).toContain('could not be saved');
        expect(wrapper.get('.checkpoint-button').text()).toBe('Retry save');
        await wrapper.get('.checkpoint-button').trigger('click');
        await nextTick();
        expect(checkpoint).toHaveBeenCalledTimes(2);
        expect(checkpoint.mock.calls).toEqual([[false], [true]]);
        expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });

    it('clears an A preview and reloads B history in a retained same-ID panel', async () => {
        // Real identity codec for the test DOM's Blob implementation.
        vi.stubGlobal('CompressionStream', undefined);
        const idA = `history-a-${crypto.randomUUID()}`;
        const idB = `history-b-${crypto.randomUUID()}`;
        for (const [id, title, text] of [
            [idA, 'A private checkpoint', 'A private checkpoint body'],
            [idB, 'B owner checkpoint', 'B owner checkpoint body'],
        ] as const) {
            const db = setActiveWorkspaceDb(id);
            workspaces.push({ id, name: db.name });
            await createDocumentRevision({
                documentId: 'copied-document', title, source: 'manual',
                content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
            });
        }
        setActiveWorkspaceDb(idA);
        wrapper = shallowMount(DocumentHistoryPanel, {
            props: { documentId: 'copied-document', createCheckpoint: async () => {} },
            global: { directives: { theme: () => {} }, stubs: { UButton: Button, UBadge: true }, renderStubDefaultSlot: true },
        });
        await vi.waitFor(() => expect(wrapper!.findAll('.revision-item')).toHaveLength(1));
        await wrapper.get('.revision-item').trigger('click');
        expect(wrapper.get('.preview-body').text()).toContain('A private checkpoint body');
        setActiveWorkspaceDb(idB);
        await nextTick();
        expect(wrapper.find('.preview-body').exists()).toBe(false);
        await vi.waitFor(() => expect(wrapper!.findAll('.revision-item')).toHaveLength(1));
        await wrapper.get('.revision-item').trigger('click');
        expect(wrapper.get('.preview-body').text()).toContain('B owner checkpoint body');
        expect(wrapper.text()).not.toContain('A private checkpoint body');
    });
});
