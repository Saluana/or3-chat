import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { saveWidget, removeWidget, draftWidgetHtml } from '../widget-library';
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
    vi.stubGlobal('$fetch', vi.fn(async () => ({ revision: 2, canEdit: true, canUploadArtwork: true, layout: { version: 1, rows } })));
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const wrapper = mount(WorkspaceChatHomeEditor, {
        props: { open: true, availableActions: ['start-chat', 'create-document'] },
        global: { stubs: {
            GeneratedHomeWidget: true, UIcon: true, UButton: { template: '<button><slot /></button>' },
            NuxtErrorBoundary: true, UTooltip: { inheritAttrs: false, template: '<slot />' }, UDropdownMenu: true, UModal: { props: ['open'], template: '<div v-if="open"><slot name="body"/><slot name="footer"/></div>' },
            UInput: { props: ['modelValue'], emits: ['update:modelValue'], template: `<input :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" />` },
            UPopover: {
                props: ['open'], emits: ['update:open'],
                template: `<div @click.once="$emit('update:open', true)"><slot /><slot v-if="open" name="content" /></div>`,
            },
        } },
    });
    await flushPromises();
    const grid = wrapper.get('.home-grid').element;
    Object.defineProperty(grid, 'offsetWidth', { value: 708 });
    grid.getBoundingClientRect = () => new DOMRect(0, 0, 708, 300);
    return wrapper;
}
const pointer = { pointerId: 10, isPrimary: true, button: 0, clientX: 0, clientY: 0 };
const originalRow = '[data-block="a-text"]';
const draft = () => vi.mocked(writeWorkspaceHomeDraft).mock.calls.at(-1)?.[1].layout;

it('previews a full row move, supports cancel, commits only on release and restores the layout on undo', async () => {
    const wrapper = await editor();
    try {
        const grip = wrapper.get<HTMLButtonElement>('[data-row="0"] [data-move="grip"]');
        grip.element.setPointerCapture = vi.fn();
        await grip.trigger('pointerdown', pointer);
        await grip.trigger('pointermove', { ...pointer, clientY: 110 });
        expect(wrapper.find('.moving').exists()).toBe(true);
        expect(wrapper.get<HTMLElement>(originalRow).element.style.gridRow).toBe('2 / span 1');
        await grip.trigger('pointercancel', pointer);
        expect(writeWorkspaceHomeDraft).not.toHaveBeenCalled();
        await grip.trigger('pointerdown', pointer);
        await grip.trigger('pointerup', { ...pointer, clientY: 110 });
        expect(draft()?.grid?.map(t => t.y)).toEqual([1, 1, 0]);
        expect(writeWorkspaceHomeDraft).toHaveBeenCalledTimes(1);
        await wrapper.get('[aria-label="Undo layout change"]').trigger('click');
        expect(wrapper.get<HTMLElement>(originalRow).element.style.gridRow).toBe('1 / span 1');
        expect(deleteWorkspaceHomeDraft).toHaveBeenCalledTimes(1);
    } finally { wrapper.unmount(); }
});

it('changes one width and height, keeps the neighbor size and allows undo from Preview', async () => {
    const wrapper = await editor();
    try {
        await wrapper.get(originalRow + ' .tile-grip').trigger('click');
        const right = wrapper.get<HTMLButtonElement>('[data-edge="right"]');
        right.element.setPointerCapture = vi.fn();
        await right.trigger('pointerdown', pointer);
        await right.trigger('pointerup', { ...pointer, clientX: -120 });
        await wrapper.get('[data-edge="bottom"]').trigger('keydown', { key: 'ArrowDown' });
        expect(draft()?.grid?.map(t => [t.w, t.h])).toEqual([[4, 2], [6, 1], [12, 1]]);
        await wrapper.get('[aria-label="Editor view"] button:last-child').trigger('click');
        expect(wrapper.find('.grid-add').exists()).toBe(false);
        expect(wrapper.get<HTMLElement>(originalRow).element.style.gridColumn).toBe('1 / span 4');
        await wrapper.get('[aria-label="Undo layout change"]').trigger('click');
        expect(draft()?.grid?.map(t => [t.w, t.h])).toEqual([[4, 1], [6, 1], [12, 1]]);
    } finally { wrapper.unmount(); }
});

it('snaps a body drag onto an occupied cell with an explicit swap preview', async () => {
    const wrapper = await editor();
    try {
        const hit = wrapper.get<HTMLElement>('[data-block="b-text"] .tile-hit');
        hit.element.setPointerCapture = vi.fn();
        await hit.trigger('pointerdown', { ...pointer, clientX: 360 });
        await hit.trigger('pointermove', pointer);
        expect(wrapper.get('.tile-hint').text()).toBe('Swap');
        expect(writeWorkspaceHomeDraft).not.toHaveBeenCalled();
        await hit.trigger('pointerup', pointer);
        expect(draft()?.grid?.map(t => t.x)).toEqual([6, 0, 0]);
    } finally { wrapper.unmount(); }
});

it('finds shortcut aliases, and opens a draft in chat for a new design without publishing', async () => {
    const wrapper = await editor();
    try {
        await wrapper.get('.grid-add').trigger('click');
        const input = wrapper.get('[aria-label="Search widgets"]');
        for (const name of ['Start a chat', 'Start chat', 'Create a document', 'New document']) {
            await input.setValue(name);
            expect(wrapper.findAll('.home-gallery-grid button')).toHaveLength(1);
        }
        await input.setValue('lunar calendar');
        await wrapper.findAll('button').find(btn => btn.text() === 'Create widget in chat')!.trigger('click');
        await flushPromises();
        expect(wrapper.emitted('create')).toEqual([['Create a home widget for lunar calendar']]);
        expect(wrapper.emitted('published')).toBeUndefined();
        expect(writeWorkspaceHomeDraft).not.toHaveBeenCalled();
    } finally { wrapper.unmount(); }
});

it('adds a saved design to a new draft with fresh personal state and staged markup', async () => {
    const block = { kind: 'generated' as const, id: crypto.randomUUID(), assetId: crypto.randomUUID(), title: 'Morning Reset', fields: [] };
    const key = JSON.stringify(['user', 'ws']);
    const markup = '<button data-check="water">Water</button>';
    const scroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await saveWidget(key, block, markup);
    const wrapper = await editor();
    try {
        await wrapper.get('.grid-add').trigger('click');
        await vi.waitFor(() => expect(wrapper.text()).toContain('Saved widgets'));
        const saved = wrapper.findAll('.gallery-item').find(item => item.text() === block.title)!;
        await saved.trigger('click');
        await flushPromises();
        const local = vi.mocked(writeWorkspaceHomeDraft).mock.calls.at(-1)![1];
        const added = local.layout!.rows.flatMap(row => row.cells.flatMap(cell => cell.blocks)).find(item => item.kind === 'generated');
        expect(added?.id).toBeTruthy();
        expect(added?.id).not.toBe(block.id);
        expect(draftWidgetHtml(local.images[block.assetId])).toBe(markup);
        expect(local.layout?.grid?.some(t => t.id === added?.id)).toBe(true);
        expect(wrapper.emitted('published')).toBeUndefined();
    } finally {
        wrapper.unmount();
        HTMLElement.prototype.scrollIntoView = scroll;
        await removeWidget(key, block.assetId);
    }
});
