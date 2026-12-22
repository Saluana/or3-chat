import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { mount } from '@vue/test-utils';
import { EditorContent } from '@tiptap/vue-3';
import DocumentAiPromptEditor from '../DocumentAiPromptEditor.vue';

vi.mock('~/composables/core/useResponsiveState', () => ({ useResponsiveState: () => ({ isMobile: ref(false) }) }));

function promptEditor(modelValue: string) {
    const wrapper = mount(DocumentAiPromptEditor, {
        props: { modelValue, documentId: 'first', placeholder: '', savedActions: [], pluginActions: [] },
        global: { directives: { theme: () => {} } },
    });
    return { wrapper, editor: () => wrapper.getComponent(EditorContent).props('editor')! };
}

it('keeps undo inside the prompt of the open document', async () => {
    const { wrapper, editor } = promptEditor('Shorten the intro');
    await vi.waitFor(() => expect(editor().getText()).toBe('Shorten the intro'));
    await wrapper.setProps({ documentId: 'second', modelValue: 'Add a table' });
    expect(editor().getText()).toBe('Add a table');
    editor().commands.undo();
    expect(editor().getText()).toBe('Add a table');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    wrapper.unmount();
});

it('has no formatting the plain-text request would discard', async () => {
    const { wrapper, editor } = promptEditor('');
    await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
    expect(Object.keys(editor().schema.marks)).toEqual([]);
    wrapper.unmount();
});
