import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { Editor } from '@tiptap/vue-3';
import SystemPromptsModal from '../SystemPromptsModal.vue';
import PromptEditor from '../../prompts/PromptEditor.vue';

const promptState = vi.hoisted(() => ({
    prompts: [
        {
            id: 'prompt-1',
            title: 'Dungeon master',
            content: {
                type: 'doc',
                content: [
                    {
                        type: 'paragraph',
                        content: [
                            { type: 'text', text: 'Build an adventure' },
                        ],
                    },
                ],
            },
            tags: ['Roleplay', 'Writing'],
            favorite: false,
            created_at: 1,
            updated_at: 2,
            deleted: false,
        },
        {
            id: 'prompt-2',
            title: 'Reviewer',
            content: { type: 'doc', content: [] },
            tags: ['Coding'],
            favorite: true,
            created_at: 1,
            updated_at: 1,
            deleted: false,
        },
    ],
}));

const updatePrompt = vi.hoisted(() =>
    vi.fn(async (id: string, patch: Record<string, unknown>) => {
        const prompt = promptState.prompts.find((entry) => entry.id === id);
        if (!prompt) return undefined;
        Object.assign(prompt, patch);
        return structuredClone(prompt);
    })
);

vi.mock('~/db/prompts', () => ({
    listPrompts: vi.fn(async () => structuredClone(promptState.prompts)),
    PromptConflictError: class extends Error {},
    openPromptForEditing: async (id: string) => ({
        record: structuredClone(promptState.prompts.find(row => row.id === id)),
        save: (patch: Record<string, unknown>) => updatePrompt(id, patch),
    }),
    createPrompt: vi.fn(),
    softDeletePrompt: vi.fn(),
    updatePrompt,
}));

vi.mock('~/db/threads', () => ({
    getThreadSystemPrompt: vi.fn(async () => null),
    updateThreadSystemPrompt: vi.fn(),
}));

vi.mock('~/composables/core/usePanePrompt', () => ({
    clearPanePendingPrompt: vi.fn(),
    getPanePendingPrompt: vi.fn(() => null),
    setPanePendingPrompt: vi.fn(),
}));

vi.mock('~/composables/chat/useActivePrompt', () => ({
    useActivePrompt: () => ({
        activePromptId: ref(null),
        clearActivePrompt: vi.fn(),
    }),
}));

vi.mock('~/composables/chat/useDefaultPrompt', () => ({
    useDefaultPrompt: () => ({
        defaultPromptId: ref(null),
        setDefaultPrompt: vi.fn(),
        clearDefaultPrompt: vi.fn(),
    }),
}));

vi.mock('~/composables/core/useTokenizer', () => ({
    useTokenizer: () => ({
        countTokensBatch: vi.fn(async (items: Array<{ key: string }>) =>
            Object.fromEntries(items.map((item) => [item.key, 3]))
        ),
    }),
}));

vi.mock('~/composables/useThemeResolver', () => ({
    useThemeOverrides: () => ref({}),
}));

vi.mock('~/composables/useIcon', () => ({
    useIcon: (name: string) => ref(name),
}));

const stubs = {
    DialogTitle: { template: '<h2><slot /></h2>' },
    DialogDescription: { template: '<p><slot /></p>' },
    UModal: {
        props: ['open'],
        template:
            '<div class="modal-stub"><slot name="header" /><slot name="body" /></div>',
    },
    UButton: {
        inheritAttrs: false,
        emits: ['click'],
        template:
            '<button v-bind="$attrs" @click="$emit(\'click\', $event)"><slot /></button>',
    },
    UInput: {
        props: ['modelValue', 'size'],
        emits: ['update:modelValue'],
        template:
            '<input :value="modelValue" v-bind="$attrs" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    },
    USelectMenu: {
        template: '<select />',
    },
    UPopover: {
        template: '<div><slot /><slot name="content" /></div>',
    },
    UDropdownMenu: {
        template: '<div><slot /></div>',
    },
    UIcon: {
        template: '<i />',
    },
    LazyPromptsPromptEditor: {
        template: '<div class="editor-stub" />',
    },
};

describe('SystemPromptsModal', () => {
    beforeEach(() => {
        updatePrompt.mockClear();
        promptState.prompts[0]!.favorite = false;
    });

    const openEditor = () => mount(PromptEditor, {
        props: { promptId: 'prompt-1' },
        global: { stubs: { ...stubs, UTooltip: { template: '<span><slot /></span>' } } },
    });
    const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

    it('drains newer prompt edits without replacing the title or instructions from an older save', async () => {
        const wrapper = openEditor();
        try {
            await flushPromises();
            const title = wrapper.get<HTMLInputElement>('[aria-label="Prompt title"]');
            let finish!: () => void;
            updatePrompt.mockImplementationOnce(() => new Promise(resolve => {
                finish = () => resolve({ ...promptState.prompts[0]!, title: 'first' });
            })).mockResolvedValueOnce({ ...promptState.prompts[0]!, title: 'second' });
            await title.setValue('first');
            expect(unload()).toBe(false);
            await wrapper.get('[aria-label="Back to list"]').trigger('click');
            await title.setValue('second');
            const editor = wrapper.getComponent({ name: 'EditorContent' }).props('editor') as Editor;
            editor.commands.setContent('<p>new instructions</p>');
            expect(unload()).toBe(false);
            finish(); await flushPromises();
            expect(updatePrompt).toHaveBeenLastCalledWith('prompt-1', { title: 'second', content: editor.getJSON() });
            expect(editor.getText()).toBe('new instructions');
            expect(title.element.value).toBe('second');
            expect(wrapper.emitted('back')).toHaveLength(1);
            expect(unload()).toBe(true);
        } finally { wrapper.unmount(); }
    });

    it('cannot undo past the loaded prompt, into the empty editor or another prompt', async () => {
        const wrapper = openEditor();
        try {
            await flushPromises();
            const editor = wrapper.getComponent({ name: 'EditorContent' }).props('editor') as Editor;
            const first = editor.getText();
            expect(first).not.toBe('');
            editor.commands.undo();
            expect(editor.getText()).toBe(first);
            await wrapper.setProps({ promptId: 'prompt-2' });
            await flushPromises();
            expect(editor.getText()).toBe('');
            editor.commands.undo();
            expect(editor.getText()).toBe('');
            // Loading and undoing are not edits, so nothing is pending.
            expect(unload()).toBe(true);
            expect(updatePrompt).not.toHaveBeenCalled();
            editor.commands.insertContent('Typed');
            expect(unload()).toBe(false);
            editor.commands.undo();
            expect(editor.getText()).toBe('');
        } finally { wrapper.unmount(); }
    });

    it.each(['Retry', 'Discard'])('stays in the editor on failed Back until %s', async action => {
        const wrapper = openEditor();
        try {
            await flushPromises();
            updatePrompt.mockResolvedValueOnce(undefined);
            await wrapper.get('[aria-label="Prompt title"]').setValue('unsaved');
            await wrapper.get('[aria-label="Back to list"]').trigger('click');
            await flushPromises();
            expect(wrapper.emitted('back')).toBeUndefined();
            expect(unload()).toBe(false);
            expect(wrapper.get('[role="alert"]').text()).toContain('could not be saved');
            if (action === 'Retry') updatePrompt.mockResolvedValueOnce({ ...promptState.prompts[0]!, title: 'unsaved' });
            await wrapper.findAll('button').find(button => button.text() === action)!.trigger('click');
            await flushPromises();
            expect(unload()).toBe(true);
            if (action === 'Retry') expect(wrapper.emitted('saved')).toHaveLength(1);
            else expect(wrapper.emitted('back')).toHaveLength(1);
        } finally { wrapper.unmount(); }
        expect(updatePrompt).toHaveBeenCalledTimes(action === 'Retry' ? 2 : 1);
    });

    it.each(['Escape', 'close'])('keeps the prompt editor mounted when %s cannot save', async action => {
        const wrapper = mount(SystemPromptsModal, {
            props: { showModal: true, mode: 'edit', promptId: 'prompt-1' },
            global: { stubs: { ...stubs, LazyPromptsPromptEditor: PromptEditor, UTooltip: true } },
        });
        try {
            await flushPromises();
            const title = wrapper.get<HTMLInputElement>('[aria-label="Prompt title"]');
            await title.setValue('Keep this draft');
            updatePrompt.mockResolvedValueOnce(undefined);
            const leave = async () => {
                if (action === 'Escape') await title.trigger('keydown', { key: 'Escape' });
                else wrapper.getComponent({ name: 'AppModal' }).vm.$emit('update:open', false);
                await flushPromises();
            };
            await leave();
            expect(wrapper.emitted('update:showModal')).toBeUndefined();
            expect(wrapper.get('[role="alert"]').text()).toContain('could not be saved');
            expect(title.element.value).toBe('Keep this draft');
            updatePrompt.mockResolvedValueOnce({ ...promptState.prompts[0]!, title: 'Keep this draft' });
            await leave();
            if (action === 'Escape') expect(wrapper.find('[data-test="system-prompts-editor"]').exists()).toBe(false);
            else expect(wrapper.emitted('update:showModal')).toEqual([[false]]);
        } finally { wrapper.unmount(); }
    });

    it('destroys the prompt editor even when the user closes it during mount', async () => {
        const attached = vi.spyOn(Editor.prototype, 'mount');
        const open = () => mount(PromptEditor, {
            props: { promptId: 'prompt-1' },
            global: { stubs: { ...stubs, UTooltip: true } },
        });
        try {
            const first = open();
            await flushPromises();
            expect(first.get('[aria-label="System prompt instructions"]').text()).toBe('Build an adventure');
            first.unmount();
            open().unmount();
            await flushPromises();
            expect(attached.mock.contexts.length).toBeGreaterThan(0);
            expect(attached.mock.contexts.every(editor => editor instanceof Editor && editor.isDestroyed)).toBe(true);
        } finally {
            for (const editor of attached.mock.contexts) {
                if (editor instanceof Editor && !editor.isDestroyed) editor.destroy();
            }
            attached.mockRestore();
        }
    });

    it.each(['editor', 'detail'])('leaves composition Enter to the IME in the tag %s', async view => {
        const wrapper = view === 'editor' ? openEditor() : mount(SystemPromptsModal, {
            props: { showModal: true, mode: 'home', paneId: 'pane-1' }, global: { stubs },
        });
        const tags = promptState.prompts[0]!.tags;
        try {
            await flushPromises();
            if (view === 'detail') await wrapper.get('[data-test="system-prompt-row-prompt-1"]').trigger('click');
            const input = wrapper.get<HTMLInputElement>('[aria-label="Add prompt tag"]');
            await input.setValue('東京');
            for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
                const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true, ...init });
                input.element.dispatchEvent(event);
                await flushPromises();
                expect(event.defaultPrevented).toBe(false);
                expect(input.element.value).toBe('東京');
                expect(updatePrompt).not.toHaveBeenCalled();
            }
            await input.trigger('keydown', { key: 'Enter' });
            await flushPromises();
            expect(input.element.value).toBe('');
        } finally {
            wrapper.unmount();
            await flushPromises();
            promptState.prompts[0]!.tags = tags;
        }
    });

    it('renders the library with tag filters and content previews', async () => {
        const wrapper = mount(SystemPromptsModal, {
            props: { showModal: true, mode: 'home', paneId: 'pane-1' },
            global: { stubs },
        });
        await flushPromises();

        expect(wrapper.text()).toContain('Dungeon master');
        expect(wrapper.text()).toContain('Build an adventure');
        expect(wrapper.text()).toContain('Roleplay');
        expect(wrapper.text()).toContain('Favorites');
    });

    it('keeps keyboard activation of the star out of prompt detail', async () => {
        const wrapper = mount(SystemPromptsModal, {
            props: { showModal: true, mode: 'home', paneId: 'pane-1' }, global: { stubs },
        });
        await flushPromises();
        const star = wrapper.get('[data-test="system-prompt-row-prompt-1"] button[aria-label="Add to favorites"]');
        await star.trigger('keydown', { key: 'Enter' });
        expect(wrapper.get('[data-test="system-prompts-detail"]').classes()).toContain('hidden');
        const { reportError } = await import('~/utils/errors');
        vi.mocked(reportError).mockReturnValueOnce(new Error('Failed to save prompt changes.') as ReturnType<typeof reportError>);
        updatePrompt.mockRejectedValueOnce(new Error('Could not persist'));
        await star.trigger('click');
        await flushPromises();
        expect(wrapper.text()).toContain('Failed to save prompt changes.');
        wrapper.unmount();
    });

    it('drills into detail and persists favorite changes', async () => {
        const wrapper = mount(SystemPromptsModal, {
            props: { showModal: true, mode: 'home', paneId: 'pane-1' },
            global: { stubs },
        });
        await flushPromises();

        await wrapper
            .get('[data-test="system-prompt-row-prompt-1"]')
            .trigger('click');
        await wrapper
            .get('button[aria-label="Add to favorites"]')
            .trigger('click');
        await flushPromises();

        expect(wrapper.get('[data-test="system-prompts-detail"]').text()).toContain(
            'Prompt preview'
        );
        expect(updatePrompt).toHaveBeenCalledWith('prompt-1', {
            favorite: true,
        });
    });
});
