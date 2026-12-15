import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import WorkspaceChatHomeEditor from '../WorkspaceChatHomeEditor.vue';
import { deleteWorkspaceHomeDraft, writeWorkspaceHomeDraft } from '../workspace-chat-home-drafts';

vi.mock('#imports', () => ({ useNuxtApp: () => ({ $theme: { current: ref('light') } }) }));
vi.mock('~/state/global', () => ({ isMobile: ref(false) }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: ref({ session: { role: 'owner', workspace: { id: 'ws' }, user: { id: 'user' } } }) }),
}));
vi.mock('~/composables/chat/useWorkspaceChatHomeTheme', () => ({
    useWorkspaceChatHomeTheme: () => ({ appearance: ref(null), mediaVariants: ref(), themeLayout: ref({ version: 1, rows: [] }) }),
}));
vi.mock('~/composables/plugins/useChatHomeWidgets', () => ({
    useChatHomeWidgets: () => ref([]), useChatHomeWidgetSourcesReady: () => ref(true),
}));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => ref('') }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ref({}) }));
vi.mock('../workspace-chat-home-drafts', () => ({
    readWorkspaceHomeDraft: vi.fn(async () => undefined),
    writeWorkspaceHomeDraft: vi.fn(), deleteWorkspaceHomeDraft: vi.fn(),
}));
vi.mock('~/components/ui/ResponsiveSettingsSurface.vue', () => ({ default: { template: '<div />' } }));
vi.mock('~/components/dashboard/templates/TemplateColorField.vue', () => ({ default: { template: '<div />' } }));
vi.mock('~/components/dashboard/templates/TemplateEditableText.vue', () => ({ default: { template: '<div />' } }));
vi.mock('../WorkspaceChatHomeBackdrop.vue', () => ({ default: { template: '<div />' } }));
vi.mock('../../ChatEmptyStateMedia.vue', () => ({ default: { template: '<div />' } }));
vi.mock('../../ChatEmptyStateColorMedia.vue', () => ({ default: { template: '<div />' } }));

afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

async function editor() {
    const cell = (id: string) => ({ id, span: 1, blocks: [{ id: id + '-text', kind: 'text', text: id }] });
    const rows = [
        { id: 'first', columns: 2, cells: [cell('a'), cell('b')] },
        { id: 'second', columns: 1, cells: [cell('c')] },
    ];
    vi.stubGlobal('$fetch', vi.fn(async () => ({ revision: 2, canEdit: true, layout: { version: 1, rows } })));
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const wrapper = mount(WorkspaceChatHomeEditor, {
        props: { open: true, availableActions: [] },
        global: { stubs: {
            UIcon: true, UButton: { template: '<button><slot /></button>' },
            NuxtErrorBoundary: true, UTooltip: { inheritAttrs: false, template: '<slot />' }, UDropdownMenu: true, UModal: true, UCommandPalette: true, UInput: true,
            UPopover: {
                props: ['open'], emits: ['update:open'],
                template: `<div @click.once="$emit('update:open', true)"><slot /><slot v-if="open" name="content" /></div>`,
            },
        } },
    });
    await flushPromises();
    for (const [i, row] of wrapper.findAll('[data-row-index]').entries()) {
        row.element.getBoundingClientRect = () => new DOMRect(0, i * 200, 600, 150);
    }
    for (const head of wrapper.findAll('.home-row-head')) head.element.scrollIntoView = vi.fn();
    return wrapper;
}

it('moves a whole row on pointer release, supports cancel, then restores the saved layout on undo', async () => {
    const wrapper = await editor();
    try {
        const grip = wrapper.get<HTMLButtonElement>('[data-row="0"] [data-move="grip"]');
        grip.element.setPointerCapture = vi.fn();
        const pointer = { pointerId: 10, isPrimary: true, button: 0 };
        await grip.trigger('pointerdown', pointer);
        await grip.trigger('pointermove', { ...pointer, clientY: 300 });
        expect(wrapper.find('.drop-after').exists()).toBe(true);
        await grip.trigger('pointercancel', pointer);
        expect(writeWorkspaceHomeDraft).not.toHaveBeenCalled();
        await grip.trigger('pointerdown', pointer);
        await grip.trigger('pointerup', { ...pointer, clientY: 300 });
        expect(wrapper.get('[data-row-index="0"] [data-block]').attributes('data-block')).toBe('c-text');
        expect(wrapper.findAll('[data-row-index="1"] [data-block]')).toHaveLength(2);
        expect(writeWorkspaceHomeDraft).toHaveBeenCalledTimes(1);
        await wrapper.get('[aria-label="Undo layout change"]').trigger('click');
        expect(wrapper.get('[data-row-index="0"] [data-block]').attributes('data-block')).toBe('a-text');
        expect(deleteWorkspaceHomeDraft).toHaveBeenCalledTimes(1);
    } finally { wrapper.unmount(); }
});

it('applies a wide split and alignment through the palette and preserves both in preview', async () => {
    const wrapper = await editor();
    try {
        await wrapper.get('[aria-label="Style row 1"]').trigger('click');
        const option = (label: string) => wrapper.findAll('.home-menu button').find(btn => btn.text() === label)!;
        await option('Wide right').trigger('click');
        await option('Bottom').trigger('click');
        await wrapper.get('[aria-label="Editor view"] button:last-child').trigger('click');
        expect(wrapper.find('[data-row-index]').exists()).toBe(false);
        const row = wrapper.get('.workspace-chat-home-row');
        expect(row.attributes('data-align')).toBe('end');
        expect(row.findAll('.workspace-chat-home-cell').map(c => (c.element as HTMLElement).style.gridColumn)).toEqual(['span 1', 'span 2']);
        expect(writeWorkspaceHomeDraft).toHaveBeenCalledTimes(2);
    } finally { wrapper.unmount(); }
});

it('stacks a dragged block at the edge of a different column without swapping the other block', async () => {
    const wrapper = await editor();
    try {
        const from = wrapper.get('[data-block="b-text"] .home-block-hit');
        const to = wrapper.get('[data-block="a-text"] .home-block-hit');
        to.element.getBoundingClientRect = () => new DOMRect(0, 10, 200, 100);
        const dataTransfer = { setData: vi.fn(), setDragImage: vi.fn() };
        await from.trigger('dragstart', { dataTransfer });
        await to.trigger('dragover', { dataTransfer, clientY: 15 });
        expect(wrapper.find('[data-block="a-text"] .home-drop-line').exists()).toBe(true);
        await to.trigger('drop', { dataTransfer, clientY: 15 });
        const first = wrapper.get('[data-row-index="0"] .workspace-chat-home-cell');
        expect(first.findAll('[data-block]').map(c => c.attributes('data-block'))).toEqual(['b-text', 'a-text']);
        expect(writeWorkspaceHomeDraft).toHaveBeenCalledTimes(1);
    } finally { wrapper.unmount(); }
});
