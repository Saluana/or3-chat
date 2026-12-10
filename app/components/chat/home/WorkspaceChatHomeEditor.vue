<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useManualRefHistory } from '@vueuse/core';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useChatHomeWidgets } from '~/composables/plugins/useChatHomeWidgets';
import { useWorkspaceChatHomeTheme } from '~/composables/chat/useWorkspaceChatHomeTheme';
import TemplateColorField from '~/components/dashboard/templates/TemplateColorField.vue';
import TemplateEditableText from '~/components/dashboard/templates/TemplateEditableText.vue';
import { readTemplateImage } from '~/components/dashboard/templates/template-image';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import {
    WorkspaceHomeLayoutSchema, workspaceHomeAssetIds, workspaceHomeMaxRows, workspaceHomeMaxBlocks, type WorkspaceHomeBlock, type WorkspaceHomeCell,
    type WorkspaceHomeColumns, type WorkspaceHomeLayout,
} from '~~/shared/workspace-chat-home/schema';
import { workspaceHomeMaxArtworkBytes, workspaceHomeMaxArtworkUploads, type WorkspaceHomeSettings } from '~~/shared/workspace-chat-home/settings';
import { packWorkspaceHomeRow } from '~~/shared/workspace-chat-home/packing';
import {
    deleteWorkspaceHomeDraft, readWorkspaceHomeDraft, writeWorkspaceHomeDraft,
    type WorkspaceHomeDraft,
} from './workspace-chat-home-drafts';
import WorkspaceChatHome from './WorkspaceChatHome.vue';
import WorkspaceChatHomeBackdrop from './WorkspaceChatHomeBackdrop.vue';
import PortableChatHomeWidget from '~/components/plugins/PortableChatHomeWidget.vue';

type CellTarget = { row: number; cell: number; insert?: true; replace?: string };
type MediaTarget = { blockId: string } | { mode: 'light' | 'dark' };
type Widget = ReturnType<typeof useChatHomeWidgets>['value'][number];

const props = defineProps<{
    composerHeight?: number;
    widgetEdit?: { blockId: string; action: 'replace' | 'remove' };
}>();
const open = defineModel<boolean>('open', { required: true });
const session = useSessionContext({ autoLoad: false });
const workspaceId = computed(() => session.data.value?.session?.workspace?.id);
const key = computed(() => {
    const user = session.data.value?.session?.user.id;
    return user && workspaceId.value && session.data.value?.session?.role === 'owner'
        ? JSON.stringify([user, workspaceId.value]) : undefined;
});
const toast = useToast();
const { appearance, mediaVariants, themeLayout, hasCustomComponent } = useWorkspaceChatHomeTheme();
const widgets = useChatHomeWidgets();
const state = shallowRef<WorkspaceHomeSettings>();
const layout = ref<WorkspaceHomeLayout | null>(null);
const images = shallowRef<Record<string, string>>({});
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const draftWarning = ref('');
const conflict = ref(false);
const initialCustom = ref(false);
const notice = ref('');
const widgetEditNotice = ref('');
const changing = ref(false);
const baseRevision = ref(0);
const dirty = ref(false);
const preview = ref(false);
const narrow = ref(false);
const selected = ref('');
const panel = ref<'backdrop' | 'block'>();
const insertRowAt = ref<number>();
const target = ref<CellTarget>();
const query = ref('');
const picker = ref();
const moving = ref(false);
const dragged = ref('');
const draggingTo = ref<{ row: number; cell: number; index: number }>();
const moveRow = ref(0);
const moveCell = ref(0);
const moveIndex = ref(0);
const confirm = ref(false);
const pendingWidth = shallowRef<{ row: number; cell: WorkspaceHomeCell; width: WorkspaceHomeColumns; lines: WorkspaceHomeCell[][] }>();
const fileInput = ref<HTMLInputElement>();
const mediaTarget = ref<MediaTarget>();
const uploading = ref(false);
let generation = 0;

const columns = [1, 2, 3, 4] as const;
const builtins = [
    { label: 'Heading', kind: 'heading', icon: 'i-lucide-heading' },
    { label: 'Text', kind: 'text', icon: 'i-lucide-align-left' },
    { label: 'Artwork', kind: 'artwork', icon: 'i-lucide-image' },
    { label: 'Start chat', kind: 'action', actionId: 'start-chat', icon: 'i-lucide-message-square-plus' },
    { label: 'New project', kind: 'action', actionId: 'start-project', icon: 'i-lucide-folder-plus' },
    { label: 'New document', kind: 'action', actionId: 'create-document', icon: 'i-lucide-file-plus' },
] as const;
const maxRows = workspaceHomeMaxRows;
const maxBlocks = workspaceHomeMaxBlocks;

function copy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}
const history = useManualRefHistory(layout, { capacity: 50, clone: copy });
const canvas = computed(() => layout.value ?? themeLayout.value);
const blockCount = computed(() => canvas.value.rows.reduce((total, row) =>
    total + row.cells.reduce((count, cell) => count + cell.blocks.length, 0), 0));
const selectedBlock = computed(() =>
    canvas.value.rows.flatMap(row => row.cells.flatMap(cell => cell.blocks)).find(block => block.id === selected.value));
const selectedWidget = computed(() => {
    const block = selectedBlock.value;
    return block?.kind === 'widget'
        ? widgets.value.find(widget => widget.pluginId === block.pluginId && widget.id === block.widgetId)
        : undefined;
});
const filteredBuiltins = computed(() => builtins.filter(block => matches(block.label)));
const widgetGroups = computed(() => {
    const groups = new Map<string, Widget[]>();
    for (const widget of widgets.value) {
        if (!matches(widget.label + ' ' + widget.pluginName)) continue;
        const group = groups.get(widget.pluginName) ?? [];
        group.push(widget);
        groups.set(widget.pluginName, group);
    }
    return [...groups];
});

function matches(label: string) {
    return label.toLowerCase().includes(query.value.trim().toLowerCase());
}

function currentImages(value: WorkspaceHomeLayout | null) {
    const refs = new Set(value ? workspaceHomeAssetIds(value) : []);
    return Object.fromEntries(Object.entries(images.value).filter(([id]) => refs.has(id)));
}

async function persistDraft() {
    const scope = key.value;
    if (!scope) return;
    const draft: WorkspaceHomeDraft = {
        revision: baseRevision.value, layout: copy(layout.value), images: currentImages(layout.value),
    };
    try {
        await writeWorkspaceHomeDraft(scope, draft);
    } catch {
        if (scope === key.value) draftWarning.value = 'This draft could not be kept in this browser.';
    }
}

async function readPublished() {
    return $fetch<WorkspaceHomeSettings>('/api/workspaces/home', { query: { workspaceId: workspaceId.value } });
}

function replaceLayout(value: WorkspaceHomeLayout | null) {
    layout.value = copy(value);
    history.commit();
    history.clear();
}

async function load() {
    const request = ++generation;
    const scope = key.value;
    if (!scope || !open.value) return;
    loading.value = true;
    state.value = undefined;
    saving.value = false;
    uploading.value = false;
    error.value = '';
    draftWarning.value = '';
    widgetEditNotice.value = '';
    selected.value = '';
    panel.value = undefined;
    try {
        const [published, draft] = await Promise.all([
            readPublished(),
            readWorkspaceHomeDraft(scope).catch(() => {
                if (request === generation) draftWarning.value = 'Draft storage is unavailable in this browser.';
                return undefined;
            }),
        ]);
        if (request !== generation) return;
        state.value = published;
        const restored = draft && (draft.layout === null || WorkspaceHomeLayoutSchema.safeParse(draft.layout).success)
            ? draft : undefined;
        baseRevision.value = restored?.revision ?? published.revision;
        replaceLayout(restored ? restored.layout : published.layout);
        images.value = restored?.images ?? {};
        dirty.value = !!restored;
        conflict.value = !!restored && restored.revision !== published.revision;
        initialCustom.value = !restored && !published.layout && hasCustomComponent.value;
        if (published.readFailed) error.value = 'Could not read the published start screen.';
        if (published.canEdit && props.widgetEdit) {
            preview.value = false;
            const { blockId, action } = props.widgetEdit;
            const location = layout.value && locate(layout.value, blockId);
            if (!location) {
                widgetEditNotice.value = 'This widget is already missing from your draft.';
            } else {
                selectBlock(blockId);
                if (action === 'replace') replaceWidget();
                else {
                    removeBlock();
                    widgetEditNotice.value = 'Widget removed from your draft. Publish to share the change.';
                }
            }
        }
    } catch {
        if (request === generation) error.value = 'Could not load the published start screen. Try again.';
    } finally {
        if (request === generation) loading.value = false;
    }
}

onBeforeUnmount(() => { ++generation; });

watch([open, key], ([visible, scope], previous) => {
    if (previous && previous[1] !== scope && previous[0]) {
        open.value = false;
        ++generation;
        return;
    }
    if (visible) void load();
    else {
        target.value = undefined;
        pendingWidth.value = undefined;
        confirm.value = false;
        ++generation;
    }
}, { immediate: true });
watch(target, async value => {
    if (!value) return;
    query.value = '';
    await nextTick();
    picker.value?.$el?.querySelector('input')?.focus();
});

function announce(message: string) {
    notice.value = '';
    void nextTick(() => { notice.value = message; });
}

function record(message: string) {
    history.commit();
    widgetEditNotice.value = '';
    dirty.value = true;
    void persistDraft();
    announce(message);
}

function change(message: string, apply: (next: WorkspaceHomeLayout) => void) {
    const next = copy(canvas.value);
    apply(next);
    layout.value = next;
    record(message);
}

function clearSelection() {
    selected.value = '';
    panel.value = undefined;
    moving.value = false;
}

function addRow(index: number, count: WorkspaceHomeColumns) {
    if (canvas.value.rows.length >= maxRows) return;
    change(`Added a ${count}-column row at position ${index + 1}.`, next => {
        next.rows.splice(index, 0, {
            id: crypto.randomUUID(), columns: count,
            cells: Array.from({ length: count }, () => ({ id: crypto.randomUUID(), span: 1, blocks: [] })),
        });
    });
    insertRowAt.value = undefined;
    focusControl(`[data-cell-add="${index}-0"]`);
}

function resizeRow(index: number, count: WorkspaceHomeColumns) {
    const row = canvas.value.rows[index];
    if (!row || row.columns === count) return;
    const packed = packWorkspaceHomeRow({ ...row, columns: count });
    change(`Row ${index + 1} now has ${count} columns and ${packed.length} lines.`, next => {
        next.rows[index] = { ...row, columns: count, cells: packed.flat() };
    });
}

function resizeCell(rowIndex: number, cellId: string, width: WorkspaceHomeColumns) {
    const row = canvas.value.rows[rowIndex];
    const cellIndex = row?.cells.findIndex(cell => cell.id === cellId) ?? -1;
    const cell = row?.cells[cellIndex];
    if (!cell || cell.span === width) return;
    change(`Column group in row ${rowIndex + 1} now spans ${width} columns.`, next => {
        const cells = next.rows[rowIndex]!.cells;
        let remaining = width - cell.span;
        cells[cellIndex]!.span = width;
        while (remaining > 0 && cells[cellIndex + 1] && !cells[cellIndex + 1]!.blocks.length) {
            const adjacent = cells[cellIndex + 1]!;
            if (adjacent.span <= remaining) {
                remaining -= adjacent.span;
                cells.splice(cellIndex + 1, 1);
            } else {
                adjacent.span = (adjacent.span - remaining) as WorkspaceHomeColumns;
                break;
            }
        }
    });
}

function removeRow(row: number) {
    if (canvas.value.rows[row]?.cells.some(cell => cell.blocks.length)) return;
    change(`Removed empty row ${row + 1}.`, next => { next.rows.splice(row, 1); });
    focusControl(`[data-row-insert="${row}"]`);
}

function blockLabel(block: WorkspaceHomeBlock) {
    switch (block.kind) {
        case 'heading': return block.text ?? 'Theme heading';
        case 'text': return block.text ?? 'Theme text';
        case 'artwork': return 'Artwork';
        case 'action': return block.label ?? builtins.find(item => item.kind === 'action' && item.actionId === block.actionId)?.label ?? 'Action';
        case 'widget': return widgets.value.find(widget => widget.pluginId === block.pluginId && widget.id === block.widgetId)?.label ?? 'Unavailable widget';
    }
}

function appendBlock(block: WorkspaceHomeBlock, preferred: WorkspaceHomeColumns = 1) {
    const place = target.value;
    if (!place || !place.replace && blockCount.value >= maxBlocks) return;
    if (place.replace) {
        const replacement = { ...block, id: place.replace };
        const location = locate(canvas.value, place.replace);
        if (!location) return;
        change(`Replaced the widget with ${blockLabel(block)}.`, next => {
            next.rows[location.row]!.cells[location.cell]!.blocks[location.index] = replacement;
        });
        target.value = undefined;
        selectBlock(replacement.id);
        focusBlock(replacement.id);
        return;
    }
    change(`Added ${blockLabel(block)} to row ${place.row + 1}, column group ${place.cell + 1}.`, next => {
        const row = next.rows[place.row]!;
        const existing = place.insert ? undefined : row.cells[place.cell];
        const cell = existing ?? { id: crypto.randomUUID(), span: 1, blocks: [] };
        if (!existing) row.cells.splice(place.cell, 0, cell);
        if (!cell.blocks.length && preferred === 2 && row.columns >= 2 && row.cells[place.cell + 1]?.span === 1 &&
            !row.cells[place.cell + 1]?.blocks.length) {
            cell.span = 2;
            row.cells.splice(place.cell + 1, 1);
        }
        cell.blocks.push(block);
    });
    target.value = undefined;
    selectBlock(block.id);
    focusBlock(block.id);
}

function addBuiltin(item: typeof builtins[number]) {
    const id = crypto.randomUUID();
    if (item.kind === 'action') appendBlock({ id, kind: 'action', actionId: item.actionId });
    else if (item.kind === 'artwork') appendBlock({ id, kind: 'artwork', themeSlot: 'hero' });
    else appendBlock({ id, kind: item.kind, text: item.kind === 'heading' ? 'Welcome' : 'Add your text here' });
}

function addWidget(widget: Widget) {
    appendBlock({ id: crypto.randomUUID(), kind: 'widget', pluginId: widget.pluginId, widgetId: widget.id },
        widget.preferredColumns);
}

function locate(next: WorkspaceHomeLayout, id: string) {
    for (let row = 0; row < next.rows.length; row++) {
        const cells = next.rows[row]!.cells;
        for (let cell = 0; cell < cells.length; cell++) {
            const index = cells[cell]!.blocks.findIndex(block => block.id === id);
            if (index !== -1) return { row, cell, index };
        }
    }
}

function updateBlock(message: string, apply: (block: WorkspaceHomeBlock) => void) {
    const place = locate(canvas.value, selected.value);
    if (!place) return;
    change(message, next => {
        apply(next.rows[place.row]!.cells[place.cell]!.blocks[place.index]!);
    });
}

function selectBlock(id: string) {
    selected.value = id;
    panel.value = 'block';
    moving.value = false;
}

const editor = ref<HTMLElement>();
function focusControl(selector: string) {
    void nextTick(() => editor.value?.querySelector<HTMLElement>(selector)?.focus());
}

function focusBlock(id: string) {
    focusControl(`[data-block-id="${CSS.escape(id)}"]`);
}

function removeBlock() {
    const place = locate(canvas.value, selected.value);
    const block = selectedBlock.value;
    if (!place || !block) return;
    change(`Removed ${blockLabel(block)}.`, next => {
        next.rows[place.row]!.cells[place.cell]!.blocks.splice(place.index, 1);
    });
    clearSelection();
    focusControl(`[data-cell-add="${place.row}-${place.cell}"]`);
}

function duplicateBlock() {
    const place = locate(canvas.value, selected.value);
    const block = selectedBlock.value;
    if (!place || !block || blockCount.value >= maxBlocks) return;
    const duplicate = { ...copy(block), id: crypto.randomUUID() };
    change(`Duplicated ${blockLabel(block)}.`, next => {
        next.rows[place.row]!.cells[place.cell]!.blocks.splice(place.index + 1, 0, duplicate);
    });
    selectBlock(duplicate.id);
    focusBlock(duplicate.id);
}

function beginMove() {
    const place = locate(canvas.value, selected.value);
    if (!place) return;
    moveRow.value = place.row;
    moveCell.value = place.cell;
    moveIndex.value = place.index;
    moving.value = true;
    focusControl('[data-move-row]');
}

const movePositions = computed(() => {
    const cell = canvas.value.rows[moveRow.value]?.cells[moveCell.value];
    return 1 + (cell?.blocks.filter(block => block.id !== selected.value).length ?? 0);
});
function relocate(id: string, destination: { row: number; cell: number; index: number }) {
    const from = locate(canvas.value, id);
    const block = from && canvas.value.rows[from.row]?.cells[from.cell]?.blocks[from.index];
    const { row, cell, index } = destination;
    if (!from || !block || (from.row === row && from.cell === cell && from.index === index)) return;
    change(`Moved ${blockLabel(block)} to row ${row + 1}, column group ${cell + 1}, position ${index + 1}.`, next => {
        next.rows[from.row]!.cells[from.cell]!.blocks.splice(from.index, 1);
        const destinationRow = next.rows[row]!;
        if (!destinationRow.cells[cell]) destinationRow.cells.push({ id: crypto.randomUUID(), span: 1, blocks: [] });
        destinationRow.cells[cell]!.blocks.splice(index, 0, block);
    });
    selectBlock(id);
    focusBlock(id);
}
function moveBlock() {
    relocate(selected.value, { row: moveRow.value, cell: moveCell.value, index: moveIndex.value });
    moving.value = false;
}
function startDrag(event: DragEvent, id: string) {
    if (!event.dataTransfer) return;
    dragged.value = id;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
}
function dragTo(event: DragEvent, row: number, cell: number, index: number) {
    if (!dragged.value) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    draggingTo.value = { row, cell, index };
}
function endDrag() {
    dragged.value = '';
    draggingTo.value = undefined;
}
function drop(event: DragEvent) {
    const position = draggingTo.value;
    if (!position || !dragged.value) return;
    event.preventDefault();
    const from = locate(canvas.value, dragged.value);
    const earlier = from?.row === position.row && from.cell === position.cell && from.index < position.index;
    relocate(dragged.value, { ...position, index: position.index - Number(earlier) });
    endDrag();
}
function replaceWidget() {
    const location = locate(canvas.value, selected.value);
    if (location) target.value = { row: location.row, cell: location.cell, replace: selected.value };
}

function updateCopy(id: string, value: string) {
    const block = selectedBlock.value;
    if (block?.id !== id || (block.kind !== 'heading' && block.kind !== 'text')) return;
    const next = copy(canvas.value);
    const place = locate(next, id)!;
    const item = next.rows[place.row]!.cells[place.cell]!.blocks[place.index]!;
    if (item.kind !== 'heading' && item.kind !== 'text') return;
    item.text = value;
    layout.value = next;
    changing.value = true;
}
function finishCopy() {
    if (!changing.value) return;
    changing.value = false;
    record('Updated text.');
}

function undo(redo = false) {
    finishCopy();
    if (redo ? !history.canRedo.value : !history.canUndo.value) return;
    if (redo) history.redo();
    else history.undo();
    if (!selectedBlock.value) clearSelection();
    widgetEditNotice.value = '';
    void persistDraft();
    announce(redo ? 'Redid the last change.' : 'Undid the last change.');
}
function keyboard(event: KeyboardEvent) {
    if (event.key.toLowerCase() !== 'z' || !(event.ctrlKey || event.metaKey)) return;
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]')) return;
    event.preventDefault();
    undo(event.shiftKey);
}

function backdrop(changeTo: (value: NonNullable<WorkspaceHomeLayout['backdrop']>) => void) {
    change('Updated the backdrop.', next => {
        next.backdrop = next.backdrop || {};
        changeTo(next.backdrop);
    });
}

function chooseMedia(place: MediaTarget) {
    mediaTarget.value = place;
    fileInput.value?.click();
}

async function upload(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    const place = mediaTarget.value;
    if (!file || !place || uploading.value || !state.value?.canUploadArtwork) return;
    const request = generation;
    uploading.value = true;
    error.value = '';
    try {
        const data = await readTemplateImage(file, 'cover');
        if (request !== generation) return;
        const assetId = crypto.randomUUID();
        images.value = { ...images.value, [assetId]: data };
        if ('mode' in place) backdrop(value => { value[place.mode] = { assetId }; });
        else change('Replaced artwork.', next => {
            const coords = locate(next, place.blockId);
            if (!coords) return;
            const item = next.rows[coords.row]!.cells[coords.cell]!.blocks[coords.index]!;
            if (item.kind === 'artwork') item.image = { assetId };
        });
    } catch (failure) {
        if (request === generation) error.value = failure instanceof Error ? failure.message : 'Could not prepare the image.';
    } finally {
        if (request === generation) uploading.value = false;
    }
}

async function resolveConflict(keep: boolean) {
    const request = generation;
    const scope = key.value;
    error.value = '';
    try {
        const current = await readPublished();
        if (request !== generation) return;
        if (current.readFailed) throw new Error();
        state.value = current;
        baseRevision.value = current.revision;
        conflict.value = false;
        if (keep) await persistDraft();
        else {
            replaceLayout(current.layout);
            images.value = {};
            dirty.value = false;
            clearSelection();
            if (scope) await deleteWorkspaceHomeDraft(scope);
        }
    } catch {
        if (request === generation) error.value = 'Could not reload the saved start screen. Try again.';
    }
}

async function publish() {
    const scope = key.value;
    const id = workspaceId.value;
    const userId = session.data.value?.session?.user.id;
    const request = generation;
    if (!scope || !id || !userId || saving.value || conflict.value || !state.value?.canEdit || state.value.readFailed) return;
    const result = layout.value === null ? null : WorkspaceHomeLayoutSchema.safeParse(layout.value);
    if (result && !result.success) {
        error.value = result.error.issues[0]?.message ?? 'Check the start screen layout.';
        return;
    }
    const media = Object.entries(currentImages(layout.value));
    if (media.length > workspaceHomeMaxArtworkUploads || media.some(([, data]) => data.length > workspaceHomeMaxArtworkBytes * 4 / 3 + 32)) {
        error.value = 'Use up to six new images under 1 MB per publish.';
        return;
    }
    saving.value = true;
    error.value = '';
    try {
        const settings = await $fetch<WorkspaceHomeSettings>('/api/workspaces/home', {
            method: 'POST',
            headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: {
                workspaceId: id, revision: baseRevision.value, layout: result?.data ?? null,
                ...(media.length && { uploads: media.map(([assetId, data]) => ({ id: assetId, data })) }),
            },
        });
        if (scope !== key.value || request !== generation) return;
        dirty.value = false;
        await deleteWorkspaceHomeDraft(scope).catch(() => {});
        session.applyWorkspaceHome({ userId, workspaceId: id }, settings);
        toast.add({ title: 'Published', description: 'Members see this on their next new chat.', color: 'success' });
        confirm.value = false;
        open.value = false;
    } catch (failure) {
        if (request !== generation) return;
        confirm.value = false;
        const status = (failure as { statusCode?: number }).statusCode;
        conflict.value = status === 409;
        error.value = status === 403
            ? 'Your workspace access changed. The draft remains on this device.'
            : conflict.value ? '' : 'Could not publish the start screen. Your draft is still available.';
    } finally {
        if (request === generation) saving.value = false;
    }
}

function editFromTheme() {
    initialCustom.value = false;
    layout.value = copy(themeLayout.value);
    record('Started a layout from the standard theme.');
}

function resetToTheme() {
    if (layout.value === null) return;
    clearSelection();
    layout.value = null;
    record('Reset to the workspace theme. Publish to apply.');
}

function emptyHome() {
    clearSelection();
    layout.value = { version: 1, rows: [] };
    record('Cleared the start screen. Undo restores the previous layout.');
}

function actionField(field: 'label' | 'description' | 'icon', value?: string) {
    updateBlock('Updated the action.', block => {
        if (block.kind === 'action') block[field] = value;
    });
}
function widgetSetting(id: string, event: Event) {
    const value = (event.target as HTMLSelectElement).value;
    updateBlock('Updated the widget display.', block => {
        if (block.kind !== 'widget') return;
        const settings = { ...block.settings };
        if (value) settings[id] = value;
        else delete settings[id];
        block.settings = settings;
    });
}
function textValue(block: WorkspaceHomeBlock) {
    if (block.kind === 'heading') return block.text ?? appearance.value?.heading ?? '';
    if (block.kind === 'text') return block.text ?? appearance.value?.description ?? '';
    return '';
}
function showPicker(row: number, cell: number, insert?: true) {
    target.value = { row, cell, insert };
}
function closePicker() {
    const place = target.value;
    target.value = undefined;
    if (place?.replace) focusBlock(place.replace);
    else if (place) focusControl(`[data-cell-add="${place.row}-${place.cell}${place.insert ? '-empty' : ''}"]`);
}
function startRow(index: number) {
    insertRowAt.value = insertRowAt.value === index ? undefined : index;
    if (insertRowAt.value !== undefined) focusControl('[data-row-preset]');
}
const fieldValue = (event: Event) => (event.target as HTMLInputElement).value;
function previewWidth(row: number, cell: WorkspaceHomeCell, width: WorkspaceHomeColumns) {
    if (cell.span === width) return;
    const current = canvas.value.rows[row];
    if (!current) return;
    // Changes that only use an adjacent empty group can apply directly.
    const neighbor = current.cells[cellIndex(row, cell) + 1];
    if (width > cell.span && neighbor?.blocks.length) {
        const projected = copy(current);
        projected.cells[cellIndex(row, cell)]!.span = width;
        const lines = packWorkspaceHomeRow(projected);
        pendingWidth.value = { row, cell, width, lines };
        return;
    }
    resizeCell(row, cell.id, width);
}
function applyWidth() {
    const pending = pendingWidth.value;
    if (!pending) return;
    resizeCell(pending.row, pending.cell.id, pending.width);
    pendingWidth.value = undefined;
}
function cellIndex(row: number, cell: WorkspaceHomeCell) {
    return canvas.value.rows[row]!.cells.findIndex(item => item.id === cell.id);
}
</script>

<template>
    <UModal v-model:open="open" title="Customize start screen" fullscreen :dismissible="!saving">
        <template #body>
            <div ref="editor" class="home-editor" @keydown="keyboard">
                <div role="status" aria-live="polite" class="sr-only">{{ notice }}</div>
                <input ref="fileInput" type="file" accept="image/jpeg,image/png,image/webp" hidden @change="upload" />
                <p v-if="loading" class="p-4 text-sm text-muted" role="status">Loading start screen…</p>
                <div v-if="error" class="home-status" role="alert">
                    {{ error }}
                    <UButton v-if="!state || state.readFailed" size="xs" color="neutral" @click="load">Retry</UButton>
                </div>
                <p v-if="draftWarning" class="home-status" role="status">{{ draftWarning }}</p>
                <p v-if="widgetEditNotice" class="home-status" role="status">{{ widgetEditNotice }}</p>
                <p v-if="state && !state.canEdit && !state.readFailed" class="home-status" role="status">
                    This workspace provider does not support start screen publishing.
                </p>
                <template v-if="state && !state.readFailed">
                    <div v-if="conflict" class="home-status" role="alert">
                        Another version was published. This device still has your draft.
                        <UButton size="xs" color="neutral" variant="outline" @click="resolveConflict(false)">Reload saved version</UButton>
                        <UButton size="xs" color="neutral" variant="outline" @click="resolveConflict(true)">Keep my draft</UButton>
                    </div>
                    <div class="home-editor-toolbar">
                        <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Editor view">
                            <UButton size="sm" :variant="preview ? 'ghost' : 'soft'" color="neutral" :aria-pressed="!preview" @click="preview = false">Edit</UButton>
                            <UButton size="sm" :variant="preview ? 'soft' : 'ghost'" color="neutral" :aria-pressed="preview" @click="preview = true">Preview</UButton>
                            <template v-if="preview || initialCustom">
                                <UButton icon="i-lucide-monitor" size="sm" variant="ghost" color="neutral" aria-label="Desktop width" :aria-pressed="!narrow" @click="narrow = false" />
                                <UButton icon="i-lucide-smartphone" size="sm" variant="ghost" color="neutral" aria-label="Phone width" :aria-pressed="narrow" @click="narrow = true" />
                            </template>
                        </div>
                        <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Layout changes">
                            <UButton icon="i-lucide-undo-2" size="sm" color="neutral" variant="ghost" aria-label="Undo layout change" :disabled="!history.canUndo.value" @click="undo()" />
                            <UButton icon="i-lucide-redo-2" size="sm" color="neutral" variant="ghost" aria-label="Redo layout change" :disabled="!history.canRedo.value" @click="undo(true)" />
                            <UButton size="sm" color="neutral" variant="ghost" :disabled="layout === null" @click="resetToTheme">Reset to theme</UButton>
                            <UButton size="sm" color="neutral" variant="ghost" :disabled="!!layout && !layout.rows.length && layout.backdrop === undefined" @click="emptyHome">Clear layout</UButton>
                        </div>
                    </div>
                    <div v-if="initialCustom" class="home-status">
                        Your theme uses a custom start screen. Preview the standard editable layout before applying any changes.
                        <UButton size="sm" @click="editFromTheme">Use editable layout</UButton>
                    </div>
                    <div v-if="preview || initialCustom" class="home-preview" :class="{ 'home-preview-narrow': narrow }">
                        <div class="home-preview-scroll" tabindex="0" role="region" aria-label="Scrollable start screen preview">
                            <WorkspaceChatHome
                                :layout="canvas" :appearance="appearance" :media-variants="mediaVariants"
                                :draft-images="images" preview owner
                            />
                        </div>
                        <div class="home-preview-composer" :style="{ '--home-preview-composer-height': (composerHeight || 112) + 'px' }">
                            <div role="img" aria-label="Composer preview. This example cannot send messages." class="home-preview-composer-box">
                                <span aria-hidden="true">Message…</span>
                                <span aria-hidden="true" class="flex justify-between">
                                    <UIcon name="i-lucide-paperclip" class="size-4" />
                                    <UIcon name="i-lucide-arrow-up" class="size-4" />
                                </span>
                            </div>
                        </div>
                    </div>
                    <div v-else class="home-editor-workspace">
                        <main class="home-editor-canvas" aria-label="Edit start screen rows">
                            <WorkspaceChatHomeBackdrop
                                class="home-editor-backdrop"
                                :backdrop="canvas.backdrop" :appearance="appearance" :media-variants="mediaVariants"
                                :draft-images="images"
                            />
                            <UButton
                                size="sm" variant="outline" color="neutral" icon="i-lucide-image"
                                :aria-pressed="panel === 'backdrop'" @click="clearSelection(); panel = 'backdrop'"
                            >Backdrop</UButton>
                            <template v-for="rowNumber in canvas.rows.length + 1" :key="canvas.rows[rowNumber - 1]?.id ?? 'last'">
                                <div class="home-row-insert">
                                    <UButton
                                        size="xs" color="neutral" variant="ghost" icon="i-lucide-plus"
                                        :data-row-insert="rowNumber - 1" :disabled="canvas.rows.length >= maxRows"
                                        :aria-expanded="insertRowAt === rowNumber - 1"
                                        @click="startRow(rowNumber - 1)"
                                    >Add row</UButton>
                                    <div v-if="insertRowAt === rowNumber - 1" class="flex flex-wrap items-center justify-center gap-2" role="group" aria-label="Row layout">
                                        <button
                                            v-for="count in columns" :key="count" type="button" class="home-preset"
                                            :data-row-preset="count === 1 ? '' : undefined" @click="addRow(rowNumber - 1, count)"
                                        >
                                            <span aria-hidden="true" class="home-preset-diagram"><i v-for="track in count" :key="track" /></span>
                                            {{ count }} {{ count === 1 ? 'column' : 'columns' }}
                                        </button>
                                    </div>
                                </div>
                                <template v-for="row in canvas.rows.slice(rowNumber - 1, rowNumber)" :key="row.id">
                                    <section class="home-row" :aria-label="'Row ' + rowNumber">
                                        <div class="home-row-controls">
                                            <h3 class="font-medium text-highlighted">Row {{ rowNumber }}</h3>
                                            <label class="home-control-label">
                                                Columns
                                                <select :value="row.columns" @change="resizeRow(rowNumber - 1, Number(fieldValue($event)) as WorkspaceHomeColumns)">
                                                    <option v-for="count in columns" :key="count" :value="count">{{ count }}</option>
                                                </select>
                                            </label>
                                            <UButton
                                                v-if="!row.cells.some(cell => cell.blocks.length)" size="xs" variant="ghost" color="neutral"
                                                icon="i-lucide-trash-2" :aria-label="'Remove row ' + rowNumber"
                                                @click="removeRow(rowNumber - 1)"
                                            />
                                        </div>
                                        <div
                                            v-for="(line, lineIndex) in (row.cells.length ? packWorkspaceHomeRow(row) : [[]])" :key="lineIndex"
                                            class="home-edit-line" :style="{ '--home-columns': row.columns }"
                                        >
                                            <div
                                                v-for="cell in line" :key="cell.id" class="home-editor-cell"
                                                :class="{
                                                    'home-editor-cell-selected': cell.blocks.some(block => block.id === selected),
                                                    'home-move-target': moving && moveRow === rowNumber - 1 && moveCell === cellIndex(rowNumber - 1, cell),
                                                    'home-drop-bottom': draggingTo?.row === rowNumber - 1 && draggingTo?.cell === cellIndex(rowNumber - 1, cell) && draggingTo?.index === cell.blocks.length,
                                                }"
                                                :style="{ '--home-span': cell.span }"
                                                @dragover="dragTo($event, rowNumber - 1, cellIndex(rowNumber - 1, cell), cell.blocks.length)"
                                                @drop="drop"
                                            >
                                                <div class="home-cell-controls">
                                                    <label class="home-control-label">
                                                        Width
                                                        <select
                                                            :value="cell.span"
                                                            :aria-label="'Width of column group ' + (cellIndex(rowNumber - 1, cell) + 1) + ' in row ' + rowNumber"
                                                            @change="previewWidth(rowNumber - 1, cell, Number(fieldValue($event)) as WorkspaceHomeColumns); ($event.target as HTMLSelectElement).value = String(cell.span)"
                                                        >
                                                            <option v-for="count in row.columns" :key="count" :value="count">
                                                                {{ count }} {{ count === 1 ? 'column' : 'columns' }}
                                                            </option>
                                                        </select>
                                                    </label>
                                                </div>
                                                <div
                                                    v-for="(block, blockIndex) in cell.blocks" :key="block.id" class="home-edit-tile"
                                                    :class="{
                                                        'home-edit-tile-selected': selected === block.id,
                                                        'home-drop-top': draggingTo?.row === rowNumber - 1 && draggingTo?.cell === cellIndex(rowNumber - 1, cell) && draggingTo?.index === blockIndex,
                                                    }"
                                                    @dragover="dragTo($event, rowNumber - 1, cellIndex(rowNumber - 1, cell), blockIndex)"
                                                >
                                                    <button
                                                        type="button" class="home-tile-select" :data-block-id="block.id"
                                                        draggable="true" :aria-pressed="selected === block.id" @click="selectBlock(block.id)"
                                                        @dragstart="startDrag($event, block.id)" @dragend="endDrag"
                                                    >
                                                        <UIcon :name="selected === block.id ? 'i-lucide-check' : 'i-lucide-pencil'" class="shrink-0" />
                                                        <span v-if="selected === block.id && (block.kind === 'heading' || block.kind === 'text')" class="text-xs text-muted">
                                                            {{ block.kind === 'heading' ? 'Heading' : 'Text' }}
                                                        </span>
                                                        <span v-else>{{ blockLabel(block) || 'Empty text' }}</span>
                                                    </button>
                                                    <TemplateEditableText
                                                        v-if="(block.kind === 'heading' || block.kind === 'text') && selected === block.id"
                                                        class="home-inline-copy" :style="{ color: block.color }"
                                                        :value="textValue(block)" :label="block.kind === 'heading' ? 'Heading' : 'Text'"
                                                        placeholder="Type here" :maxlength="2000" :multiline="block.kind === 'text'"
                                                        editable @update="updateCopy(block.id, $event)" @focusout="finishCopy"
                                                    />
                                                    <PortableChatHomeWidget
                                                        v-else-if="block.kind === 'widget'" :plugin-id="block.pluginId" :widget-id="block.widgetId"
                                                        :placement-id="block.id" :width="cell.span > 1 ? 'regular' : 'compact'"
                                                        :settings="block.settings" preview
                                                    />
                                                    <WorkspaceChatHome
                                                        v-else-if="block.kind === 'artwork' && block.image !== null"
                                                        :layout="{ version: 1, backdrop: null, rows: [{ id: row.id, columns: 1, cells: [{ id: cell.id, span: 1, blocks: [block] }] }] }"
                                                        :appearance="appearance" :media-variants="mediaVariants" :draft-images="images" preview
                                                    />
                                                </div>
                                                <UButton
                                                    size="xs" color="neutral" variant="ghost" icon="i-lucide-plus"
                                                    :data-cell-add="rowNumber - 1 + '-' + cellIndex(rowNumber - 1, cell)"
                                                    :disabled="blockCount >= maxBlocks"
                                                    :aria-label="'Add widget to row ' + rowNumber + ', column group ' + (cellIndex(rowNumber - 1, cell) + 1)"
                                                    @click="showPicker(rowNumber - 1, cellIndex(rowNumber - 1, cell))"
                                                >{{ cell.blocks.length ? 'Stack widget' : 'Add widget' }}</UButton>
                                            </div>
                                            <div
                                                v-if="line.reduce((used, cell) => used + cell.span, 0) < row.columns"
                                                class="home-editor-cell"
                                                :style="{ '--home-span': row.columns - line.reduce((used, cell) => used + cell.span, 0) }"
                                            >
                                                <UButton
                                                    size="xs" color="neutral" variant="ghost" icon="i-lucide-plus"
                                                    :data-cell-add="rowNumber - 1 + '-' + (line.length ? cellIndex(rowNumber - 1, line[line.length - 1]!) + 1 : 0) + '-empty'"
                                                    :disabled="blockCount >= maxBlocks"
                                                    @click="showPicker(rowNumber - 1, line.length ? cellIndex(rowNumber - 1, line[line.length - 1]!) + 1 : 0, true)"
                                                >Add widget</UButton>
                                            </div>
                                        </div>
                                    </section>
                                </template>
                            </template>
                        </main>
                        <aside v-if="panel" class="home-inspector" aria-label="Selected element controls">
                            <div class="flex items-center justify-between gap-2">
                                <h3 class="font-semibold text-highlighted">{{ panel === 'backdrop' ? 'Backdrop' : 'Widget settings' }}</h3>
                                <UButton size="xs" variant="ghost" color="neutral" icon="i-lucide-x" aria-label="Close element controls" @click="clearSelection" />
                            </div>
                            <template v-if="panel === 'backdrop'">
                                <div v-for="mode in (['light', 'dark'] as const)" :key="mode" class="space-y-1">
                                    <p class="text-sm font-medium capitalize">{{ mode }} image</p>
                                    <div class="flex flex-wrap gap-1">
                                        <UButton size="xs" color="neutral" variant="outline" :disabled="uploading || !state.canUploadArtwork" @click="chooseMedia({ mode })">Upload</UButton>
                                        <UButton size="xs" color="neutral" variant="ghost" @click="backdrop(value => { value[mode] = null; })">Hide</UButton>
                                        <UButton size="xs" color="neutral" variant="ghost" @click="backdrop(value => { delete value[mode]; })">Theme default</UButton>
                                    </div>
                                </div>
                                <TemplateColorField
                                    label="Backdrop tint" fallback="#171717" :model-value="canvas.backdrop?.color"
                                    @update:model-value="backdrop(value => { value.color = $event; })"
                                />
                                <label class="home-control-label">
                                    Tint opacity
                                    <input type="range" min="0" max="1" step="0.05" :value="canvas.backdrop?.opacity ?? 0.45" @change="backdrop(value => { value.opacity = Number(fieldValue($event)); })" />
                                </label>
                                <UButton size="xs" color="neutral" variant="outline" @click="change('Restored the theme backdrop.', next => { delete next.backdrop; })">Restore backdrop</UButton>
                                <UButton size="xs" color="neutral" variant="outline" @click="change('Hid the backdrop.', next => { next.backdrop = null; })">Hide backdrop</UButton>
                            </template>
                            <template v-else-if="selectedBlock">
                                <template v-if="selectedBlock.kind === 'heading' || selectedBlock.kind === 'text'">
                                    <TemplateColorField
                                        label="Text color" fallback="#171717" :model-value="selectedBlock.color"
                                        @update:model-value="updateBlock('Updated text color.', block => { if (block.kind === 'heading' || block.kind === 'text') block.color = $event; })"
                                    />
                                    <UButton size="xs" color="neutral" variant="outline" @click="updateBlock('Restored the theme text.', block => { if (block.kind === 'heading' || block.kind === 'text') delete block.text; })">Restore theme text</UButton>
                                </template>
                                <template v-else-if="selectedBlock.kind === 'artwork'">
                                    <label class="home-control-label">
                                        Alt text
                                        <input :value="selectedBlock.alt" maxlength="250" @change="updateBlock('Updated alternative text.', block => { if (block.kind === 'artwork') block.alt = fieldValue($event); })" />
                                    </label>
                                    <div class="flex flex-wrap gap-1">
                                        <UButton size="xs" color="neutral" variant="outline" :disabled="uploading || !state.canUploadArtwork" @click="chooseMedia({ blockId: selected })">Replace image</UButton>
                                        <UButton size="xs" color="neutral" variant="ghost" @click="updateBlock('Hid artwork.', block => { if (block.kind === 'artwork') block.image = null; })">Hide</UButton>
                                        <UButton size="xs" color="neutral" variant="ghost" @click="updateBlock('Restored theme artwork.', block => { if (block.kind === 'artwork') { delete block.image; delete block.alt; } })">Theme default</UButton>
                                    </div>
                                </template>
                                <template v-else-if="selectedBlock.kind === 'action'">
                                    <label class="home-control-label">
                                        Label
                                        <input :value="selectedBlock.label" :placeholder="blockLabel(selectedBlock)" maxlength="120" @change="actionField('label', fieldValue($event) || undefined)" />
                                    </label>
                                    <label class="home-control-label">
                                        Description
                                        <input :value="selectedBlock.description" placeholder="Theme default" maxlength="300" @change="actionField('description', fieldValue($event) || undefined)" />
                                    </label>
                                    <label class="home-control-label">
                                        Icon
                                        <input :value="selectedBlock.icon" placeholder="lucide:message-square" maxlength="128" @change="actionField('icon', fieldValue($event) || undefined)" />
                                    </label>
                                    <UButton size="xs" color="neutral" variant="outline" @click="updateBlock('Restored the theme action.', block => { if (block.kind === 'action') { delete block.label; delete block.description; delete block.icon; } })">Theme default</UButton>
                                </template>
                                <template v-else>
                                    <label v-for="setting in selectedWidget?.settings" :key="setting.id" class="home-control-label">
                                        {{ setting.label }}
                                        <select :value="selectedBlock.settings?.[setting.id] ?? ''" @change="widgetSetting(setting.id, $event)">
                                            <option value="">App default</option>
                                            <option v-for="option in setting.choices" :key="option.value" :value="option.value">{{ option.label }}</option>
                                        </select>
                                    </label>
                                </template>
                                <div v-if="moving" class="home-move">
                                    <label class="home-control-label">
                                        Destination row
                                        <select v-model.number="moveRow" data-move-row @change="moveCell = 0; moveIndex = 0">
                                            <option v-for="(row, index) in canvas.rows" :key="row.id" :value="index">Row {{ index + 1 }}</option>
                                        </select>
                                    </label>
                                    <label class="home-control-label">
                                        Column group
                                        <select v-model.number="moveCell" @change="moveIndex = 0">
                                            <option v-for="(cell, index) in canvas.rows[moveRow]?.cells" :key="cell.id" :value="index">{{ index + 1 }}</option>
                                            <option v-if="!canvas.rows[moveRow]?.cells.length" :value="0">1</option>
                                        </select>
                                    </label>
                                    <label class="home-control-label">
                                        Stack position
                                        <select v-model.number="moveIndex">
                                            <option v-for="position in movePositions" :key="position" :value="position - 1">{{ position }}</option>
                                        </select>
                                    </label>
                                    <UButton size="xs" @click="moveBlock">Move widget here</UButton>
                                    <UButton size="xs" color="neutral" variant="ghost" @click="moving = false; focusBlock(selected)">Cancel move</UButton>
                                </div>
                                <div v-else class="flex flex-wrap gap-1">
                                    <UButton v-if="selectedBlock.kind === 'widget'" size="xs" color="neutral" variant="outline" icon="i-lucide-repeat-2" @click="replaceWidget">Replace</UButton>
                                    <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-move" @click="beginMove">Move</UButton>
                                    <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-copy" :disabled="blockCount >= maxBlocks" @click="duplicateBlock">Duplicate</UButton>
                                    <UButton size="xs" color="error" variant="ghost" icon="i-lucide-trash-2" @click="removeBlock">Remove</UButton>
                                </div>
                            </template>
                        </aside>
                    </div>
                </template>

                <UModal :open="!!target" title="Add widget" @update:open="value => { if (!value) closePicker(); }">
                    <template #body>
                        <div class="grid gap-4">
                            <UInput ref="picker" v-model="query" placeholder="Search widgets" aria-label="Search widgets" icon="i-lucide-search" />
                            <section v-if="filteredBuiltins.length" aria-label="Built-in widgets" class="grid gap-2">
                                <h3 class="text-sm font-semibold text-highlighted">Built-in widgets</h3>
                                <div class="flex flex-wrap gap-1.5">
                                    <UButton v-for="item in filteredBuiltins" :key="item.label" :icon="item.icon" color="neutral" variant="outline" size="sm" @click="addBuiltin(item)">{{ item.label }}</UButton>
                                </div>
                            </section>
                            <section v-for="[name, group] in widgetGroups" :key="name" :aria-label="name" class="grid gap-2">
                                <h3 class="text-sm font-semibold text-highlighted">{{ name }}</h3>
                                <article v-for="widget in group" :key="widget.pluginId + ':' + widget.id" class="home-picker-item">
                                    <UButton :icon="widget.icon" color="neutral" variant="ghost" size="sm" @click="addWidget(widget)">{{ widget.label }}</UButton>
                                    <PortableChatHomeWidget :plugin-id="widget.pluginId" :widget-id="widget.id" :placement-id="'preview-' + widget.id" width="compact" preview />
                                </article>
                            </section>
                            <p v-if="!filteredBuiltins.length && !widgetGroups.length" class="text-sm text-muted" role="status">No matching widgets.</p>
                        </div>
                    </template>
                </UModal>
                <UModal :open="!!pendingWidth" title="Preview width change" @update:open="value => { if (!value) pendingWidth = undefined; }">
                    <template #body>
                        <p class="mb-3 text-sm text-muted">This width changes where the row wraps. All widgets stay in order.</p>
                        <div v-for="(line, index) in pendingWidth?.lines" :key="index" class="home-width-line"
                            :style="{ '--home-columns': canvas.rows[pendingWidth!.row]?.columns }">
                            <span v-for="cell in line" :key="cell.id" class="home-width-group"
                                :class="{ 'home-editor-cell-selected': cell.id === pendingWidth?.cell.id }"
                                :style="{ '--home-span': cell.span }">
                                {{ cell.blocks.map(blockLabel).join(', ') || 'Empty group' }}
                            </span>
                        </div>
                    </template>
                    <template #footer>
                        <UButton color="neutral" variant="ghost" @click="pendingWidth = undefined">Cancel</UButton>
                        <UButton @click="applyWidth">Apply width</UButton>
                    </template>
                </UModal>
                <UModal v-model:open="confirm" title="Publish start screen?" :dismissible="!saving">
                    <template #body>
                        <p class="text-sm text-muted">Members see this on their next new chat.</p>
                    </template>
                    <template #footer>
                        <UButton color="neutral" variant="ghost" :disabled="saving" @click="confirm = false">Cancel</UButton>
                        <UButton :loading="saving" :disabled="conflict" @click="publish">Publish to workspace</UButton>
                    </template>
                </UModal>
            </div>
        </template>
        <template #footer>
            <UButton color="neutral" variant="ghost" :disabled="saving" @click="open = false">Close editor</UButton>
            <UButton
                :disabled="!state?.canEdit || state.readFailed || !dirty || conflict || loading || uploading || saving"
                @click="finishCopy(); confirm = true"
            >Publish</UButton>
        </template>
    </UModal>
</template>

<style scoped>
.home-editor { display: grid; gap: 0.75rem; min-width: 0; }
.home-editor-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem; }
.home-status { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; padding: 0.75rem; border: 1px solid var(--ui-border); border-radius: 0.75rem; color: var(--ui-text-muted); font-size: 0.875rem; }
.home-preview { display: flex; flex-direction: column; width: 100%; max-width: 1280px; height: clamp(14rem, 65dvh, 52rem); margin-inline: auto; border: 1px solid var(--ui-border); border-radius: 0.75rem; overflow: hidden; }
.home-preview-scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.home-preview-composer { flex: none; height: clamp(5rem, var(--home-preview-composer-height), 35%); padding: 0.5rem max(0.75rem, 6%); background: var(--ui-bg); border-top: 1px solid var(--ui-border); }
.home-preview-composer-box { display: flex; flex-direction: column; justify-content: space-between; gap: 0.35rem; height: 100%; padding: 0.65rem; border: 1px solid var(--ui-border); border-radius: 0.75rem; color: var(--ui-text-muted); font-size: 0.875rem; }
.home-preview-narrow { max-width: 390px; }
.home-editor-workspace { display: grid; align-items: start; gap: 0.75rem; grid-template-columns: minmax(0, 1fr); }
.home-editor-canvas { position: relative; isolation: isolate; overflow: hidden; min-width: 0; display: grid; justify-items: start; gap: 0.5rem; padding: 1rem; border: 1px solid var(--ui-border); border-radius: 0.75rem; }
.home-editor-backdrop { z-index: -1; }
.home-row-insert { display: grid; justify-items: center; gap: 0.5rem; width: 100%; }
.home-preset { display: grid; gap: 0.35rem; width: 5rem; padding: 0.4rem; border: 1px solid var(--ui-border); border-radius: 0.5rem; font-size: 0.75rem; }
.home-preset:hover { border-color: var(--ui-primary); }
.home-preset-diagram { display: flex; gap: 0.2rem; height: 1.4rem; }
.home-preset-diagram i { flex: 1; border-radius: 0.18rem; background: var(--ui-bg-accented); }
.home-row { display: grid; width: 100%; min-width: 0; gap: 0.5rem; padding: 0.5rem; border: 1px solid var(--ui-border); background: var(--ui-bg); border-radius: 0.65rem; }
.home-row-controls, .home-cell-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.home-row-controls h3 { margin-inline-end: auto; font-size: 0.875rem; }
.home-edit-line { display: grid; grid-template-columns: repeat(var(--home-columns), minmax(0, 1fr)); gap: 0.5rem; align-items: start; }
.home-editor-cell { display: grid; grid-column: span var(--home-span); min-width: 0; gap: 0.35rem; padding: 0.35rem; border: 1px dashed var(--ui-border-accented); border-radius: 0.5rem; background: var(--ui-bg-muted); }
.home-editor-cell-selected, .home-move-target { border-color: var(--ui-primary); }
.home-drop-top { box-shadow: 0 -3px var(--ui-primary); }
.home-drop-bottom { box-shadow: 0 3px var(--ui-primary); }
.home-edit-tile { overflow: hidden; min-width: 0; border: 1px solid var(--ui-border); border-radius: 0.5rem; background: var(--ui-bg); }
.home-edit-tile-selected { border-color: var(--ui-primary); }
.home-tile-select { display: flex; width: 100%; min-height: 2.25rem; align-items: center; gap: 0.35rem; padding: 0.35rem 0.55rem; font-size: 0.875rem; text-align: start; overflow-wrap: anywhere; }
.home-inline-copy { display: block; margin: 0.35rem 0.55rem 0.65rem; }
.home-inspector { display: grid; gap: 0.75rem; min-width: 0; padding: 0.75rem; border: 1px solid var(--ui-border); border-radius: 0.75rem; background: var(--ui-bg); }
.home-control-label { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.25rem 0.5rem; font-size: 0.75rem; color: var(--ui-text-muted); }
.home-control-label > input:not([type='range']), .home-control-label > select { min-width: 0; max-width: 100%; padding: 0.3rem 0.4rem; color: var(--ui-text); border: 1px solid var(--ui-border); border-radius: 0.35rem; background: var(--ui-bg); }
.home-width-line { display: grid; grid-template-columns: repeat(var(--home-columns), minmax(0, 1fr)); gap: 0.35rem; margin-block: 0.35rem; }
.home-width-group { grid-column: span var(--home-span); padding: 0.4rem; border: 1px solid var(--ui-border); border-radius: 0.35rem; font-size: 0.75rem; overflow-wrap: anywhere; }
.home-width-group.home-editor-cell-selected, .home-move-target { border-color: var(--ui-primary); }
.home-drop-top { box-shadow: 0 -3px var(--ui-primary); }
.home-drop-bottom { box-shadow: 0 3px var(--ui-primary); }
.home-move, .home-picker-item { display: grid; gap: 0.5rem; padding: 0.5rem; border: 1px solid var(--ui-border); border-radius: 0.5rem; }
@media (min-width: 920px) {
    .home-editor-workspace:has(.home-inspector) { grid-template-columns: minmax(0, 1fr) minmax(15rem, 19rem); }
    .home-inspector { position: sticky; top: 0; }
}
@media (max-width: 639px) {
    .home-edit-line { grid-template-columns: minmax(0, 1fr); }
    .home-editor-cell { grid-column: auto; }
}
</style>
