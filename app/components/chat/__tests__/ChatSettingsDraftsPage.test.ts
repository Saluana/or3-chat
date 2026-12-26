import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import ChatSettingsDraftsPage from '../ChatSettingsDraftsPage.vue';

const revision = ref(0);
const row = { id: 'original', sequence: 1, updated_at: 1,
    draft: { text: '', attachments: [], largeTextBlocks: [{ id: 'a', text: 'Pasted text' }] } };
vi.mock('~/db/client', () => ({ subscribeActiveWorkspaceDb: () => () => {} }));
vi.mock('~/composables/core/useWorkspaceTabDrafts', () => ({
    useWorkspaceTabDrafts: () => ({
        scope: () => ({ key: 'current' }),
        versionsRevision: revision,
        listVersions: async () => [structuredClone(row)],
        isComposerVersion: () => false,
    }),
}));

it('keeps confirmation across unrelated saves but resets it when the displayed copy changes', async () => {
    const view = mount(ChatSettingsDraftsPage, {
        global: { stubs: { UButton: { template: '<button><slot /></button>' } } },
    });
    await flushPromises();
    expect(view.get('summary').text()).toContain('Pasted text');
    await view.get('button').trigger('click');
    revision.value++;
    await flushPromises();
    expect(view.text()).toContain('Confirm discard');
    row.sequence++;
    row.draft.text = 'Revised';
    revision.value++;
    await flushPromises();
    expect(view.text()).not.toContain('Confirm discard');
    expect(view.get('summary').text()).toContain('Revised');
    view.unmount();
});
