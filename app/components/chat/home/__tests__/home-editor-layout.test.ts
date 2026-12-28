import { flushPromises, mount } from '@vue/test-utils';
import { ref, shallowRef } from 'vue';
import type { WorkspaceHomeBlock } from '~~/shared/workspace-chat-home/schema';
import HomeGrid from '../HomeGrid.vue';
import { afterEach, expect, it, vi } from 'vitest';
import { saveWidget, removeWidget, draftWidgetHtml } from '../widget-library';
import WorkspaceChatHomeEditor from '../WorkspaceChatHomeEditor.vue';
import { deleteWorkspaceHomeDraft, readWorkspaceHomeDraft, writeWorkspaceHomeDraft } from '../workspace-chat-home-drafts';

vi.mock('#imports', () => ({ useCookie: () => ref(null), useNuxtApp: () => ({ $theme: { current: ref('light') } }) }));
vi.mock('~/state/global', () => ({ isMobile: ref(false) }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: ref({ session: { role: 'owner', workspace: { id: 'ws' }, user: { id: 'user' } } }) }),
}));
vi.mock('~/composables/chat/useWorkspaceChatHomeTheme', () => ({
    useWorkspaceChatHomeTheme: () => ({ appearance: ref(null), mediaVariants: ref(), themeLayout: ref({ version: 1, rows: [] }) }),
}));
vi.mock('~/composables/plugins/useChatHomeWidgets', () => ({
    useChatHomeWidgets: () => shallowRef([{
        pluginId: 'or3-agents', id: 'single-agent', label: 'Single agent', available: true,
        component: {
            props: ['editing'], emits: ['agentChosen'],
            template: `<button v-if="editing" data-home-control @click="$emit('agentChosen', true)">Change agent</button>`,
        },
    }]),
    useChatHomeWidgetSourcesReady: () => ref(true), chatHomeWidgetSettings: () => ({}),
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

async function editor(shortcut?: WorkspaceHomeBlock, widgetEdit?: { blockId: string; action: 'remove' }) {
    const cell = (id: string) => ({ id, span: 1 as const, blocks: [{ id: id + '-text', kind: 'text' as const, text: id }] });
    const rows = [
        { id: 'first', columns: 2, cells: [cell('a'), cell('b')] },
        { id: 'second', columns: 1, cells: [cell('c')] },
    ];
    if (shortcut) (rows[0]!.cells[0]!.blocks as WorkspaceHomeBlock[])[0] = shortcut;
    vi.stubGlobal('$fetch', vi.fn(async () => ({ revision: 2, canEdit: true, canUploadArtwork: true, layout: { version: 1, rows } })));
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const wrapper = mount(WorkspaceChatHomeEditor, {
        props: { open: true, widgetEdit, availableActions: ['start-chat', 'create-document'] },
        global: { stubs: {
            GeneratedHomeWidget: true, UIcon: true, UButton: { template: '<button><slot /></button>' },
            NuxtErrorBoundary: { template: '<slot />' }, UTooltip: { inheritAttrs: false, template: '<slot />' }, UDropdownMenu: true, UModal: { props: ['open'], template: '<div v-if="open"><slot name="content"/><slot name="body"/><slot name="footer"/></div>' },
            UInput: { props: ['modelValue', 'size'], emits: ['update:modelValue'], template: `<input :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" />` },
            UPopover: {
                props: ['open'], emits: ['update:open'], data: () => ({ expanded: false }),
                template: `<div @click.once="expanded = true; $emit('update:open', true)"><slot /><slot v-if="open ?? expanded" name="content" /></div>`,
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

const singleAgent = { id: 'a-text', kind: 'widget', pluginId: 'or3-agents', widgetId: 'single-agent' } as const;

it('finishes an explicit personal choice without creating a draft or publishing', async () => {
    const wrapper = await editor(singleAgent);
    try {
        expect(wrapper.get<HTMLButtonElement>('[aria-label="Publish"]').element.disabled).toBe(true);
        await wrapper.get('[data-home-control]').trigger('click');
        expect(wrapper.find('[aria-label="Publish"]').exists()).toBe(false);
        expect(wrapper.get('.home-edit-status').text()).toBe('Agent saved on this device');
        await wrapper.get('[aria-label="Done"]').trigger('click');
        await flushPromises();
        expect(wrapper.emitted('update:open')).toEqual([[false]]);
        expect(wrapper.emitted('published')).toBeUndefined();
        expect(writeWorkspaceHomeDraft).not.toHaveBeenCalled();
        expect(deleteWorkspaceHomeDraft).not.toHaveBeenCalled();
        expect($fetch).toHaveBeenCalledOnce();
    } finally { wrapper.unmount(); }
});

it('switches between Done and Publish with layout history and keeps conflict protection', async () => {
    const wrapper = await editor(singleAgent);
    try {
        const choose = () => wrapper.get('[data-home-control]').trigger('click');
        const publish = () => wrapper.get<HTMLButtonElement>('[aria-label="Publish"]');
        await choose();
        await wrapper.get(originalRow + ' .tile-grip').trigger('click');
        await wrapper.get('[data-edge="bottom"]').trigger('keydown', { key: 'ArrowDown' });
        await flushPromises();
        expect(publish().element.disabled).toBe(false);
        expect(wrapper.get('.home-edit-status').text()).toBe('Draft saved on this device');
        await wrapper.get('[aria-label="Undo layout change"]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[aria-label="Done"]').text()).toBe('Done');
        await wrapper.get('[aria-label="Redo layout change"]').trigger('click');
        await choose();
        expect(publish().element.disabled).toBe(false);
        const request = vi.fn().mockRejectedValue({ statusCode: 409 });
        vi.stubGlobal('$fetch', request);
        await publish().trigger('click');
        expect(request).not.toHaveBeenCalled();
        await wrapper.get('[title="Publish start screen?"] button:last-child').trigger('click');
        await flushPromises();
        expect(request).toHaveBeenCalledOnce();
        await choose();
        expect(publish().element.disabled).toBe(true);
        expect(wrapper.get('.home-edit-status').text()).toBe('Draft out of date');
        expect(wrapper.find('[aria-label="Done"]').exists()).toBe(false);
        expect(wrapper.emitted('update:open')).toBeUndefined();
    } finally { wrapper.unmount(); }
});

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
        await flushPromises();
        expect(wrapper.get('.home-edit-status').text()).toBe('Draft saved on this device');
        await wrapper.get('[aria-label="Undo layout change"]').trigger('click');
        expect(wrapper.get<HTMLElement>(originalRow).element.style.gridRow).toBe('1 / span 1');
        expect(deleteWorkspaceHomeDraft).toHaveBeenCalledTimes(1);
        await flushPromises();
        expect(wrapper.get('.home-edit-status').text()).toBe('');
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

it('waits for composition to finish before adding the first widget', async () => {
    const wrapper = await editor();
    const scroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
        await wrapper.get('.grid-add').trigger('click');
        const input = wrapper.get('[aria-label="Search widgets"]');
        await input.setValue('Start chat');
        for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
            const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...init });
            input.element.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(false);
            expect(writeWorkspaceHomeDraft).not.toHaveBeenCalled();
        }
        await input.trigger('keydown', { key: 'Enter' });
        await flushPromises();
        expect(writeWorkspaceHomeDraft).toHaveBeenCalledOnce();
    } finally {
        wrapper.unmount();
        HTMLElement.prototype.scrollIntoView = scroll;
    }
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
        await wrapper.findAll('button').find(btn => btn.text() === 'Create widget')!.trigger('click');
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

it('ignores the iOS click after a hold or swap but handles a fresh tap', async () => {
    const grid = mount(HomeGrid, {
        props: {
            editing: true, compact: true, paneWidth: 360, visible: () => true,
            layout: { version: 1, rows: [{ id: 'row', columns: 2, cells: ['a', 'b'].map(id => ({
                id, span: 1 as const, blocks: [{ id: id + '-text', kind: 'text' as const, text: id }],
            })) }] },
        },
        global: { stubs: { UIcon: true } },
    });
    vi.useFakeTimers();
    try {
        Object.defineProperty(grid.element, 'offsetWidth', { value: 360 });
        grid.element.getBoundingClientRect = () => new DOMRect(0, 0, 360, 120);
        const hit = grid.get<HTMLElement>('[data-block="a-text"] .tile-hit');
        const neighbor = grid.get<HTMLElement>('[data-block="b-text"] .tile-hit');
        hit.element.setPointerCapture = neighbor.element.setPointerCapture = vi.fn();
        const touch = { ...pointer, pointerType: 'touch', clientX: 60, clientY: 45 };
        for (const x of [60, 185]) {
            await hit.trigger('pointerdown', touch);
            await vi.advanceTimersByTimeAsync(400);
            await hit.trigger('pointerup', { ...touch, clientX: x });
            await neighbor.trigger('click', { detail: 0 });
            expect(grid.emitted('select')).toBeUndefined();
        }
        expect(grid.emitted('pick')).toEqual([['a-text']]);
        expect(grid.emitted('arrange')).toHaveLength(1);
        await neighbor.trigger('pointerdown', touch);
        await neighbor.trigger('pointerup', touch);
        await neighbor.trigger('click');
        expect(grid.emitted('select')).toHaveLength(1);
    } finally {
        grid.unmount();
        vi.useRealTimers();
    }
});

it('crops a shortcut image, persists the preview and restores the previous icon', async () => {
    const wrapper = await editor({ id: 'a-text', kind: 'action', actionId: 'start-chat', icon: 'lucide:star' });
    const bitmap = { width: 500, height: 300, close: vi.fn() };
    const drawImage = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
    const data = 'data:image/png;base64,AAAA';
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(data);
    try {
        await wrapper.get(originalRow + ' .tile-grip').trigger('click');
        await wrapper.findAll('button').find(btn => btn.text() === 'Icon')!.trigger('click');
        const button = (label: string) => wrapper.findAll('button').find(btn => btn.text() === label)!;
        await button('Upload square image').trigger('click');
        const input = wrapper.get('input[type=file]');
        Object.defineProperty(input.element, 'files', { value: [new File(['test'], 'logo.png', { type: 'image/png' })] });
        await input.trigger('change');
        await flushPromises();
        expect(drawImage).toHaveBeenCalledWith(bitmap, 100, 0, 300, 300, 0, 0, 192, 192);
        expect(wrapper.get('.shortcut-image img').attributes('src')).toBe(data);
        expect(Object.values(vi.mocked(writeWorkspaceHomeDraft).mock.calls.at(-1)![1].images)).toEqual([data]);
        await button('Use icon').trigger('click');
        await flushPromises();
        expect(wrapper.find('.shortcut-image').exists()).toBe(false);
        expect(deleteWorkspaceHomeDraft).toHaveBeenCalledWith(JSON.stringify(['user', 'ws']), vi.mocked(writeWorkspaceHomeDraft).mock.calls.at(-1)![1]);
    } finally {
        vi.restoreAllMocks();
        wrapper.unmount();
    }
});

it('offers an explicit way out when local draft persistence keeps failing', async () => {
    const wrapper = await editor();
    vi.mocked(writeWorkspaceHomeDraft).mockRejectedValue(Error('Quota exceeded'));
    try {
        await wrapper.get(originalRow + ' .tile-grip').trigger('click');
        await wrapper.get('[data-edge="bottom"]').trigger('keydown', { key: 'ArrowDown' });
        await flushPromises();
        expect(wrapper.get('.home-edit-status').text()).toBe('Check draft storage');
        await wrapper.get('[aria-label="Close editor"]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-home-confirm]').text()).toBe('Leave without saving');
        await wrapper.get('[data-home-cancel]').trigger('click');
        await flushPromises();
        expect(wrapper.emitted('update:open')).toBeUndefined();
        await wrapper.get('[aria-label="Close editor"]').trigger('click');
        await flushPromises();
        await wrapper.get('[data-home-confirm]').trigger('click');
        await flushPromises();
        expect(wrapper.emitted('update:open')).toEqual([[false]]);
    } finally {
        vi.mocked(writeWorkspaceHomeDraft).mockReset();
        wrapper.unmount();
    }
});

it('does not repeat a widget removal when loading the other tab’s draft', async () => {
    const singleAgent = { id: 'a-text', kind: 'widget', pluginId: 'test', widgetId: 'unavailable' } as const;
    vi.mocked(writeWorkspaceHomeDraft).mockResolvedValueOnce(false);
    const wrapper = await editor(singleAgent, { blockId: singleAgent.id, action: 'remove' });
    try {
        vi.mocked(readWorkspaceHomeDraft).mockResolvedValueOnce({
            revision: 2, version: 'other', images: {},
            layout: { version: 1, rows: [{ id: 'changed', columns: 1,
                cells: [{ id: 'other', span: 1, blocks: [singleAgent] }] }] },
        });
        await wrapper.findAll('button').find(button => button.text() === 'Load other draft')!.trigger('click');
        await wrapper.get('[data-home-confirm]').trigger('click');
        await flushPromises();
        expect(readWorkspaceHomeDraft).toHaveBeenCalledTimes(2);
        expect(writeWorkspaceHomeDraft).toHaveBeenCalledOnce();
        expect(wrapper.find(originalRow).exists()).toBe(true);
    } finally { wrapper.unmount(); }
});
