<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { createReusableTemplate, useEventListener, useManualRefHistory, useResizeObserver, useTimeoutFn } from '@vueuse/core';
import { useNuxtApp } from '#imports';
import { NEUTRAL_SURFACES } from '~/theme/_shared/neutral-theme';
import { contrastRatio } from '~/utils/theme-colors';
import { isMobile } from '~/state/global';
import type { EmptyChatActionId } from '~/theme/_shared/chat-empty-state';
import ResponsiveSettingsSurface from '~/components/ui/ResponsiveSettingsSurface.vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useChatHomeWidgets } from '~/composables/plugins/useChatHomeWidgets';
import { useWorkspaceChatHomeTheme } from '~/composables/chat/useWorkspaceChatHomeTheme';
import TemplateColorField from '~/components/dashboard/templates/TemplateColorField.vue';
import TemplateEditableText from '~/components/dashboard/templates/TemplateEditableText.vue';
import { readTemplateImage } from '~/components/dashboard/templates/template-image';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import {
    WorkspaceHomeLayoutSchema, workspaceHomeAssetPath, workspaceHomeAssetIds, workspaceHomeMaxRows, workspaceHomeMaxBlocks, type WorkspaceHomeBlock, type WorkspaceHomeCell,
    type WorkspaceHomeColumns, type WorkspaceHomeLayout, type WorkspaceHomeRow, type WorkspaceHomeRowStyle,
} from '~~/shared/workspace-chat-home/schema';
import { workspaceHomeMaxArtworkBytes, workspaceHomeMaxArtworkUploads, type WorkspaceHomeSettings } from '~~/shared/workspace-chat-home/settings';
import { packWorkspaceHomeRow } from '~~/shared/workspace-chat-home/packing';
import {
    deleteWorkspaceHomeDraft, readWorkspaceHomeDraft, writeWorkspaceHomeDraft,
    type WorkspaceHomeDraft,
} from './workspace-chat-home-drafts';
import { validTimerMinutes } from '~/utils/chat/widget-duration';
import { reconcileHomeWidgets, timerFields } from './home-widget-draft';
import { applyWidth, blockDropTarget, changeColumns, fitRow, moveHomeRow, rowDropIndex, splitColumns, splits } from './home-row-layout';
import WorkspaceChatHome from './WorkspaceChatHome.vue';
import WorkspaceChatHomeBackdrop from './WorkspaceChatHomeBackdrop.vue';

type CellTarget = { row: number; cell: number; insert?: true; replace?: string };
type MediaTarget = { blockId: string } | { mode: 'light' | 'dark' };
type Widget = ReturnType<typeof useChatHomeWidgets>['value'][number];
type CopyField = 'text' | 'label' | 'description';

/** Lucide icons offered for shortcuts. */
const shortcutIcons = [
    'message-square', 'message-circle', 'messages-square', 'sparkles', 'bot', 'brain', 'lightbulb', 'wand-sparkles',
    'file-text', 'file-plus', 'notebook-pen', 'pencil', 'book-open', 'list-checks', 'clipboard-list', 'folder',
    'folder-plus', 'folder-open', 'calendar', 'clock', 'bell', 'star', 'heart', 'bookmark',
    'flag', 'target', 'rocket', 'zap', 'globe', 'search', 'link', 'code',
    'terminal', 'database', 'mail', 'send', 'users', 'user', 'briefcase', 'graduation-cap',
    'image', 'camera', 'music', 'video', 'mic', 'trending-up', 'compass', 'map',
    'house', 'coffee', 'gift', 'settings', 'wrench', 'shopping-cart',
];

const props = defineProps<{
    availableActions: readonly EmptyChatActionId[];
    widgetEdit?: { blockId: string; action: 'replace' | 'remove' };
}>();
const open = defineModel<boolean>('open', { required: true });
const session = useSessionContext({ autoLoad: false });
const workspaceId = computed(() => session.data.value?.session?.workspace?.id);
const key = computed(() => {
    const user = session.data.value?.session?.user?.id;
    return user && workspaceId.value && session.data.value?.session?.role === 'owner'
        ? JSON.stringify([user, workspaceId.value]) : undefined;
});
const emit = defineEmits<{ published: [] }>();
const { appearance, mediaVariants, themeLayout } = useWorkspaceChatHomeTheme();
const widgets = useChatHomeWidgets();
const state = shallowRef<WorkspaceHomeSettings>();
const layout = ref<WorkspaceHomeLayout | null>(null);
const images = shallowRef<Record<string, string>>({});
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const draftWarning = ref('');
const conflict = ref(false);
const notice = ref('');
const recovery = ref('');
const { start: hideRecovery } = useTimeoutFn(() => { recovery.value = ''; }, 5000, { immediate: false });
function offerUndo(label: string) {
    recovery.value = label;
    hideRecovery();
}
const widgetEditNotice = ref('');
/** Text typed on the canvas, committed when the field loses focus. */
const pendingCopy = shallowRef<{ id: string; field: CopyField; text: string }>();
const baseRevision = ref(0);
const dirty = computed(() => !!state.value &&
    JSON.stringify(layout.value) !== JSON.stringify(state.value.layout));
const preview = ref(false);
const selected = ref('');
const panel = ref<'backdrop' | 'block' | 'row'>();
const quickActions = ref(false);
/** The row whose style the sheet shows, by ID so removing or moving rows cannot retarget it. */
const styledRowId = ref('');
const styledRow = computed(() => {
    const index = canvas.value.rows.findIndex(row => row.id === styledRowId.value);
    return index < 0 ? undefined : { index, row: canvas.value.rows[index]! };
});
const insertRowAt = ref<number>();
const target = ref<CellTarget>();
const query = ref('');
const pickerAnchor = shallowRef<HTMLElement>();
const [DefineTextColor, ReuseTextColor] = createReusableTemplate();
const [DefineWidth, ReuseWidth] = createReusableTemplate();
const [DefineSheet, ReuseSheet] = createReusableTemplate();
const [DefineRowStyle, ReuseRowStyle] = createReusableTemplate();
const [DefineBackdrop, ReuseBackdrop] = createReusableTemplate();
const [DefineIconPicker, ReuseIconPicker] = createReusableTemplate();
const [DefineWidgetSettings, ReuseWidgetSettings] = createReusableTemplate();
/** Desktop block toolbar, placed in editor coordinates where it covers nothing. */
const tools = ref<HTMLElement>();
/** Rows whose controls sit under the block toolbar. */
const coveredRows = shallowRef<number[]>([]);
const toolsAt = shallowRef<{ left: number; top: number; above: boolean }>();
/** Viewport offset that keeps small menus below the editing bar. */
const menuTop = ref(16);
const iconQuery = ref('');
/** Icon shown on the selected shortcut while the pointer rests on a choice. */
const previewIcon = ref('');
const [DefinePresets, ReusePresets] = createReusableTemplate<{ at: number }>();
const sheetLabel = computed(() => panel.value === 'backdrop' ? 'Backdrop settings' : panel.value === 'row' ? 'Row settings' : 'Selected block settings');
const surfaces = [
    { value: undefined, label: 'Theme' },
    { value: 'none', label: 'None' },
    { value: 'frosted', label: 'Frosted' },
    { value: 'solid', label: 'Solid' },
    { value: 'tinted', label: 'Tinted' },
] as const;
const spacings = [
    { value: 'compact', label: 'Compact' },
    { value: undefined, label: 'Default' },
    { value: 'roomy', label: 'Roomy' },
] as const;
const alignments = [
    { value: undefined, label: 'Top' },
    { value: 'center', label: 'Center' },
    { value: 'end', label: 'Bottom' },
] as const;
const occupiedCells = computed(() => styledRow.value?.row.cells.filter(cell => cell.blocks.length) ?? []);
const rowDrag = shallowRef<{ from: number; gap: number; pointerId: number }>();
const canFitRow = computed(() => {
    const row = styledRow.value?.row;
    const n = occupiedCells.value.length;
    return row && n > 0 && n !== 2 && n <= 4 &&
        (row.cells.length !== n || row.columns !== n || row.cells.some(cell => cell.span !== 1));
});
const dragged = ref('');
/** Where a dragged block would land: an insert position, a new cell (`insert`), or a block to trade places with (`swap`). */
const draggingTo = ref<{ row: number; cell: number; index: number; insert?: true; swap?: string }>();
const confirm = ref(false);
const resizing = shallowRef<{ row: number; cellId: string; span: WorkspaceHomeColumns }>();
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
    { label: 'New system prompt', kind: 'action', actionId: 'new-system-prompt', icon: 'i-lucide-file-plus-2' },
    { label: 'System prompts', kind: 'action', actionId: 'open-system-prompts', icon: 'i-lucide-scroll-text' },
    { label: 'Dashboard', kind: 'action', actionId: 'open-dashboard', icon: 'i-lucide-layout-dashboard' },
    { label: 'Image library', kind: 'action', actionId: 'open-image-library', icon: 'i-lucide-images' },
    { label: 'Theme settings', kind: 'action', actionId: 'open-theme-settings', icon: 'i-lucide-palette' },
    { label: 'AI settings', kind: 'action', actionId: 'open-ai-settings', icon: 'i-lucide-bot' },
    { label: 'Light or dark', kind: 'action', actionId: 'toggle-theme', icon: 'i-lucide-sun-moon' },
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
const theme = useNuxtApp().$theme;
// Representative surfaces for both modes. Uploaded artwork can vary under each letter.
const textSurfaces = NEUTRAL_SURFACES;
function hardToRead(block: WorkspaceHomeBlock) {
    if ((block.kind !== 'heading' && block.kind !== 'text') || !block.color) return [];
    const color = block.color;
    return (['light', 'dark'] as const).filter(mode =>
        contrastRatio(color, textSurfaces[mode]) < (block.kind === 'heading' ? 3 : 4.5));
}
const selectedWidget = computed(() => {
    const block = selectedBlock.value;
    return block?.kind === 'widget'
        ? widgets.value.find(widget => widget.pluginId === block.pluginId && widget.id === block.widgetId)
        : undefined;
});
const hasWidgetSettings = computed(() => selectedBlock.value?.kind === 'generated'
    ? selectedBlock.value.fields.length > 0 : Boolean(selectedWidget.value?.settings?.length));
// The theme boxes every text input; inside the picker the search is the header row.
const pickerUi = { input: 'border-0 rounded-none! [&_input]:rounded-none! [&_input]:border-0! [&_input]:bg-transparent! [&_input]:shadow-none! [&_input]:ring-0! [&_input]:outline-none!' };
const pickerGroups = computed(() => {
    const builtin = (item: typeof builtins[number]) => ({ label: item.label, icon: item.icon, onSelect: () => addBuiltin(item) });
    const apps = new Map<string, Widget[]>();
    for (const widget of widgets.value) apps.set(widget.pluginName, [...apps.get(widget.pluginName) ?? [], widget]);
    return [
        { id: 'content', label: 'Content', items: builtins.filter(item => item.kind !== 'action').map(builtin) },
        {
            id: 'shortcuts', label: 'Shortcuts',
            items: builtins.filter(item => item.kind === 'action' && props.availableActions.includes(item.actionId)).map(builtin),
        },
        ...[...apps].map(([name, group]) => ({
            id: 'app-' + name,
            label: name,
            items: group.map(widget => ({
                label: widget.label,
                icon: widget.icon?.replace('lucide:', 'i-lucide-') ?? 'i-lucide-puzzle',
                onSelect: () => addWidget(widget),
            })),
        })),
    ];
});

function currentImages(value: WorkspaceHomeLayout | null) {
    const refs = new Set(value ? workspaceHomeAssetIds(value) : []);
    return Object.fromEntries(Object.entries(images.value).filter(([id]) => refs.has(id)));
}

let localDraft: WorkspaceHomeDraft | undefined;

async function persistDraft() {
    const scope = key.value;
    if (!scope) return;
    if (!dirty.value && !conflict.value) {
        const discarded = localDraft;
        localDraft = undefined;
        try {
            await deleteWorkspaceHomeDraft(scope, discarded);
        } catch {
            if (scope === key.value) draftWarning.value = 'The saved draft could not be cleared from this browser.';
        }
        return;
    }
    const draft: WorkspaceHomeDraft = {
        revision: baseRevision.value, layout: copy(layout.value), images: currentImages(layout.value),
    };
    try {
        localDraft = draft;
        await writeWorkspaceHomeDraft(scope, draft);
    } catch {
        if (scope === key.value) draftWarning.value = 'This draft could not be kept in this browser.';
    }
}

async function readPublished() {
    return $fetch<WorkspaceHomeSettings, '/api/workspaces/home'>('/api/workspaces/home', { query: { workspaceId: workspaceId.value } });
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
    pendingCopy.value = undefined;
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
        if (draft && !restored) draftWarning.value = 'This draft could not be loaded.';
        localDraft = restored;
        baseRevision.value = restored?.revision ?? published.revision;
        replaceLayout(restored ? restored.layout : published.layout);
        images.value = restored?.images ?? {};
        conflict.value = !!restored && restored.revision !== published.revision;
        if (restored && !published.readFailed && !conflict.value && !dirty.value) void persistDraft();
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
        if (request === generation) error.value = 'Couldn’t load the published start screen.';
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
        confirm.value = false;
        ++generation;
    }
}, { immediate: true });
watch(target, value => {
    if (!value) {
        pickerAnchor.value = undefined;
        return;
    }
    query.value = '';
    pickerAnchor.value = editor.value?.querySelector<HTMLElement>(value.replace
        ? `[data-block-id="${value.replace}"]`
        : `[data-cell-add="${value.row}-${value.cell}${value.insert ? '-empty' : ''}"]`) ?? undefined;
}, { flush: 'post' });

function announce(message: string) {
    notice.value = '';
    void nextTick(() => { notice.value = message; });
}

function record(message: string) {
    recovery.value = '';
    history.commit();
    widgetEditNotice.value = '';
    void persistDraft();
    announce(message);
}

const rejectedEdits = ref(0);
let rejection = '';
/** Edits that would make the draft unpublishable are refused, so autosave never stores one. */
function change(message: string, apply: (next: WorkspaceHomeLayout) => void) {
    const next = copy(canvas.value);
    apply(next);
    const issue = WorkspaceHomeLayoutSchema.safeParse(next).error?.issues[0];
    if (issue) {
        rejection = issue.path.at(-1) === 'icon' ? 'Use an icon name like lucide:message-square.' : 'That value can’t be used here.';
        error.value = rejection;
        rejectedEdits.value++;
        announce(rejection);
        return;
    }
    if (rejection && error.value === rejection) error.value = '';
    rejection = '';
    layout.value = next;
    record(message);
}

function clearSelection() {
    selected.value = '';
    panel.value = undefined;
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

const sheet = ref<HTMLElement>();
const sheetSpace = ref(0);
function revealSelection() {
    const root = editor.value;
    const scroller = root?.closest<HTMLElement>('.chat-input-wrapper');
    const target = panel.value === 'row'
        ? root?.querySelector(`[data-row-index="${styledRow.value?.index}"]`)
        : blockElement(selected.value);
    if (!scroller || !target || !sheet.value || !panel.value) return;
    const pane = scroller.getBoundingClientRect();
    const top = (root?.querySelector('.home-edit-bar')?.getBoundingClientRect().bottom ?? menuTop.value) + 8;
    // The sheet is teleported. Measure its rendered height and scroll in the pane's CSS pixels.
    const zoom = pane.width / scroller.offsetWidth || 1;
    const height = sheet.value.parentElement?.getBoundingClientRect().height ?? 0;
    const bottom = Math.min(pane.bottom, window.innerHeight - height) - 8;
    const box = target.getBoundingClientRect();
    if (box.top >= top && box.bottom <= bottom) return;
    const offset = box.top - top - Math.max(0, (bottom - top - box.height) / 2);
    scroller.scrollBy({ top: offset / zoom,
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}
useResizeObserver(sheet, () => {
    sheetSpace.value = (sheet.value?.parentElement?.offsetHeight ?? 0) + 12;
    void nextTick(revealSelection);
});
watch([panel, selected, canvas], () => {
    if (!panel.value || !isMobile.value) sheetSpace.value = 0;
    else void nextTick(revealSelection);
}, { flush: 'post' });

function styleRow(id: string) {
    selected.value = '';
    styledRowId.value = id;
    panel.value = 'row';
}
function setRowStyle<K extends keyof WorkspaceHomeRowStyle>(key: K, value: WorkspaceHomeRowStyle[K], label: string) {
    const current = styledRow.value;
    if (!current || current.row.style?.[key] === value) return;
    change(`Row ${current.index + 1} ${key === 'surface' ? 'background' : key}: ${label}.`, next => {
        const row = next.rows[current.index]!;
        const style: WorkspaceHomeRowStyle = { ...row.style, [key]: value };
        if (value === undefined) delete style[key];
        if (Object.keys(style).length) row.style = style;
        else delete row.style;
    });
}

function moveRow(from: number, to: number, focus = 'grip') {
    const rows = canvas.value.rows;
    if (from === to || !rows[from] || !rows[to]) return;
    finishCopy();
    clearSelection();
    insertRowAt.value = undefined;
    target.value = undefined;
    change(`Moved row ${from + 1} to position ${to + 1}.`, next => moveHomeRow(next.rows, from, to));
    void nextTick(() => {
        const controls = editor.value?.querySelector<HTMLElement>(`[data-row="${to}"]`);
        const button = controls?.querySelector<HTMLElement>(`[data-move="${focus}"]:not(:disabled)`)
            ?? controls?.querySelector<HTMLElement>('[data-move]:not(:disabled):not([data-move="grip"])');
        button?.focus({ preventScroll: true });
        controls?.closest('.home-row-head')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
}
let rowScroll = 0;
function cancelRowDrag() {
    cancelAnimationFrame(rowScroll);
    rowDrag.value = undefined;
}
useEventListener(window, 'blur', cancelRowDrag);
onBeforeUnmount(cancelRowDrag);
function startRowDrag(event: PointerEvent, from: number) {
    if (event.button !== 0 || !event.isPrimary || dragged.value) return;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    clearSelection();
    rowDrag.value = { from, gap: from, pointerId: event.pointerId };
}
function overRow(event: PointerEvent) {
    const current = rowDrag.value;
    if (!current || current.pointerId !== event.pointerId || !editor.value) return;
    cancelAnimationFrame(rowScroll);
    if (event.type === 'pointermove' && scrollNearEdge(event.clientY))
        rowScroll = requestAnimationFrame(() => overRow(event));
    const rows = editor.value.querySelectorAll<HTMLElement>('[data-row-index]');
    let gap = 0;
    for (const row of rows) {
        const box = row.getBoundingClientRect();
        if (event.clientY < box.top + box.height / 2) break;
        gap++;
    }
    if (gap !== current.gap) rowDrag.value = { ...current, gap };
}
function dropRow(event: PointerEvent) {
    if (rowDrag.value?.pointerId !== event.pointerId) return;
    overRow(event);
    const { from, gap } = rowDrag.value;
    cancelRowDrag();
    moveRow(from, rowDropIndex(from, gap));
}
function fitStyledRow() {
    const current = styledRow.value;
    if (!current || !canFitRow.value) return;
    animateReflow();
    change(`Fitted the widgets in row ${current.index + 1}.`, next => fitRow(next.rows[current.index]!));
}
function setSplit(option: typeof splits[number]) {
    const current = styledRow.value;
    if (!current || occupiedCells.value.length !== 2) return;
    animateReflow();
    change(`Row ${current.index + 1} widths: ${option.label}.`, next => {
        splitColumns(next.rows[current.index]!, option.widths);
    });
}
function resizeRow(index: number, count: WorkspaceHomeColumns) {
    const row = canvas.value.rows[index];
    if (!row) return;
    const resized = copy(row);
    if (!changeColumns(resized, count)) return;
    const lines = packWorkspaceHomeRow(resized).length;
    animateReflow();
    change(`Row ${index + 1} now has ${count} columns and ${lines} lines.`, next => {
        next.rows[index] = resized;
    });
}

const selectionCell = computed(() => {
    const location = locate(canvas.value, selected.value);
    if (!location) return;
    const row = canvas.value.rows[location.row]!;
    return { row, cell: row.cells[location.cell]!, index: location.row };
});
function setWidth(width: WorkspaceHomeColumns) {
    const current = selectionCell.value;
    if (!current || current.cell.span === width) return;
    animateReflow();
    resizeCell(current.index, current.cell.id, width);
}

function resizeCell(rowIndex: number, cellId: string, width: WorkspaceHomeColumns) {
    const row = canvas.value.rows[rowIndex];
    if (!row || row.cells.find(cell => cell.id === cellId)?.span === width) return;
    change(`Column group in row ${rowIndex + 1} now spans ${width} columns.`, next => {
        applyWidth(next.rows[rowIndex]!, cellId, width);
    });
}

function animateReflow() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || !editor.value) return;
    const boxes = [...editor.value.querySelectorAll<HTMLElement>('[data-block]')].map(node =>
        [node.dataset.block!, node.parentElement!.getBoundingClientRect()] as const);
    void nextTick(() => {
        for (const [id, before] of boxes) {
            const block = blockElement(id);
            if (!block || id === dragged.value || block.querySelector('.is-resizing')) continue;
            const after = block.getBoundingClientRect();
            const dx = before.left - after.left;
            const dy = before.top - after.top;
            if (Math.abs(dx) + Math.abs(dy) > 1) block.animate([
                { transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' },
            ], { duration: 175, easing: 'ease-out' });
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
        case 'generated': return block.title;
        case 'heading': return block.text ?? 'Theme heading';
        case 'text': return block.text ?? 'Theme text';
        case 'artwork': return 'Artwork';
        // Name shortcuts the way the canvas shows them: the theme's label unless the owner set one.
        case 'action': return block.label ?? appearance.value?.actions.find(item => item.id === block.actionId)?.label
            ?? builtins.find(item => item.kind === 'action' && item.actionId === block.actionId)?.label ?? 'Action';
        case 'widget': return widgets.value.find(widget => widget.pluginId === block.pluginId && widget.id === block.widgetId)?.label ?? 'Unavailable widget';
    }
}

function appendBlock(block: WorkspaceHomeBlock, preferred: WorkspaceHomeColumns = 1) {
    const place = target.value;
    if (!place || !place.replace && blockCount.value >= maxBlocks) return;
    if (place.replace) {
        const location = locate(canvas.value, place.replace);
        if (!location) return;
        change(`Replaced the widget with ${blockLabel(block)}.`, next => {
            next.rows[location.row]!.cells[location.cell]!.blocks[location.index] = block;
        });
        target.value = undefined;
        focusInserted(block);
        return;
    }
    change(`Added ${blockLabel(block) || 'empty text'} to row ${place.row + 1}, column group ${place.cell + 1}.`, next => {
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
    focusInserted(block);
}

function addBuiltin(item: typeof builtins[number]) {
    const id = crypto.randomUUID();
    if (item.kind === 'action') appendBlock({ id, kind: 'action', actionId: item.actionId });
    else if (item.kind === 'artwork') appendBlock({ id, kind: 'artwork', themeSlot: 'hero' });
    else appendBlock({ id, kind: item.kind, text: item.kind === 'heading' ? 'Welcome' : '' });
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

function updateBlock(message: string, apply: (block: WorkspaceHomeBlock) => void, id = selected.value) {
    const place = locate(canvas.value, id);
    if (!place) return;
    change(message, next => {
        apply(next.rows[place.row]!.cells[place.cell]!.blocks[place.index]!);
    });
}

function focusInserted(block: WorkspaceHomeBlock) {
    selectBlock(block.id);
    if (!isText(block)) return focusBlock(block.id);
    void nextTick(() => {
        const field = blockElement(block.id)?.querySelector<HTMLElement>('[contenteditable]');
        if (!field) return;
        field.focus();
        window.getSelection()?.selectAllChildren(field);
    });
}
function blockElement(id: string) {
    return editor.value?.querySelector(`[data-block-id="${CSS.escape(id)}"]`)?.closest<HTMLElement>('.workspace-chat-home-block');
}

function tapBlock(block: WorkspaceHomeBlock) {
    if (!isMobile.value || !isText(block)) return selectBlock(block.id, true);
    selectBlock(block.id, false);
    void nextTick(() => blockElement(block.id)?.querySelector<HTMLElement>('[contenteditable]')?.focus());
}
function selectBlock(id: string, openSettings = !isMobile.value) {
    quickActions.value = false;
    selected.value = id;
    panel.value = openSettings ? 'block' : undefined;
}

const editor = ref<HTMLElement>();
function focusControl(selector: string) {
    void nextTick(() => editor.value?.querySelector<HTMLElement>(selector)?.focus());
}

/** Prefer the space above the selection, then look for a clear gap beside the stack. */
function placeTools() {
    const root = editor.value;
    const bar = root?.querySelector('.home-edit-bar')?.getBoundingClientRect().bottom ?? 0;
    menuTop.value = Math.round(bar) + 8;
    const element = tools.value;
    const block = blockElement(selected.value);
    if (!root || !element || !block) {
        toolsAt.value = undefined;
        coveredRows.value = [];
        return;
    }
    const frame = root.getBoundingClientRect();
    const target = block.getBoundingClientRect();
    const { width, height } = element.getBoundingClientRect();
    // Prefer a clear slot above or below, then the free gutter beside the block.
    const gap = 12;
    const roomAbove = target.top - gap - height >= menuTop.value;
    const pane = (root.closest('.chat-input-wrapper') ?? root).getBoundingClientRect();
    const center = Math.min(Math.max(target.left + (target.width - width) / 2, frame.left), frame.right - width);
    const aboveY = target.top - gap - height;
    const belowY = target.bottom + gap;
    const sideY = Math.max(menuTop.value, target.top + (target.height - height) / 2);
    const occupied = [...root.querySelectorAll('.workspace-chat-home-block, .home-add')]
        .filter(node => node !== block).map(node => node.getBoundingClientRect());
    const stackTop = block.closest('.workspace-chat-home-cell')?.getBoundingClientRect().top ?? target.top;
    const candidates = [
        { left: center, top: aboveY }, { left: center, top: belowY },
        { left: target.right + 16, top: sideY }, { left: target.left - width - 16, top: sideY },
        { left: center, top: stackTop - gap - height },
    ];
    const spot = candidates.find(({ left, top }) =>
        left >= pane.left + 6 && left + width < pane.right - 6 && top >= menuTop.value && top + height < pane.bottom &&
        !occupied.some(rect => rect.left < left + width && rect.right > left && rect.top < top + height && rect.bottom > top))
        ?? { left: center, top: roomAbove ? aboveY : belowY };
    const above = spot.top < target.top;
    // Row controls under the toolbar fade out rather than peek around it.
    coveredRows.value = [...root.querySelectorAll<HTMLElement>('.home-row-chrome')].filter(chrome => {
        const rect = chrome.getBoundingClientRect();
        return rect.left < spot.left + width && rect.right > spot.left && rect.top < spot.top + height && rect.bottom > spot.top;
    }).map(chrome => Number(chrome.dataset.row));
    // Screen measurements include the app's UI zoom; CSS offsets do not.
    const zoom = frame.width / root.offsetWidth || 1;
    toolsAt.value = {
        left: Math.round((spot.left - frame.left) / zoom), top: Math.round((spot.top - frame.top) / zoom), above,
    };
}
watch([selected, canvas, preview, isMobile, panel], () => nextTick(placeTools), { flush: 'post', deep: true });
useResizeObserver([editor, tools], () => placeTools());
useEventListener(window, 'resize', () => placeTools(), { passive: true });
useEventListener(window, 'scroll', () => placeTools(), { capture: true, passive: true });

/** Small menus open below their button, never under the editing bar, and take its name. */
const menu = (side: 'top' | 'bottom' = 'bottom') => ({
    side, sideOffset: 8,
    collisionPadding: { top: menuTop.value, right: 12, bottom: 12, left: 12 },
});

/** Toolbar menus open away from the block, so a previewed change stays in view. */
const toolMenu = computed(() => menu(toolsAt.value?.above ? 'top' : 'bottom'));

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
    offerUndo('Block removed');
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

function relocate(id: string, destination: { row: number; cell: number; index: number; insert?: true }) {
    const from = locate(canvas.value, id);
    const block = from && canvas.value.rows[from.row]?.cells[from.cell]?.blocks[from.index];
    const { row, cell, index, insert } = destination;
    if (!from || !block || (from.row === row && from.cell === cell && from.index === index)) return;
    animateReflow();
    change(`Moved ${blockLabel(block)} to row ${row + 1}, column group ${cell + 1}, position ${index + 1}.`, next => {
        next.rows[from.row]!.cells[from.cell]!.blocks.splice(from.index, 1);
        const destinationRow = next.rows[row]!;
        if (insert || !destinationRow.cells[cell]) destinationRow.cells.splice(cell, 0, { id: crypto.randomUUID(), span: 1, blocks: [] });
        destinationRow.cells[cell]!.blocks.splice(index, 0, block);
    });
    settle(id);
}
/** After a move the block stays selected; an open settings sheet stays open and keeps focus. */
function settle(id: string) {
    selectBlock(id, panel.value === 'block');
    if (!isMobile.value || !panel.value) focusBlock(id);
}
/** Moves a block one step in reading order. Into a neighbouring column it trades places, like dragging. */
function stepBlock(id: string, step: -1 | 1) {
    const place = locate(canvas.value, id);
    if (!place) return;
    const { row, cell, index } = place;
    const cells = canvas.value.rows[row]!.cells;
    const within = cells[cell]!.blocks[index + step];
    if (within) return swapBlocks(id, within.id);
    const neighbour = cells[cell + step];
    if (neighbour) {
        const other = neighbour.blocks.at(step > 0 ? 0 : -1);
        return other ? swapBlocks(id, other.id) : relocate(id, { row, cell: cell + step, index: 0 });
    }
    const next = canvas.value.rows[row + step];
    if (!next) return announce(step > 0 ? 'Already the last block.' : 'Already the first block.');
    const last = Math.max(0, next.cells.length - 1);
    relocate(id, step > 0 ? { row: row + step, cell: 0, index: 0 } : { row: row + step, cell: last, index: next.cells[last]?.blocks.length ?? 0 });
}
function startResize(event: PointerEvent, row: WorkspaceHomeRow, cell: WorkspaceHomeCell) {
    const handle = event.currentTarget as HTMLElement;
    const rowElement = handle.closest<HTMLElement>('.workspace-chat-home-row');
    const cellElement = handle.closest<HTMLElement>('.workspace-chat-home-cell');
    if (!rowElement || !cellElement) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    const style = getComputedStyle(rowElement);
    const tracks = style.gridTemplateColumns.split(' ').length;
    const gap = parseFloat(style.columnGap) || 0;
    const unit = (rowElement.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - gap * (tracks - 1)) / tracks;
    const left = cellElement.getBoundingClientRect().left;
    const zoom = rowElement.getBoundingClientRect().width / rowElement.offsetWidth || 1;
    const index = canvas.value.rows.findIndex(item => item.id === row.id);
    if (index < 0) return;
    // The projected cell may be narrower than the saved span. A click must not shrink it.
    const original = row.cells.find(item => item.id === cell.id)!.span;
    resizing.value = { row: index, cellId: cell.id, span: original };
    const move = (moved: PointerEvent) => {
        const snapped = Math.round(((moved.clientX - left) / zoom + gap) / (unit + gap));
        const span = snapped >= tracks && original > tracks
            ? original : Math.min(tracks, Math.max(1, snapped)) as WorkspaceHomeColumns;
        if (resizing.value?.span === span) return;
        animateReflow();
        resizing.value = { row: index, cellId: cell.id, span };
    };
    const finish = (event: PointerEvent) => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', finish);
        handle.removeEventListener('lostpointercapture', finish);
        const span = resizing.value?.span;
        resizing.value = undefined;
        if (event.type === 'pointerup' && span) resizeCell(index, cell.id, span);
        void nextTick(placeTools);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('lostpointercapture', finish);
}
function nudgeWidth(row: WorkspaceHomeRow, step: -1 | 1) {
    if (!selectionCell.value) return;
    const span = selectionCell.value.cell.span + step;
    if (span >= 1 && span <= row.columns) setWidth(span as WorkspaceHomeColumns);
}
function startDrag(event: DragEvent, id: string) {
    if (touch) { event.preventDefault(); return; }
    if (!event.dataTransfer) return;
    dragged.value = id;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
    // Show the whole block under the pointer, not the grip or the invisible hit area.
    const block = (event.target as HTMLElement).closest<HTMLElement>('.workspace-chat-home-block');
    if (block) {
        const box = block.getBoundingClientRect();
        event.dataTransfer.setDragImage(block, event.clientX - box.left, event.clientY - box.top);
    }
}
function dragTo(event: DragEvent, row: number, cell: number, index: number, insert?: true) {
    if (!dragged.value) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    draggingTo.value = { row, cell, index, insert };
}
/** The center swaps across columns. The two edges insert into the target stack. */
function overBlock(element: HTMLElement, y: number, id: string) {
    const from = locate(canvas.value, dragged.value);
    const to = locate(canvas.value, id);
    draggingTo.value = undefined;
    if (!from || !to || id === dragged.value) return;
    const sameStack = from.row === to.row && from.cell === to.cell;
    const box = element.getBoundingClientRect();
    const placement = blockDropTarget(box.top, box.height, y, sameStack);
    if (placement === 'swap') draggingTo.value = { ...to, swap: id };
    else {
        const index = to.index + Number(placement === 'after');
        if (!sameStack || (index !== from.index && index !== from.index + 1)) draggingTo.value = { ...to, index };
    }
}

// Do not claim a scrolling gesture. Only a stationary press lifts the block.
let hold: ReturnType<typeof setTimeout> | undefined;
let edgeFrame = 0;
let touch: { x: number; y: number } | undefined;
const liftedBlock = computed(() => {
    const at = locate(canvas.value, dragged.value);
    return at ? canvas.value.rows[at.row]!.cells[at.cell]!.blocks[at.index] : undefined;
});
const lift = shallowRef<{ x: number; y: number }>();
function touchStart(event: TouchEvent) {
    if (event.touches.length !== 1) return cancelTouch();
    const hit = (event.target as HTMLElement).closest('.home-block-hit, .home-block-handle');
    const id = hit?.closest<HTMLElement>('[data-block]')?.dataset.block;
    if (!id || preview.value || (isMobile.value && panel.value)) return;
    const point = event.touches[0]!;
    touch = { x: point.clientX, y: point.clientY };
    hold = setTimeout(() => {
        if (!touch) return;
        dragged.value = id;
        lift.value = { x: touch.x, y: touch.y };
        announce('Lifted block. Drop at an edge to stack, in the middle to swap, or in an empty slot to move.');
    }, 380);
}
function touchMove(event: TouchEvent) {
    if (!touch) return;
    const point = event.touches[0]!;
    const x = point.clientX;
    const y = point.clientY;
    if (!lift.value) {
        if (Math.hypot(x - touch.x, y - touch.y) > 8) cancelTouch();
        return;
    }
    event.preventDefault();
    lift.value = { x, y };
    updateTouchTarget();
}
function scrollNearEdge(y: number) {
    const scroller = editor.value?.closest('.chat-input-wrapper');
    if (!scroller) return false;
    const bottom = scroller.getBoundingClientRect().bottom;
    const step = y < menuTop.value + 32 ? -7 : y > bottom - 44 ? 7 : 0;
    if (!step) return false;
    const before = scroller.scrollTop;
    scroller.scrollTop += step;
    return scroller.scrollTop !== before;
}
function updateTouchTarget() {
    cancelAnimationFrame(edgeFrame);
    if (!lift.value) return;
    const { x, y } = lift.value;
    if (scrollNearEdge(y)) edgeFrame = requestAnimationFrame(updateTouchTarget);
    const target = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-block], [data-cell-add]');
    draggingTo.value = undefined;
    if (!target || !editor.value?.contains(target)) return;
    if (target.dataset.block) overBlock(target, y, target.dataset.block);
    else if (target.dataset.cellAdd) {
        const [r, c, empty] = target.dataset.cellAdd.split('-');
        const row = Number(r), cell = Number(c);
        const index = empty ? 0 : canvas.value.rows[row]?.cells[cell]?.blocks.length ?? 0;
        draggingTo.value = { row, cell, index, insert: empty ? true : undefined };
    }
}
function cancelTouch() {
    clearTimeout(hold);
    cancelAnimationFrame(edgeFrame);
    touch = undefined;
    if (lift.value) endDrag();
    lift.value = undefined;
}
function touchEnd(event: TouchEvent) {
    if (touch && lift.value && Math.hypot(lift.value.x - touch.x, lift.value.y - touch.y) < 8 && !draggingTo.value) {
        event.preventDefault();
        selectBlock(dragged.value, true);
        quickActions.value = isMobile.value;
    } else if (lift.value) drop(event);
    cancelTouch();
}
useEventListener(window, 'blur', cancelTouch);
onBeforeUnmount(cancelTouch);
function endDrag() {
    dragged.value = '';
    draggingTo.value = undefined;
}
function drop(event: DragEvent | TouchEvent) {
    event.preventDefault();
    const position = draggingTo.value;
    const id = dragged.value;
    endDrag();
    if (!position || !id) return;
    if (position.swap) return swapBlocks(id, position.swap);
    const from = locate(canvas.value, id);
    const earlier = !position.insert && from?.row === position.row && from.cell === position.cell && from.index < position.index;
    relocate(id, { ...position, index: position.index - Number(earlier) });
}
function swapBlocks(id: string, other: string) {
    const a = locate(canvas.value, id);
    const b = locate(canvas.value, other);
    if (!a || !b) return;
    const first = canvas.value.rows[a.row]!.cells[a.cell]!.blocks[a.index]!;
    const second = canvas.value.rows[b.row]!.cells[b.cell]!.blocks[b.index]!;
    animateReflow();
    change(`Swapped ${blockLabel(first) || 'empty text'} with ${blockLabel(second) || 'empty text'}.`, next => {
        next.rows[a.row]!.cells[a.cell]!.blocks[a.index] = second;
        next.rows[b.row]!.cells[b.cell]!.blocks[b.index] = first;
    });
    settle(id);
}
function replaceWidget() {
    const location = locate(canvas.value, selected.value);
    if (location) target.value = { row: location.row, cell: location.cell, replace: selected.value };
}

function updateCopy(id: string, text: string, field: CopyField = 'text') {
    if (selected.value === id) pendingCopy.value = { id, field, text };
}
/** A shortcut's label or description, including text still being typed. */
function shortcutCopy(id: string, field: string, text: string | false) {
    const edit = pendingCopy.value;
    return edit?.id === id && edit.field === field ? edit.text : text || '';
}

// Catch Escape before TemplateEditableText blurs and commits the field.
function cancelCopy(event: KeyboardEvent, id: string) {
    if (event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    pendingCopy.value = undefined;
    (event.currentTarget as HTMLElement).blur();
    focusBlock(id);
}

function finishCopy() {
    const edit = pendingCopy.value;
    if (!edit) return;
    pendingCopy.value = undefined;
    updateBlock(edit.field === 'text' ? 'Updated text.' : 'Updated the shortcut.', block => {
        if (edit.field === 'text' && isText(block)) block.text = edit.text;
        // Cleared shortcut text falls back to the theme's wording.
        else if (edit.field !== 'text' && block.kind === 'action') block[edit.field] = edit.text || undefined;
    }, edit.id);
}

function undo(redo = false) {
    finishCopy();
    if (redo ? !history.canRedo.value : !history.canUndo.value) return;
    recovery.value = '';
    if (redo) history.redo();
    else history.undo();
    if (!selectedBlock.value) clearSelection();
    widgetEditNotice.value = '';
    void persistDraft();
    announce(redo ? 'Redid the last change.' : 'Undid the last change.');
}
function keyboard(event: KeyboardEvent) {
    if (event.key === 'Escape' && !event.defaultPrevented) {
        if (event.target instanceof HTMLElement && event.target.closest('[contenteditable]')) return;
        event.preventDefault();
        if (rowDrag.value) return cancelRowDrag();
        if (panel.value) {
            const id = selected.value;
            clearSelection();
            if (id) focusBlock(id);
        } else if (insertRowAt.value !== undefined) insertRowAt.value = undefined;
        else if (!saving.value) open.value = false;
        return;
    }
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

// Published assets retire with their layout. A local upload still has its own bytes.
const missingArtwork = computed(() => {
    const current = state.value;
    if (!current || current.readFailed || conflict.value || !layout.value) return new Set<string>();
    const published = new Set(current.layout ? workspaceHomeAssetIds(current.layout) : []);
    return new Set(workspaceHomeAssetIds(layout.value).filter(id => !published.has(id) && !images.value[id]));
});

function removeMissingArtwork() {
    const missing = missingArtwork.value;
    change('Removed missing assets.', next => {
        for (const row of next.rows) for (const cell of row.cells) {
            cell.blocks = cell.blocks.filter(block => block.kind !== 'generated' || !missing.has(block.assetId));
        }
        for (const mode of ['light', 'dark'] as const) {
            const asset = next.backdrop?.[mode];
            if (next.backdrop && asset && missing.has(asset.assetId)) next.backdrop[mode] = null;
        }
        for (const row of next.rows) for (const cell of row.cells) for (const block of cell.blocks) {
            if (block.kind === 'artwork' && block.image && missing.has(block.image.assetId)) block.image = null;
        }
    });
}

async function resolveConflict(keep: boolean) {
    const request = generation;
    const scope = key.value;
    error.value = '';
    try {
        const current = await readPublished();
        if (request !== generation || !conflict.value || scope !== key.value) return;
        if (current.readFailed) throw new Error();
        if (keep) {
            const merged = reconcileHomeWidgets(canvas.value, current.layout);
            if (!merged.layout) {
                error.value = 'Make room for the published widgets in your draft, then try again.';
                return;
            }
            if (merged.retired.length && !window.confirm(
                'These widgets were replaced or removed: ' + merged.retired.join(', ') +
                '. Use their published versions and discard local settings for those widgets? Your other edits will stay.'
            )) return;
            if (merged.settings.length && !window.confirm(
                'Widget settings differ from the published version for ' + merged.settings.join(', ') +
                '. Keep your draft settings for those widgets?'
            )) return;
            if (merged.retired.length || merged.added) {
                replaceLayout(merged.layout);
                clearSelection();
                widgetEditNotice.value = 'Your draft now includes the latest published widgets. Review them before publishing.';
            }
        }
        state.value = current;
        baseRevision.value = current.revision;
        conflict.value = false;
        if (keep) await persistDraft();
        else {
            replaceLayout(current.layout);
            images.value = {};
            clearSelection();
            const discarded = localDraft;
            localDraft = undefined;
            if (scope) await deleteWorkspaceHomeDraft(scope, discarded);
        }
    } catch {
        if (request === generation) error.value = 'Could not reload the saved start screen. Try again.';
    }
}

async function publish() {
    const scope = key.value;
    const id = workspaceId.value;
    const userId = session.data.value?.session?.user?.id;
    const request = generation;
    if (!dirty.value || !scope || !id || !userId || saving.value || conflict.value || missingArtwork.value.size || !state.value?.canEdit || state.value.readFailed) return;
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
    const publishing = localDraft;
    saving.value = true;
    error.value = '';
    try {
        const settings = await $fetch<WorkspaceHomeSettings, '/api/workspaces/home'>('/api/workspaces/home', {
            method: 'POST',
            headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: {
                workspaceId: id, revision: baseRevision.value, layout: result?.data ?? null,
                ...(media.length && { uploads: media.map(([assetId, data]) => ({ id: assetId, data })) }),
            },
        });
        if (scope !== key.value || request !== generation) return;
        await deleteWorkspaceHomeDraft(scope, publishing).catch(() => {});
        if (scope !== key.value || request !== generation) return;
        session.applyWorkspaceHome({ userId, workspaceId: id }, settings);
        emit('published');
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

function resetToTheme() {
    if (layout.value === null) return;
    clearSelection();
    layout.value = null;
    record('Reset to the workspace theme. Publish to apply.');
    offerUndo('Theme restored');
}

function emptyHome() {
    clearSelection();
    layout.value = { version: 1, rows: [] };
    record('Cleared the start screen. Undo restores the previous layout.');
    offerUndo('Layout cleared');
}

function actionField(field: 'label' | 'description' | 'icon', value?: string) {
    updateBlock('Updated the action.', block => {
        if (block.kind === 'action') block[field] = value;
    });
}
const numericWidgetAsset = computed(() => {
    const block = selectedBlock.value;
    return block?.kind === 'generated' && block.fields.some(field => field.type === 'number') ? block.assetId : undefined;
});
const minutes = shallowRef<Set<string>>();
const timerReadFailed = ref(false);
watch([numericWidgetAsset, key], async ([asset, scope], _, cleanup) => {
    minutes.value = undefined;
    timerReadFailed.value = false;
    if (!asset || !scope) return;
    const controller = new AbortController();
    cleanup(() => controller.abort());
    try {
        const html = await $fetch<string, string>(workspaceHomeAssetPath(asset), {
            responseType: 'text', signal: controller.signal,
        });
        if (!controller.signal.aborted) minutes.value = timerFields(html);
    } catch {
        if (!controller.signal.aborted) timerReadFailed.value = true;
    }
}, { flush: 'sync' });

function generatedSetting(index: number, event: Event) {
    const input = event.target as HTMLInputElement;
    const value = input.value;
    const block = selectedBlock.value;
    const field = block?.kind === 'generated' && block.fields[index];
    if (!field) return;
    if (field.type === 'number' && (!minutes.value || (minutes.value.has(field.key) && !validTimerMinutes(value)))) {
        input.value = field.value;
        rejection = error.value = 'Enter a timer duration between 1 and 1440 minutes.';
        announce(rejection);
        return;
    }
    updateBlock('Updated the widget setting.', block => {
        if (block.kind === 'generated' && block.fields[index]) block.fields[index].value = value;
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
    if (block.kind === 'heading') return (block.text ?? appearance.value?.heading) || '';
    if (block.kind === 'text') return (block.text ?? appearance.value?.description) || '';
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
function cellIndex(row: number, cell: WorkspaceHomeCell) {
    return canvas.value.rows[row]!.cells.findIndex(item => item.id === cell.id);
}

const isText = (block: WorkspaceHomeBlock) => block.kind === 'heading' || block.kind === 'text';
const editingText = (block: WorkspaceHomeBlock) => selected.value === block.id && isText(block);
// Empty text shows its placeholder in place, so it never turns into an invisible block.
const inlineText = (block: WorkspaceHomeBlock) => editingText(block) || isText(block) && !textValue(block);
/** The shortcut whose label and description are typed on the card (desktop). */
const editingAction = computed(() => !isMobile.value && selectedBlock.value?.kind === 'action' ? selected.value : undefined);
const typingOnCanvas = (block: WorkspaceHomeBlock) => editingText(block) || editingAction.value === block.id;
const shownIcons = computed(() => {
    const term = iconQuery.value.trim().toLowerCase().replace(/\s+/g, '-');
    return term ? shortcutIcons.filter(name => name.includes(term)) : shortcutIcons;
});
/** Transient resize and icon previews never enter the draft or undo history. */
const shown = computed(() => {
    const icon = previewIcon.value;
    const width = resizing.value;
    if (width) {
        const draft = copy(canvas.value);
        applyWidth(draft.rows[width.row]!, width.cellId, width.span);
        return draft;
    }
    if (!icon) return canvas.value;
    return { ...canvas.value, rows: canvas.value.rows.map(row => ({ ...row, cells: row.cells.map(cell => ({
        ...cell, blocks: cell.blocks.map(block => block.id === selected.value && block.kind === 'action' ? { ...block, icon } : block),
    })) })) };
});
function closeIcons() {
    previewIcon.value = '';
    iconQuery.value = '';
}
function kindName(block: WorkspaceHomeBlock) {
    switch (block.kind) {
        case 'generated': return block.title;
        case 'heading': return 'Heading';
        case 'text': return 'Text';
        case 'artwork': return 'Artwork';
        case 'action': return 'Shortcut';
        case 'widget': return blockLabel(block);
    }
}
function kindIcon(block: WorkspaceHomeBlock): string {
    if (block.kind === 'widget') {
        const icon = widgets.value.find(widget => widget.pluginId === block.pluginId && widget.id === block.widgetId)?.icon;
        return icon ? icon.replace('lucide:', 'i-lucide-') : 'i-lucide-puzzle';
    }
    if (block.kind === 'action') {
        return builtins.find(item => item.kind === 'action' && item.actionId === block.actionId)?.icon ?? 'i-lucide-mouse-pointer-click';
    }
    return builtins.find(item => item.kind === block.kind)?.icon ?? 'i-lucide-square';
}
const status = computed(() => {
    if (conflict.value) return { tone: 'warning', label: 'Draft out of date' };
    if (dirty.value) return { tone: 'draft', label: 'Unpublished changes' };
    if (!state.value?.layout) return null;
    return { tone: 'idle', label: 'Matches published version' };
});
const moreItems = computed(() => [[
    ...isMobile.value ? [{ label: 'Backdrop', icon: 'i-lucide-wallpaper', onSelect: () => { clearSelection(); panel.value = 'backdrop'; } }] : [],
    { label: 'Reset to theme', icon: 'i-lucide-rotate-ccw', disabled: layout.value === null, onSelect: resetToTheme },
    {
        label: 'Clear layout', icon: 'i-lucide-eraser', color: 'error' as const,
        disabled: !!layout.value && !layout.value.rows.length && layout.value.backdrop === undefined, onSelect: emptyHome,
    },
]]);
onMounted(() => { announce('Editing the start screen. Select anything to change it.'); });
</script>

<template>
    <div
        ref="editor" class="home-edit chat-empty-state" :class="{ 'home-edit--preview': preview, 'home-edit--dragging': !!dragged }"
        :style="sheetSpace ? { paddingBottom: sheetSpace + 'px' } : undefined"
        :data-layout="appearance?.layout ?? 'cards'" @dragover="draggingTo = undefined"
        @touchstart.passive="touchStart" @touchmove="touchMove" @touchend="touchEnd" @touchcancel="cancelTouch"
        role="region" aria-label="Customize start screen" @keydown="keyboard"
    >
        <div role="status" aria-live="polite" class="sr-only">{{ notice }}</div>
        <div v-if="recovery && !panel && !preview" class="home-recovery">
            {{ recovery }}
            <UButton variant="link" color="primary" @click="undo()">Undo</UButton>
        </div>
        <Teleport to="body">
            <div v-if="lift && liftedBlock" class="home-lift" aria-hidden="true"
                :style="{ left: lift.x + 'px', top: lift.y + 'px' }">
                <UIcon :name="kindIcon(liftedBlock)" />
                <span>{{ blockLabel(liftedBlock) || kindName(liftedBlock) }}</span>
            </div>
        </Teleport>
        <DefinePresets v-slot="{ at }">
            <div class="home-presets" :class="{ 'home-presets--end': at === canvas.rows.length }" role="group" aria-label="Choose a row layout">
                <div class="home-presets-header">
                    <span>New row</span>
                    <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-x" aria-label="Cancel adding a row" @click="insertRowAt = undefined" />
                </div>
                <div class="home-presets-grid">
                    <button
                        v-for="count in columns" :key="count" type="button" class="home-preset"
                        :data-row-preset="count === 1 ? '' : undefined" @click="addRow(at, count)"
                    >
                        <span aria-hidden="true" class="home-preset-diagram"><i v-for="track in count" :key="track" /></span>
                        {{ count }} {{ count === 1 ? 'column' : 'columns' }}
                    </button>
                </div>
            </div>
        </DefinePresets>
        <DefineBackdrop>
            <section class="home-sheet-section">
                <h4>Image</h4>
                <div v-for="mode in (['light', 'dark'] as const)" :key="mode" class="home-sheet-line">
                    <span class="home-sheet-line-label">
                        <UIcon :name="mode === 'light' ? 'i-lucide-sun' : 'i-lucide-moon'" aria-hidden="true" />
                        {{ mode === 'light' ? 'Light mode' : 'Dark mode' }}
                    </span>
                    <UButton size="sm" color="neutral" variant="soft" :aria-label="'Upload ' + mode + ' mode image'" :disabled="uploading || !state?.canUploadArtwork" @click="chooseMedia({ mode })">Upload</UButton>
                    <UDropdownMenu :items="[[
                        { label: 'Hide image', icon: 'i-lucide-eye-off', onSelect: () => backdrop(value => { value[mode] = null; }) },
                        { label: 'Use theme image', icon: 'i-lucide-rotate-ccw', onSelect: () => backdrop(value => { delete value[mode]; }) },
                    ]]">
                        <UButton size="sm" icon="i-lucide-ellipsis" color="neutral" variant="ghost" :aria-label="mode + ' mode image options'" />
                    </UDropdownMenu>
                </div>
            </section>
            <section class="home-sheet-section">
                <h4>Tint</h4>
                <TemplateColorField
                    label="Backdrop tint" fallback="#171717" :model-value="canvas.backdrop?.color"
                    @update:model-value="backdrop(value => { value.color = $event; })"
                />
                <label class="home-field">
                    <span>Strength <output>{{ Math.round((canvas.backdrop?.opacity ?? 0.45) * 100) }}%</output></span>
                    <input type="range" min="0" max="1" step="0.05" :value="canvas.backdrop?.opacity ?? 0.45" @change="backdrop(value => { value.opacity = Number(fieldValue($event)); })" />
                </label>
            </section>
            <div class="home-sheet-actions">
                <UButton color="neutral" variant="soft" icon="i-lucide-rotate-ccw" @click="change('Restored the theme backdrop.', next => { delete next.backdrop; })">Use theme backdrop</UButton>
                <UButton color="neutral" variant="ghost" icon="i-lucide-eye-off" @click="change('Hid the backdrop.', next => { next.backdrop = null; })">Hide backdrop</UButton>
            </div>
        </DefineBackdrop>
        <DefineRowStyle>
            <template v-if="styledRow">
                <section class="home-sheet-section">
                    <h4>Background</h4>
                    <div class="home-surfaces" role="group" aria-label="Row background">
                        <button
                            v-for="option in surfaces" :key="option.label" type="button" class="home-surface"
                            :aria-pressed="styledRow.row.style?.surface === option.value"
                            @click="setRowStyle('surface', option.value, option.label)"
                        >
                            <span class="home-surface-swatch" :data-swatch="option.value ?? 'theme'" aria-hidden="true" />
                            {{ option.label }}
                        </button>
                    </div>
                </section>
                <section class="home-sheet-section">
                    <h4>Spacing</h4>
                    <div class="home-seg home-seg--fill" role="group" aria-label="Row spacing">
                        <button
                            v-for="option in spacings" :key="option.label" type="button" class="flex-1"
                            :aria-pressed="styledRow.row.style?.spacing === option.value"
                            @click="setRowStyle('spacing', option.value, option.label)"
                        >{{ option.label }}</button>
                    </div>
                </section>
                <UButton v-if="canFitRow" color="neutral" variant="soft" icon="i-lucide-columns-2"
                    class="justify-center" @click="fitStyledRow">Fit to row</UButton>
                <section v-if="occupiedCells.length === 2" class="home-sheet-section">
                    <h4>Column widths</h4>
                    <div class="home-seg home-seg--fill home-splits" role="group" aria-label="Column widths">
                        <button v-for="option in splits" :key="option.label" type="button"
                            :aria-pressed="styledRow.row.columns === option.widths[0] + option.widths[1] && occupiedCells.every((cell, i) => cell.span === option.widths[i])"
                            @click="setSplit(option)">
                            <span class="home-mini-diagram" aria-hidden="true"><i v-for="(width, i) in option.widths" :key="i" :style="{ flex: width }" /></span>
                            {{ option.label }}
                        </button>
                    </div>
                </section>
                <section v-if="styledRow.row.columns > 1" class="home-sheet-section">
                    <h4>Vertical alignment</h4>
                    <div class="home-seg home-seg--fill" role="group" aria-label="Vertical alignment">
                        <button v-for="option in alignments" :key="option.label" type="button"
                            :aria-pressed="styledRow.row.style?.align === option.value"
                            @click="setRowStyle('align', option.value, option.label)">{{ option.label }}</button>
                    </div>
                </section>
            </template>
        </DefineRowStyle>
        <DefineTextColor>
            <template v-if="selectedBlock && (selectedBlock.kind === 'heading' || selectedBlock.kind === 'text')">
                <TemplateColorField
                    label="Text color" fallback="#171717" :model-value="selectedBlock.color"
                    @update:model-value="updateBlock('Updated text color.', block => { if (block.kind === 'heading' || block.kind === 'text') block.color = $event; })"
                />
                <div v-if="selectedBlock.color" class="home-contrast">
                    <span v-for="(background, mode) in textSurfaces" :key="mode" :style="{ background }">
                        <b :style="{ color: selectedBlock.color }">Aa</b>
                        <small :style="{ color: mode === 'light' ? '#171717' : '#ffffff' }">{{ mode === 'light' ? 'Light' : 'Dark' }}</small>
                    </span>
                    <p v-if="hardToRead(selectedBlock).length" role="status">
                        Low contrast on {{ hardToRead(selectedBlock).join(' and ') }} surfaces.
                        <UButton size="sm" color="neutral" variant="link" @click="updateBlock('Using automatic text color.', block => { if (block.kind === 'heading' || block.kind === 'text') delete block.color; })">Use automatic color</UButton>
                    </p>
                </div>
            </template>
        </DefineTextColor>
        <DefineIconPicker>
            <div class="home-icons">
                <UInput v-model="iconQuery" icon="i-lucide-search" size="sm" placeholder="Search icons" aria-label="Search icons" class="w-full" />
                <div v-if="shownIcons.length" class="home-icon-grid" role="group" aria-label="Icons">
                    <UTooltip v-for="name in shownIcons" :key="name" :text="name.replaceAll('-', ' ')" :delay-duration="400">
                        <button
                            type="button" class="home-icon-option" :aria-label="name.replaceAll('-', ' ')"
                            :aria-pressed="selectedBlock?.kind === 'action' && selectedBlock.icon === 'lucide:' + name"
                            @pointerenter="previewIcon = 'lucide:' + name" @pointerleave="previewIcon = ''"
                            @click="actionField('icon', 'lucide:' + name)"
                        ><UIcon :name="'i-lucide-' + name" aria-hidden="true" /></button>
                    </UTooltip>
                </div>
                <p v-else class="home-icons-empty">No icons match “{{ iconQuery }}”.</p>
            </div>
        </DefineIconPicker>
        <DefineWidgetSettings>
            <template v-if="selectedBlock?.kind === 'widget'">
                <label v-for="setting in selectedWidget?.settings ?? []" :key="setting.id" class="home-field">
                    <span>{{ setting.label }}</span>
                    <select class="home-select" :value="selectedBlock.settings?.[setting.id] ?? ''" @change="widgetSetting(setting.id, $event)">
                        <option value="">App default</option>
                        <option v-for="option in setting.choices" :key="option.value" :value="option.value">{{ option.label }}</option>
                    </select>
                </label>
            </template>
            <template v-if="selectedBlock?.kind === 'generated'">
                <label v-for="(field, index) in selectedBlock.fields" :key="field.key" class="home-field">
                    <span>{{ field.label }}</span>
                    <input class="home-select" :type="field.type" :value="field.value" maxlength="250"
                        :disabled="field.type === 'number' && !minutes"
                        :min="minutes?.has(field.key) ? 1 : undefined" :max="minutes?.has(field.key) ? 1440 : undefined"
                        :step="field.type === 'number' ? 'any' : undefined" @change="generatedSetting(index, $event)" />
                    <span v-if="field.type === 'number' && timerReadFailed" role="alert">Could not load number settings. Reselect the widget to retry.</span>
                </label>
            </template>
        </DefineWidgetSettings>
        <DefineWidth>
            <div v-if="selectionCell && selectionCell.row.columns > 1" class="home-width" role="group" aria-label="Resize">
                <span>Width</span>
                <button v-for="n in selectionCell.row.columns" :key="n" type="button"
                    :aria-label="n + (n === 1 ? ' column' : ' columns')" :aria-pressed="selectionCell.cell.span === n"
                    @click="setWidth(n as WorkspaceHomeColumns)">{{ n }}</button>
            </div>
            <p
                v-if="isMobile && selectionCell && selectionCell.row.columns > 1 && selectionCell.row.cells.some(cell => cell.blocks.some(block => block.kind === 'action'))"
                class="home-sheet-subtitle min-[480px]:hidden"
            >
                Shortcuts stack here. Width applies on larger screens.
            </p>
        </DefineWidth>
        <DefineSheet>
                <header class="home-sheet-header">
                    <span class="home-sheet-icon" aria-hidden="true">
                        <UIcon :name="panel === 'backdrop' ? 'i-lucide-wallpaper' : panel === 'row' ? 'i-lucide-palette' : selectedBlock ? kindIcon(selectedBlock) : 'i-lucide-square'" />
                    </span>
                    <div class="min-w-0 flex-1">
                        <h3 class="home-sheet-title">{{ panel === 'backdrop' ? 'Backdrop' : panel === 'row' ? 'Row ' + ((styledRow?.index ?? 0) + 1) : selectedBlock ? kindName(selectedBlock) : '' }}</h3>
                        <p v-if="!quickActions && selectedBlock && isText(selectedBlock)" class="home-sheet-subtitle">Type directly on the screen.</p>
                        <p v-else-if="panel === 'backdrop'" class="home-sheet-subtitle">Behind everything on the start screen.</p>
                        <p v-else-if="panel === 'row'" class="home-sheet-subtitle">The box around this row and the space inside it.</p>
                    </div>
                    <UButton icon="i-lucide-x" color="neutral" variant="ghost" aria-label="Close element controls" @click="clearSelection" />
                </header>

                <div class="home-sheet-body">
                    <template v-if="panel === 'backdrop'">
                        <ReuseBackdrop />
                    </template>

                    <template v-else-if="panel === 'row' && styledRow">
                        <ReuseRowStyle />
                    </template>

                    <template v-else-if="selectedBlock">
                        <section class="home-sheet-section">
                            <h4>Arrange</h4>
                            <div class="home-sheet-grid">
                                <UButton color="neutral" variant="soft" icon="i-lucide-arrow-up" @click="stepBlock(selected, -1)">Move up</UButton>
                                <UButton color="neutral" variant="soft" icon="i-lucide-arrow-down" @click="stepBlock(selected, 1)">Move down</UButton>
                                <UButton color="neutral" variant="soft" icon="i-lucide-copy" :disabled="blockCount >= maxBlocks" @click="duplicateBlock">Duplicate</UButton>
                                <UButton v-if="selectedBlock.kind === 'widget'" color="neutral" variant="soft" icon="i-lucide-repeat-2" @click="replaceWidget">Replace</UButton>
                            </div>
                            <ReuseWidth />
                        </section>
                        <section v-if="quickActions" class="home-sheet-section">
                            <UButton block color="neutral" variant="soft" icon="i-lucide-pencil" @click="isText(selectedBlock) ? tapBlock(selectedBlock) : quickActions = false">Edit {{ kindName(selectedBlock).toLowerCase() }}</UButton>
                        </section>
                        <section v-else-if="selectedBlock.kind === 'heading' || selectedBlock.kind === 'text'" class="home-sheet-section">
                            <h4>Style</h4>
                            <ReuseTextColor />
                            <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-rotate-ccw" class="justify-self-start -ms-2.5" @click="updateBlock('Restored the theme text.', block => { if (block.kind === 'heading' || block.kind === 'text') delete block.text; })">Use theme text</UButton>
                        </section>
                        <section v-else-if="selectedBlock.kind === 'artwork'" class="home-sheet-section">
                            <h4>Image</h4>
                            <div class="flex flex-wrap gap-2">
                                <UButton color="neutral" variant="soft" icon="i-lucide-upload" :disabled="uploading || !state?.canUploadArtwork" @click="chooseMedia({ blockId: selected })">Replace image</UButton>
                                <UButton color="neutral" variant="ghost" icon="i-lucide-rotate-ccw" @click="updateBlock('Restored theme artwork.', block => { if (block.kind === 'artwork') { delete block.image; delete block.alt; } })">Use theme art</UButton>
                                <UButton color="neutral" variant="ghost" icon="i-lucide-eye-off" @click="updateBlock('Hid artwork.', block => { if (block.kind === 'artwork') block.image = null; })">Hide</UButton>
                            </div>
                            <label class="home-field">
                                <span>Description for screen readers</span>
                                <UInput :model-value="selectedBlock.alt" maxlength="250" placeholder="What the image shows" @change="updateBlock('Updated alternative text.', block => { if (block.kind === 'artwork') block.alt = fieldValue($event); })" />
                            </label>
                        </section>
                        <section v-else-if="selectedBlock.kind === 'action'" class="home-sheet-section">
                            <div class="home-sheet-line justify-between">
                                <h4>Content</h4>
                                <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-rotate-ccw" class="-me-2.5" @click="updateBlock('Restored the theme action.', block => { if (block.kind === 'action') { delete block.label; delete block.description; delete block.icon; } })">Use theme defaults</UButton>
                            </div>
                            <label class="home-field">
                                <span>Label</span>
                                <UInput :model-value="selectedBlock.label" :placeholder="blockLabel(selectedBlock)" maxlength="120" @change="actionField('label', fieldValue($event) || undefined)" />
                            </label>
                            <label class="home-field">
                                <span>Description</span>
                                <UInput :model-value="selectedBlock.description" placeholder="Theme default" maxlength="300" @change="actionField('description', fieldValue($event) || undefined)" />
                            </label>
                            <details class="home-field home-icon-details">
                                <summary>Change icon</summary>
                                <ReuseIconPicker />
                            </details>
                        </section>
                        <section v-else-if="hasWidgetSettings" class="home-sheet-section">
                            <h4>Display</h4>
                            <ReuseWidgetSettings />
                        </section>

                    </template>
                </div>
                <footer v-if="panel === 'block' && selectedBlock" class="home-sheet-footer">
                    <UButton color="error" variant="soft" icon="i-lucide-trash-2" block @click="removeBlock">Remove</UButton>
                </footer>
        </DefineSheet>
        <input ref="fileInput" type="file" accept="image/jpeg,image/png,image/webp" hidden @change="upload" />
        <WorkspaceChatHomeBackdrop
            class="home-edit-backdrop"
            :backdrop="canvas.backdrop" :appearance="appearance" :media-variants="mediaVariants"
            :draft-images="images"
        />

        <!-- Floating edit bar: everything that affects the whole screen. -->
        <div class="home-edit-bar" role="toolbar" aria-label="Start screen editing">
            <span v-if="loading || status" class="home-edit-status" :data-tone="status?.tone">
                <span class="home-edit-status-dot" aria-hidden="true" />
                <span class="home-edit-status-label home-label">{{ loading ? 'Loading…' : status?.label }}</span>
            </span>
            <div class="home-seg" role="group" aria-label="Editor view">
                <button type="button" :aria-pressed="!preview" @click="preview = false">
                    <UIcon name="i-lucide-pencil" aria-hidden="true" /><span class="home-label">Edit</span>
                </button>
                <button type="button" :aria-pressed="preview" @click="preview = true; clearSelection()">
                    <UIcon name="i-lucide-eye" aria-hidden="true" /><span class="home-label">Preview</span>
                </button>
            </div>
            <!-- Edit tools stay in place (dimmed) during preview so the bar keeps its width. -->
            <div class="home-edit-tools" :inert="preview || !state?.canEdit || state.readFailed">
                <span class="home-edit-divider" aria-hidden="true" />
                <UTooltip text="Undo" :kbds="['meta', 'z']">
                    <UButton icon="i-lucide-undo-2" color="neutral" variant="ghost" aria-label="Undo layout change" class="home-bar-icon" :disabled="!history.canUndo.value" @click="undo()" />
                </UTooltip>
                <UTooltip text="Redo" :kbds="['meta', 'shift', 'z']">
                    <UButton icon="i-lucide-redo-2" color="neutral" variant="ghost" aria-label="Redo layout change" class="home-bar-icon" :disabled="!history.canRedo.value" @click="undo(true)" />
                </UTooltip>
                <UPopover
                    v-if="!isMobile" :open="panel === 'backdrop'" :content="{ ...menu(), align: 'start' }"
                    @update:open="(value: boolean) => { if (value) { clearSelection(); panel = 'backdrop'; } else if (panel === 'backdrop') panel = undefined; }"
                >
                    <UButton
                        icon="i-lucide-wallpaper" color="neutral" :variant="panel === 'backdrop' ? 'soft' : 'ghost'"
                        class="home-edit-label-button" :aria-pressed="panel === 'backdrop'"
                    ><span class="home-label">Backdrop</span></UButton>
                    <template #content><div class="home-menu"><ReuseBackdrop /></div></template>
                </UPopover>
                <UDropdownMenu :items="moreItems" :content="{ align: 'end' }">
                    <UButton icon="i-lucide-ellipsis" color="neutral" variant="ghost" aria-label="More layout options" class="home-bar-icon" />
                </UDropdownMenu>
            </div>
            <span class="home-edit-divider" aria-hidden="true" />
            <UTooltip text="Close. Your draft stays on this device.">
                <UButton color="neutral" variant="ghost" aria-label="Close editor" :icon="isMobile ? 'i-lucide-x' : undefined" :square="isMobile" class="home-bar-icon" :disabled="saving" @click="open = false">{{ isMobile ? '' : 'Close' }}</UButton>
            </UTooltip>
            <UButton
                class="home-publish" aria-label="Publish" icon="i-lucide-send"
                :disabled="!state?.canEdit || state.readFailed || !dirty || conflict || missingArtwork.size > 0 || loading || uploading || saving"
                @click="finishCopy(); confirm = true"
            ><span class="home-publish-label">Publish</span></UButton>
        </div>

        <!-- Only things that need the owner's attention appear here. -->
        <div class="home-edit-notices">
            <div v-if="error" class="home-callout" data-tone="error" role="alert">
                <UIcon name="i-lucide-circle-alert" aria-hidden="true" />
                <span>{{ error }}</span>
                <UButton v-if="!state || state.readFailed" size="sm" color="neutral" variant="soft" @click="load">Try again</UButton>
            </div>
            <div v-if="conflict" class="home-callout" data-tone="warning" role="alert">
                <UIcon name="i-lucide-git-compare" aria-hidden="true" />
                <span>Another version was published. This device still has your draft.</span>
                <UButton size="sm" color="neutral" variant="soft" @click="resolveConflict(true)">Keep my draft</UButton>
                <UButton size="sm" color="neutral" variant="ghost" @click="resolveConflict(false)">Reload saved version</UButton>
            </div>
            <div v-if="missingArtwork.size" class="home-callout" data-tone="warning" role="alert">
                <span>Some artwork was removed from the published screen or a widget was replaced. Replace or remove it before publishing. Your other edits will stay.</span>
                <UButton size="sm" color="neutral" variant="soft" @click="removeMissingArtwork">Remove missing artwork and widgets</UButton>
            </div>
            <p v-if="draftWarning" class="home-callout" role="status">
                <UIcon name="i-lucide-hard-drive" aria-hidden="true" /><span>{{ draftWarning }}</span>
            </p>
            <p v-if="widgetEditNotice" class="home-callout" role="status">
                <UIcon name="i-lucide-info" aria-hidden="true" /><span>{{ widgetEditNotice }}</span>
            </p>
            <p v-if="state && !state.canEdit && !state.readFailed" class="home-callout" role="status">
                <UIcon name="i-lucide-lock" aria-hidden="true" />
                <span>This workspace provider does not support start screen publishing.</span>
            </p>
        </div>

        <WorkspaceChatHome
            v-if="state && !state.readFailed"
            :layout="shown" :preview-workspace-id="workspaceId" :appearance="appearance" :media-variants="mediaVariants"
            :draft-images="images" :editing="!preview" :preview="preview"
            :available-actions="availableActions" owner
            :override-block="inlineText" :editing-action="editingAction"
        >
            <template #action-text="{ block, field, text }">
                <TemplateEditableText
                    :key="rejectedEdits" class="home-inline-text"
                    :value="shortcutCopy(block.id, field, text)"
                    :label="field === 'label' ? 'Shortcut label' : 'Shortcut description'"
                    :placeholder="field === 'label' ? 'Shortcut name' : 'Add a description'" :maxlength="field === 'label' ? 120 : 300"
                    editable @update="updateCopy(block.id, $event, field as CopyField)" @focusout="finishCopy"
                    @keydown.esc.capture="cancelCopy($event, block.id)"
                />
            </template>
            <template #block="{ block }">
                <TemplateEditableText
                    v-if="block.kind === 'heading' || block.kind === 'text'"
                    :tag="block.kind === 'heading' ? 'h1' : 'p'"
                    class="home-inline-text"
                    :class="block.kind === 'heading' ? 'chat-empty-heading workspace-chat-home-heading' : 'chat-empty-description workspace-chat-home-copy'"
                    :style="{ color: block.color }"
                    :key="rejectedEdits"
                    :value="pendingCopy?.id === block.id ? pendingCopy.text : textValue(block)"
                    :label="block.kind === 'heading' ? 'Heading' : 'Text'"
                    placeholder="Add your text here" :maxlength="2000" :multiline="block.kind === 'text'"
                    editable @update="updateCopy(block.id, $event)" @focusout="finishCopy"
                    @keydown.esc.capture="cancelCopy($event, block.id)"
                />
            </template>

            <template #before-row="{ row, index }">
                <ReusePresets v-if="insertRowAt === index" :at="index" />
                <!-- Row controls and the add-row-above line share one line, so neither runs under the other. -->
                <div class="home-row-head" :class="{
                    'is-moving': rowDrag?.from === index,
                    'drop-before': rowDrag && rowDrag.gap === index && rowDrag.from > index,
                    'drop-after': rowDrag && rowDrag.gap === index + 1 && rowDrag.from < index,
                }">
                    <div class="home-row-chrome" :data-row="index" :class="{ 'is-covered': !!toolsAt && !dragged && !resizing && coveredRows.includes(index) }">
                        <div v-if="canvas.rows.length > 1" class="home-row-move" role="group" :aria-label="'Move row ' + (index + 1)">
                            <button type="button" data-move="grip"
                                :aria-label="'Reorder row ' + (index + 1)" title="Drag row or use the up and down arrow keys"
                                @pointerdown="startRowDrag($event, index)" @pointermove="overRow" @pointerup="dropRow"
                                @lostpointercapture="cancelRowDrag" @pointercancel="cancelRowDrag"
                                @keydown.up.prevent="moveRow(index, index - 1)" @keydown.down.prevent="moveRow(index, index + 1)">
                                <UIcon name="i-lucide-grip-vertical" aria-hidden="true" />
                                <span class="home-row-name">Row {{ index + 1 }}</span>
                            </button>
                            <button type="button" data-move="up" title="Move row up" :disabled="index === 0"
                                :aria-label="'Move row ' + (index + 1) + ' up'" @click="moveRow(index, index - 1, 'up')">
                                <UIcon name="i-lucide-chevron-up" aria-hidden="true" />
                            </button>
                            <button type="button" data-move="down" title="Move row down" :disabled="index === canvas.rows.length - 1"
                                :aria-label="'Move row ' + (index + 1) + ' down'" @click="moveRow(index, index + 1, 'down')">
                                <UIcon name="i-lucide-chevron-down" aria-hidden="true" />
                            </button>
                        </div>
                        <span v-else class="home-row-name">Row 1</span>
                        <div class="home-seg home-seg--small" role="group" :aria-label="'Columns in row ' + (index + 1)">
                            <UTooltip v-for="count in columns" :key="count" :text="count + (count === 1 ? ' column' : ' columns')">
                                <button
                                    type="button" :aria-pressed="row.columns === count"
                                    :aria-label="count + (count === 1 ? ' column' : ' columns') + ' in row ' + (index + 1)"
                                    @click="resizeRow(index, count)"
                                ><span aria-hidden="true" class="home-mini-diagram"><i v-for="track in count" :key="track" /></span></button>
                            </UTooltip>
                        </div>
                        <!-- A small menu on desktop; the settings sheet on phones. -->
                        <UPopover
                            :open="!isMobile && panel === 'row' && styledRowId === row.id" :content="{ ...menu(), align: 'start' }"
                            @update:open="(value: boolean) => { if (value) styleRow(row.id); else if (panel === 'row') clearSelection(); }"
                        >
                            <UTooltip text="Row style">
                                <button
                                    type="button" class="home-row-remove" :class="{ 'is-active': panel === 'row' && styledRowId === row.id }"
                                    :aria-label="'Style row ' + (index + 1)" :aria-pressed="panel === 'row' && styledRowId === row.id"
                                ><UIcon name="i-lucide-palette" aria-hidden="true" /></button>
                            </UTooltip>
                            <template #content><div class="home-menu"><ReuseRowStyle /></div></template>
                        </UPopover>
                        <UTooltip v-if="!row.cells.some(cell => cell.blocks.length)" text="Remove empty row">
                            <button type="button" class="home-row-remove" :aria-label="'Remove row ' + (index + 1)" @click="removeRow(index)">
                                <UIcon name="i-lucide-trash-2" aria-hidden="true" />
                            </button>
                        </UTooltip>
                    </div>
                    <div class="home-row-gap">
                        <button
                            v-if="insertRowAt !== index" type="button" class="home-row-insert"
                            :data-row-insert="index" :disabled="canvas.rows.length >= maxRows"
                            :aria-label="'Add row above row ' + (index + 1)" :aria-expanded="false"
                            @click="startRow(index)"
                        ><UIcon name="i-lucide-plus" aria-hidden="true" /></button>
                    </div>
                </div>
            </template>

            <template #block-chrome="{ block, row, cell }">
                <div
                    class="home-block-chrome" :data-block="block.id" :data-low-contrast="hardToRead(block).includes(theme.current.value === 'dark' ? 'dark' : 'light') || undefined"
                    :class="{ 'is-selected': selected === block.id, 'is-text': typingOnCanvas(block), 'is-dragging': dragged === block.id, 'is-drop-target': draggingTo?.swap === block.id }"
                >
                    <div
                        v-if="!typingOnCanvas(block) || dragged" class="home-block-hit" aria-hidden="true" :draggable="!isMobile"
                        @contextmenu.prevent="!touch && selectBlock(block.id, true)"
                        @click="tapBlock(block)" @dragstart="startDrag($event, block.id)" @dragend="endDrag"
                        @dragover.prevent.stop="overBlock($event.currentTarget as HTMLElement, $event.clientY, block.id)"
                        @drop="drop"
                    />
                    <span
                        v-if="draggingTo && !draggingTo.swap && !draggingTo.insert && draggingTo.row === shown.rows.indexOf(row) && draggingTo.cell === cellIndex(shown.rows.indexOf(row), cell) && draggingTo.index === cell.blocks.indexOf(block)"
                        class="home-drop-line" aria-hidden="true"
                    />
                    <button
                        type="button" class="home-block-handle" :data-block-id="block.id" :draggable="!isMobile"
                        :aria-label="blockLabel(block) || 'Empty text'" :aria-pressed="selected === block.id" :title="kindName(block)"
                        @contextmenu.prevent @click="selectBlock(block.id, true)" @dragstart="startDrag($event, block.id)" @dragend="endDrag"
                        @keydown.left.prevent="stepBlock(block.id, -1)" @keydown.up.prevent="stepBlock(block.id, -1)"
                        @keydown.right.prevent="stepBlock(block.id, 1)" @keydown.down.prevent="stepBlock(block.id, 1)"
                    >
                        <UIcon name="i-lucide-grip-vertical" aria-hidden="true" />
                    </button>
                    <!-- Desktop removes from the block toolbar. -->
                    <button
                        v-if="isMobile" type="button" class="home-block-remove" :aria-label="'Remove ' + (blockLabel(block) || 'block')"
                        @click="selectBlock(block.id); removeBlock()"
                    ><UIcon name="i-lucide-minus" aria-hidden="true" /></button>
                    <template v-if="selected === block.id && !isMobile && row.columns > 1">
                        <span
                            v-if="resizing?.cellId === cell.id" class="home-resize-preview" aria-hidden="true"
                        ><b>{{ resizing.span }} / {{ row.columns }}</b></span>
                        <span
                            class="home-block-resize" role="slider" tabindex="0"
                            :class="{ 'is-resizing': resizing?.cellId === cell.id }"
                            :aria-label="'Width of ' + (blockLabel(block) || 'empty text')"
                            aria-valuemin="1" :aria-valuemax="row.columns" :aria-valuenow="resizing?.span ?? selectionCell?.cell.span"
                            :aria-valuetext="(resizing?.span ?? selectionCell?.cell.span) + ' of ' + row.columns + ' columns'"
                            @pointerdown="startResize($event, row, cell)"
                            @keydown.left.prevent="nudgeWidth(row, -1)" @keydown.down.prevent="nudgeWidth(row, -1)"
                            @keydown.right.prevent="nudgeWidth(row, 1)" @keydown.up.prevent="nudgeWidth(row, 1)"
                        />
                    </template>
                </div>
            </template>

            <template #cell-end="{ index, cell }">
                <button
                    type="button" class="home-add" :class="{ 'home-add--empty': !cell.blocks.length }"
                    :data-cell-add="index + '-' + cellIndex(index, cell)"
                    :disabled="blockCount >= maxBlocks && !dragged"
                    :aria-label="'Add widget to row ' + (index + 1) + ', column group ' + (cellIndex(index, cell) + 1)"
                    @click="showPicker(index, cellIndex(index, cell))"
                    @dragover="dragTo($event, index, cellIndex(index, cell), cell.blocks.length)"
                    @drop="drop"
                >
                    <span v-if="draggingTo && !draggingTo.swap && !draggingTo.insert && draggingTo.row === index && draggingTo.cell === cellIndex(index, cell) && draggingTo.index === cell.blocks.length" class="home-drop-line" aria-hidden="true" />
                    <UIcon name="i-lucide-plus" aria-hidden="true" />
                    <span v-if="!cell.blocks.length">Add widget</span>
                </button>
            </template>

            <template #filler="{ index, insertAt }">
                <button
                    type="button" class="home-add home-add--empty"
                    :data-cell-add="index + '-' + insertAt + '-empty'"
                    :disabled="blockCount >= maxBlocks && !dragged"
                    :aria-label="'Add widget to row ' + (index + 1) + ', column group ' + (insertAt + 1)"
                    @click="showPicker(index, insertAt, true)"
                    @dragover="dragTo($event, index, insertAt, 0, true)" @drop="drop"
                >
                    <span v-if="draggingTo?.insert && draggingTo.row === index && draggingTo.cell === insertAt" class="home-drop-line" aria-hidden="true" />
                    <UIcon name="i-lucide-plus" aria-hidden="true" /><span>Add widget</span>
                </button>
            </template>

            <template #after-rows>
                <template v-if="!preview">
                    <div v-if="!canvas.rows.length && insertRowAt !== 0" class="home-empty">
                        <span class="home-empty-icon" aria-hidden="true"><UIcon name="i-lucide-layout-dashboard" /></span>
                        <h2>Your start screen is empty</h2>
                        <p>Add a row for text, shortcuts or app widgets. Publish when you’re ready to share it with members.</p>
                        <UButton icon="i-lucide-plus" data-row-insert="0" :aria-expanded="false" @click="startRow(0)">Add row</UButton>
                    </div>
                    <ReusePresets v-else-if="insertRowAt === canvas.rows.length" :at="canvas.rows.length" />
                    <button
                        v-else type="button" class="home-add-row" :data-row-insert="canvas.rows.length"
                        :disabled="canvas.rows.length >= maxRows" :aria-expanded="false" @click="startRow(canvas.rows.length)"
                    >
                        <UIcon name="i-lucide-plus" aria-hidden="true" />
                        <span>Add row</span>
                    </button>
                </template>
            </template>
        </WorkspaceChatHome>
        <p v-if="!preview && !panel && canvas.rows.length" class="home-edit-hint" aria-hidden="true">
            {{ isMobile ? 'Hold and drag to move.' : canvas.rows.length > 1 ? 'Drag a row by its grip.' : '' }} Drop a block at an edge to stack or in the middle to swap.
        </p>

        <!-- Desktop: a slim toolbar beside the selected block. Text is typed on the canvas. -->
        <div
            v-if="!isMobile && !preview && selectedBlock && panel === 'block'" v-show="!dragged && !resizing"
            ref="tools" class="home-tools" role="toolbar" aria-label="Block tools"
            :style="toolsAt ? { left: toolsAt.left + 'px', top: toolsAt.top + 'px' } : { visibility: 'hidden' }"
        >
            <template v-if="selectedBlock.kind === 'action'">
                <UPopover :content="toolMenu" @update:open="(value: boolean) => { if (!value) closeIcons(); }">
                    <UButton color="neutral" variant="ghost" size="sm" :icon="selectedBlock.icon?.replace('lucide:', 'i-lucide-') ?? 'i-lucide-shapes'" trailing-icon="i-lucide-chevron-down">Icon</UButton>
                    <template #content><div class="home-menu home-menu--icons"><ReuseIconPicker /></div></template>
                </UPopover>
                <UTooltip text="Use theme label, description, and icon">
                    <UButton
                        color="neutral" variant="ghost" size="sm" square icon="i-lucide-rotate-ccw" aria-label="Use theme defaults"
                        @click="updateBlock('Restored the theme action.', block => { if (block.kind === 'action') { delete block.label; delete block.description; delete block.icon; } })"
                    />
                </UTooltip>
            </template>
            <template v-else-if="selectedBlock.kind === 'heading' || selectedBlock.kind === 'text'">
                <UPopover :content="toolMenu">
                    <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-palette" trailing-icon="i-lucide-chevron-down">Color</UButton>
                    <template #content>
                        <div class="home-menu">
                            <ReuseTextColor />
                        </div>
                    </template>
                </UPopover>
                <UTooltip text="Use theme text">
                    <UButton
                        color="neutral" variant="ghost" size="sm" square icon="i-lucide-rotate-ccw" aria-label="Use theme text"
                        @click="updateBlock('Restored the theme text.', block => { if (block.kind === 'heading' || block.kind === 'text') delete block.text; })"
                    />
                </UTooltip>
            </template>
            <template v-else-if="selectedBlock.kind === 'artwork'">
                <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-upload" :disabled="uploading || !state?.canUploadArtwork" @click="chooseMedia({ blockId: selected })">Replace</UButton>
                <UPopover :content="toolMenu">
                    <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-text" trailing-icon="i-lucide-chevron-down">Alt text</UButton>
                    <template #content>
                        <label class="home-menu home-field">
                            <span>Description for screen readers</span>
                            <UInput :model-value="selectedBlock.alt" maxlength="250" placeholder="What the image shows" @change="updateBlock('Updated alternative text.', block => { if (block.kind === 'artwork') block.alt = fieldValue($event); })" />
                        </label>
                    </template>
                </UPopover>
                <UTooltip text="Use theme art">
                    <UButton
                        color="neutral" variant="ghost" size="sm" square icon="i-lucide-rotate-ccw" aria-label="Use theme art"
                        @click="updateBlock('Restored theme artwork.', block => { if (block.kind === 'artwork') { delete block.image; delete block.alt; } })"
                    />
                </UTooltip>
                <UTooltip text="Hide image">
                    <UButton color="neutral" variant="ghost" size="sm" square icon="i-lucide-eye-off" aria-label="Hide image" @click="updateBlock('Hid artwork.', block => { if (block.kind === 'artwork') block.image = null; })" />
                </UTooltip>
            </template>
            <template v-else-if="selectedBlock.kind === 'widget' || selectedBlock.kind === 'generated'">
                <UPopover v-if="hasWidgetSettings" :content="toolMenu">
                    <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-settings-2" trailing-icon="i-lucide-chevron-down">Settings</UButton>
                    <template #content><div class="home-menu"><ReuseWidgetSettings /></div></template>
                </UPopover>
                <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-repeat-2" @click="replaceWidget">Replace</UButton>
            </template>
            <UPopover v-if="selectionCell && selectionCell.row.columns > 1" :content="toolMenu">
                <UTooltip text="Resize">
                    <UButton color="neutral" variant="ghost" size="sm" square icon="i-lucide-move-horizontal" aria-label="Resize" />
                </UTooltip>
                <template #content><div class="home-menu"><ReuseWidth /></div></template>
            </UPopover>
            <span class="home-tools-divider" aria-hidden="true" />
            <UTooltip text="Duplicate">
                <UButton color="neutral" variant="ghost" size="sm" square icon="i-lucide-copy" aria-label="Duplicate" :disabled="blockCount >= maxBlocks" @click="duplicateBlock" />
            </UTooltip>
            <UTooltip text="Remove">
                <UButton color="error" variant="ghost" size="sm" square icon="i-lucide-trash-2" aria-label="Remove" @click="removeBlock" />
            </UTooltip>
        </div>

        <!-- Phones: the settings sheet for the selected block, row or backdrop. -->
        <ResponsiveSettingsSurface
            v-if="isMobile" :open="!!panel && !preview" mobile fit-content :title="sheetLabel" description="Change the selected part of the start screen."
            @update:open="value => { if (!value) clearSelection(); }"
        >
            <template #content>
                <div ref="sheet" class="home-sheet"><ReuseSheet /></div>
            </template>
        </ResponsiveSettingsSurface>

        <ResponsiveSettingsSurface
            :open="!!target && (isMobile || !!pickerAnchor)" :mobile="isMobile" :reference="pickerAnchor" manual-focus-return title="Add widget" description="Choose what to place in this spot."
            @update:open="value => { if (!value) closePicker(); }"
        >
            <template #content>
                <UCommandPalette
                    v-model:search-term="query" :groups="pickerGroups" placeholder="Search widgets"
                    :ui="pickerUi"
                    :class="isMobile ? 'min-h-0 flex-1' : 'w-[320px] h-[min(420px,55vh,var(--reka-popover-content-available-height,55vh))]'"
                >
                    <template #empty>
                        <p>No widgets found</p>
                        <UButton v-if="query" color="neutral" variant="link" @click="query = ''">Clear search</UButton>
                    </template>
                </UCommandPalette>
            </template>
        </ResponsiveSettingsSurface>
        <UModal v-model:open="confirm" title="Publish start screen?" description="Everyone in this workspace sees it the next time they start a new chat." :dismissible="!saving">
            <template #body>
                <p class="text-sm text-(--md-on-surface-variant)">Everyone in this workspace sees it the next time they start a new chat.</p>
                <p v-if="canvas.rows.some(row => row.cells.some(cell => cell.blocks.some(block => hardToRead(block).length)))" class="mt-3 text-sm" role="status">
                    Some custom text colors have low contrast. Check both light and dark surfaces or choose automatic color.
                </p>
            </template>
            <template #footer>
                <div class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                    <UButton color="neutral" variant="ghost" class="justify-center" :disabled="saving" @click="confirm = false">Keep editing</UButton>
                    <UButton icon="i-lucide-send" class="justify-center" :loading="saving" :disabled="conflict" @click="publish">Publish to workspace</UButton>
                </div>
            </template>
        </UModal>
    </div>
</template>

<style scoped>
/* The editor sits where the start screen renders, beside the real composer, and
   takes the theme's start-screen placement (.chat-empty-state). Preview dissolves
   into that slot, so it lays out exactly like the live screen. */
.home-edit {
    /* Pills and round badges follow the theme's corner scale, so square themes stay square. */
    --home-round: calc(var(--md-border-radius, 10px) * 3);
    position: relative;
    width: 100%;
    /* Room for the rows' dashed edges, which bleed 20px past the blocks. */
    padding: 52px 20px 0;
}
.home-edit--preview { display: contents; }
/* Narrow panes can place the first block at the very top, under the fixed bar. */
@container chat-pane (width < 900px) or (height <= 420px) {
    .home-edit--preview > .workspace-chat-home { margin-top: 56px; }
}
/* While editing, the canvas is a plain grid inside that placement. */
.home-edit :deep(.chat-empty-state.workspace-chat-home--editing[data-layout]) {
    flex: none;
    min-height: auto;
    justify-content: normal;
    align-items: normal;
}
/* The pane is the containing block (see ChatContainer), so these stay pinned. */
.home-edit > .home-edit-backdrop {
    position: fixed;
    z-index: -1;
}

/* Floating bar */
.home-edit-bar {
    position: fixed;
    z-index: 4;
    top: 10px;
    left: 50%;
    translate: -50% 0;
    display: flex;
    align-items: center;
    gap: 4px;
    max-width: calc(100% - 20px);
    padding: 5px 5px 5px 14px;
    border: var(--md-border-width, 1px) solid var(--md-border-color, var(--md-outline-variant));
    border-radius: var(--home-round);
    background: color-mix(in srgb, var(--md-surface) 88%, transparent);
    backdrop-filter: blur(14px) saturate(1.4);
    box-shadow: var(--app-elevation-medium, 0 8px 28px rgb(0 0 0 / 0.12));
    white-space: nowrap;
}
.home-edit-bar :deep(button) { border-radius: var(--home-round); }
.home-edit-status {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    margin-inline-end: 6px;
    font-size: 13px;
    font-weight: 500;
    color: var(--md-on-surface-variant);
}
.home-edit-status-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--md-outline-variant);
}
.home-edit-status[data-tone='draft'] .home-edit-status-dot { background: var(--md-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--md-primary) 22%, transparent); }
.home-edit-status[data-tone='warning'] .home-edit-status-dot { background: var(--md-warning, var(--md-error)); }
.home-edit-tools { display: flex; align-items: center; gap: inherit; transition: opacity var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease); }
.home-edit-tools[inert] { opacity: 0.35; }
.home-edit-divider {
    width: 1px;
    height: 20px;
    margin-inline: 4px;
    background: var(--md-outline-variant);
}

/* Segmented controls */
.home-seg {
    display: inline-flex;
    padding: 3px;
    gap: 2px;
    border-radius: var(--home-round);
    background: var(--md-surface-container-high, var(--md-surface-variant));
}
.home-seg button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-width: 32px;
    height: 30px;
    padding-inline: 12px;
    border-radius: var(--home-round);
    font-size: 13px;
    font-weight: 500;
    color: var(--md-on-surface-variant);
    transition: background var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease),
        color var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-seg button:hover { color: var(--md-on-surface); }
.home-seg button[aria-pressed='true'] {
    background: var(--md-surface);
    color: var(--md-on-surface);
    box-shadow: var(--app-elevation-low, 0 1px 2px rgb(0 0 0 / 0.12));
}
.home-seg--small button { height: 24px; min-width: 28px; padding-inline: 6px; }
.home-seg--fill { display: flex; }
.home-seg--fill button { flex: 1; }
:is(.home-seg button, .home-row-insert, .home-add, .home-add-row, .home-block-handle, .home-block-remove, .home-row-remove, .home-preset):focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: var(--app-focus-ring-offset, 2px);
}

.home-edit-notices {
    display: grid;
    justify-items: center;
    gap: 8px;
    width: min(100%, 640px);
    margin: 0 auto 16px;
}
.home-edit-notices:empty { display: none; }
/* Notices match the floating bar. The theme centres start-screen text, so
   alignment is set here rather than inherited. */
.home-callout {
    --home-callout-tone: var(--md-on-surface-variant);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    width: fit-content;
    max-width: 100%;
    margin: 0;
    padding: 8px 8px 8px 12px;
    border: var(--md-border-width, 1px) solid color-mix(in srgb, var(--home-callout-tone) 30%, var(--md-outline-variant));
    border-radius: var(--md-border-radius-large, 14px);
    background: color-mix(in srgb, var(--home-callout-tone) 6%, color-mix(in srgb, var(--md-surface) 92%, transparent));
    backdrop-filter: blur(14px) saturate(1.4);
    box-shadow: var(--app-elevation-low, none);
    color: var(--md-on-surface);
    font-size: 13px;
    line-height: 1.4;
    text-align: start;
}
.home-callout > :first-child { flex: none; width: 18px; height: 18px; color: var(--home-callout-tone); }
.home-callout > span { flex: 1 1 12rem; min-width: 0; }
.home-callout:not(:has(button)) { padding-right: 14px; }
.home-callout[data-tone='error'] { --home-callout-tone: var(--md-error); }
.home-callout[data-tone='warning'] { --home-callout-tone: var(--md-warning, var(--md-primary)); }
.home-callout[data-tone='info'] { --home-callout-tone: var(--md-primary); }

.home-edit :deep(.template-editable:focus),
.home-edit :deep(.template-editable:hover) { outline-color: transparent !important; }
.home-edit-hint {
    margin-top: 20px;
    text-align: center;
    font-size: 13px;
    color: var(--md-on-surface-variant);
    user-select: none;
}
.home-edit-hint :deep(svg) { display: inline; vertical-align: -2px; width: 14px; height: 14px; }

/* Rows */
.home-edit :deep(.workspace-chat-home--editing) { gap: 0; }
/* Rows pad their blocks away from the dashed edge so the corner badges and the
   selection ring never meet it. The negative margin keeps the blocks at their
   published width. */
.home-edit :deep(.workspace-chat-home--editing .workspace-chat-home-row) {
    position: relative;
    width: auto;
    margin-inline: -20px;
    padding: 28px 20px 16px;
    outline: 1px dashed var(--md-outline-variant);
    border-radius: calc(var(--md-border-radius-large, 14px) + min(8px, var(--md-border-radius-large, 14px)));
    transition: outline-color var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-edit :deep(.workspace-chat-home--editing .workspace-chat-home-row:hover),
.home-edit :deep(.workspace-chat-home--editing .workspace-chat-home-row:focus-within) {
    outline-color: color-mix(in srgb, var(--md-primary) 50%, var(--md-outline-variant));
}
.home-row-move {
    display: flex;
    align-items: center;
    color: var(--md-on-surface-variant);
}
.home-row-move button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 26px;
    height: 30px;
    border-radius: var(--home-round);
}
.home-row-move button[data-move="grip"] { cursor: grab; touch-action: none; user-select: none; gap: 3px; padding-inline: 3px 6px; }
.home-row-move button[data-move="grip"]:active { cursor: grabbing; }
.home-row-move button:hover:not(:disabled) { background: var(--md-surface-hover); color: var(--md-primary); }
.home-row-move button:disabled { opacity: .3; }
.home-row-move button:focus-visible { outline: 2px solid var(--md-primary); }
.home-row-head.is-moving,
.home-row-head.is-moving + :deep(.workspace-chat-home-row) { opacity: .5; }
.home-row-head.drop-before::before,
.home-row-head.drop-after + :deep(.workspace-chat-home-row)::after {
    content: '';
    position: absolute;
    inset-inline: 0;
    height: 3px;
    border-radius: 3px;
    background: var(--md-primary);
    pointer-events: none;
}
.home-row-head.drop-before::before { top: 0; }
.home-row-head.drop-after + :deep(.workspace-chat-home-row)::after { bottom: -4px; }
.home-seg.home-splits button { padding: 4px; flex-direction: column; height: 52px; gap: 4px; font-size: 12px; }
.home-splits .home-mini-diagram { width: 38px; height: 15px; }
.home-row-head {
    position: relative;
    scroll-margin-top: 72px;
    display: flex;
    align-items: center;
    gap: 12px;
    height: 44px;
    margin-inline: -20px;
}
.home-row-chrome {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    transition: opacity 0.15s ease, visibility 0.15s;
}
.home-row-chrome.is-covered {
    opacity: 0;
    visibility: hidden;
}
.home-row-name {
    font-size: 12px;
    font-weight: 600;
    color: var(--md-on-surface-variant);
}
.home-mini-diagram { display: flex; gap: 2px; width: 18px; height: 12px; }
.home-mini-diagram i { flex: 1; border-radius: 2px; background: currentColor; opacity: 0.55; }
[aria-pressed='true'] > .home-mini-diagram i { opacity: 1; }
.home-row-remove {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: var(--home-round);
    color: var(--md-on-surface-variant);
}
.home-row-remove:hover { background: var(--md-surface-hover); color: var(--md-error); }
.home-row-remove[aria-label^='Style']:hover { color: var(--md-on-surface); }
.home-row-remove.is-active { background: var(--md-primary); color: var(--md-on-primary) !important; }
.home-surfaces { display: grid; grid-template-columns: repeat(auto-fill, minmax(76px, 1fr)); gap: 6px; }
.home-surface {
    display: grid;
    justify-items: center;
    gap: 6px;
    padding: 8px 6px 6px;
    border: var(--md-border-width, 1px) solid transparent;
    border-radius: var(--md-border-radius-large, 14px);
    font-size: 12px;
    font-weight: 500;
    color: var(--md-on-surface-variant);
}
.home-surface:hover { background: var(--md-surface-hover); }
.home-surface[aria-pressed='true'] { border-color: var(--md-primary); color: var(--md-on-surface); background: color-mix(in srgb, var(--md-primary) 6%, transparent); }
/* Each swatch is a tiny row box over a colored scene, using the same tokens
   as the published row styles, so translucency is visible. */
.home-surface-swatch {
    position: relative;
    width: 100%;
    height: 34px;
    overflow: hidden;
    border-radius: var(--md-border-radius-small, 8px);
    background: linear-gradient(135deg, color-mix(in srgb, var(--md-primary) 40%, var(--md-surface)), color-mix(in srgb, var(--md-tertiary, var(--md-primary)) 12%, var(--md-surface)));
}
.home-surface-swatch::before {
    content: '';
    position: absolute;
    inset: 7px 9px;
    border: var(--md-border-width, 1px) solid var(--swatch-border, transparent);
    border-radius: max(0px, calc(var(--md-border-radius-small, 8px) - 3px));
    background: var(--swatch-background, transparent);
}
.home-surface-swatch[data-swatch='theme'] {
    --swatch-border: var(--md-outline-variant);
    --swatch-background: repeating-linear-gradient(45deg, color-mix(in srgb, var(--md-surface) 80%, transparent) 0 3px, transparent 3px 7px);
}
.home-surface-swatch[data-swatch='none']::before { content: none; }
.home-surface-swatch[data-swatch='frosted'] {
    --swatch-border: color-mix(in srgb, var(--md-outline) 50%, transparent);
    --swatch-background: color-mix(in srgb, var(--md-surface) 72%, transparent);
}
.home-surface-swatch[data-swatch='frosted']::before { backdrop-filter: blur(4px); }
.home-surface-swatch[data-swatch='solid'] {
    --swatch-border: var(--md-outline-variant);
    --swatch-background: var(--md-surface-container, var(--md-surface));
}
.home-surface-swatch[data-swatch='tinted'] {
    --swatch-border: color-mix(in srgb, var(--md-primary) 30%, transparent);
    --swatch-background: color-mix(in srgb, var(--md-primary) 14%, var(--md-surface));
}

.home-row-gap {
    position: relative;
    flex: 1;
    align-self: stretch;
    display: grid;
    place-items: center;
}
.home-row-insert {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: var(--home-round);
    background: var(--md-primary);
    color: var(--md-on-primary);
    opacity: 0;
    scale: 0.8;
    transition: opacity var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease),
        scale var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-row-gap:hover .home-row-insert,
.home-row-insert:focus-visible { opacity: 1; scale: 1; }
.home-row-gap:hover::before {
    content: '';
    position: absolute;
    inset: 50% 0 auto;
    height: 1px;
    background: color-mix(in srgb, var(--md-primary) 24%, transparent);
    z-index: -1;
}
@media (hover: none) {
    .home-row-insert {
        opacity: 1;
        scale: 1;
        border: var(--md-border-width, 1px) solid var(--md-outline-variant);
        background: var(--md-surface);
        color: var(--md-on-surface-variant);
    }
}

.home-presets {
    width: min(100%, 460px);
    margin-inline: auto;
    padding: 10px 12px 12px;
    border: var(--md-border-width, 1px) solid var(--md-border-color, var(--md-outline-variant));
    border-radius: var(--md-border-radius-large, 14px);
    background: var(--md-surface);
    box-shadow: var(--app-elevation-low, none);
}
.home-presets--end { margin-top: 16px; }
.home-presets-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 8px;
    font-size: 13px;
    font-weight: 600;
}
.home-presets-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
.home-preset {
    display: grid;
    justify-items: center;
    gap: 8px;
    padding: 10px 4px 8px;
    border-radius: var(--md-border-radius, 10px);
    font-size: 12px;
    font-weight: 500;
    color: var(--md-on-surface-variant);
    transition: background var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease),
        color var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-preset:hover { background: var(--md-surface-hover, var(--md-surface-container-low)); color: var(--md-on-surface); }
.home-preset:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary)); outline-offset: -2px; }
.home-preset-diagram { display: flex; gap: 3px; width: min(56px, 100%); height: 28px; }
.home-preset-diagram i { flex: 1; border-radius: 4px; background: var(--md-outline-variant); }
.home-preset:hover .home-preset-diagram i { background: color-mix(in srgb, var(--md-on-surface) 40%, transparent); }

.home-add-row {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    width: 100%;
    margin-top: 16px;
    padding: 14px;
    border: 1.5px dashed var(--md-outline-variant);
    border-radius: var(--md-border-radius-large, 14px);
    font-size: 14px;
    font-weight: 500;
    color: var(--md-on-surface-variant);
    transition: border-color var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease), background var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease), color var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-add-row:hover:not(:disabled) { border-color: var(--md-primary); color: var(--md-primary); background: color-mix(in srgb, var(--md-primary) 5%, transparent); }

/* Add slots */
.home-add {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    width: 100%;
    height: 32px;
    border: 1.5px dashed transparent;
    border-radius: var(--md-border-radius, 10px);
    font-size: 14px;
    font-weight: 500;
    color: var(--md-on-surface-variant);
    opacity: 0.7;
    transition: border-color var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease), background var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease), color var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease), opacity var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-edit--dragging :deep(.workspace-chat-home-row:not([data-align]) > .workspace-chat-home-cell) {
    align-self: stretch;
    display: flex;
    flex-direction: column;
}
.home-edit--dragging .home-add { flex: 1 0 32px; pointer-events: auto; }
.home-add:has(> .home-drop-line) { opacity: 1; border-color: var(--md-primary); background: color-mix(in srgb, var(--md-primary) 6%, transparent); }
.home-add:hover:not(:disabled) { opacity: 1; border-color: var(--md-outline-variant); color: var(--md-primary); }
.home-add--empty {
    height: auto;
    min-height: 112px;
    border-color: var(--md-outline-variant);
    background: color-mix(in srgb, var(--md-on-surface) 3%, transparent);
    opacity: 1;
}
.home-add--empty:hover:not(:disabled) { border-color: var(--md-primary); background: color-mix(in srgb, var(--md-primary) 6%, transparent); }
.home-add:disabled { cursor: not-allowed; opacity: 0.4; }

/* Block chrome */
.home-edit :deep(.workspace-chat-home--editing .workspace-chat-home-block) { cursor: pointer; }
.home-block-chrome {
    position: absolute;
    inset: -6px;
    pointer-events: none;
    border-radius: calc(var(--md-border-radius-large, 14px) + min(4px, var(--md-border-radius-large, 14px)));
    outline: 2px solid transparent;
    transition: outline-color var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-edit :deep(.workspace-chat-home-block:hover) > .home-block-chrome { outline-color: color-mix(in srgb, var(--md-primary) 35%, transparent); }
.home-block-chrome.is-selected { outline-color: var(--md-primary) !important; }
.home-block-chrome.is-dragging { opacity: 0.4; }
.home-block-chrome.is-drop-target { outline: 2px solid var(--md-primary) !important; background: color-mix(in srgb, var(--md-primary) 8%, transparent); }
/* While dragging, only drop zones take the pointer. */
.home-edit--dragging .home-block-chrome > :not(.home-block-hit),
.home-drop-line { pointer-events: none !important; }
.home-block-chrome > * { pointer-events: auto; }
.home-block-hit { position: absolute; inset: 0; border-radius: inherit; }
/* Corner badges, like home-screen editing: grip top-left, remove top-right.
   The settings sheet names the block, so neither needs a text label. */
.home-block-handle,
.home-block-remove {
    position: absolute;
    top: -6px;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: var(--home-round);
    box-shadow: var(--app-elevation-low, none);
    opacity: 0;
    scale: 0.8;
    transition: opacity var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease),
        scale var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-block-handle {
    left: -6px;
    background: var(--md-surface);
    border: var(--md-border-width, 1px) solid var(--md-border-color, var(--md-outline-variant));
    color: var(--md-on-surface-variant);
    cursor: grab;
}
.home-block-handle :deep(svg) { width: 14px; height: 14px; }
.home-block-remove {
    right: -6px;
    background: var(--md-error);
    color: var(--md-on-error, #fff);
}
.home-block-remove :deep(svg) { width: 16px; height: 16px; }
.home-edit :deep(.workspace-chat-home-block:hover) > .home-block-chrome :is(.home-block-handle, .home-block-remove),
.home-block-chrome.is-selected :is(.home-block-handle, .home-block-remove),
.home-block-chrome :is(.home-block-handle, .home-block-remove):focus-visible { opacity: 1; scale: 1; }
.home-block-chrome.is-selected .home-block-handle { background: var(--md-primary); border-color: var(--md-primary); color: var(--md-on-primary); }
@media (hover: none) {
    /* Touch has no hover: controls appear on the block you tap, nowhere else. */
    .home-edit :deep(.workspace-chat-home-cell:not(:has(.is-selected))) > .home-add:not(.home-add--empty) { display: none; }
    /* Invisible controls must not take taps: a stray touch could remove a block. */
    .home-block-chrome:not(.is-selected) :is(.home-block-handle, .home-block-remove) { visibility: hidden; }
}
/* Drag the right edge of the selected block to change how many columns it spans.
   Styled like the sidebar and pane resize handles. */
.home-block-resize {
    position: absolute;
    z-index: 2;
    top: 50%;
    right: -14px;
    width: 28px;
    height: clamp(28px, 60%, 72px);
    translate: 0 -50%;
    cursor: ew-resize;
    touch-action: none;
    outline: none;
    transition: left var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-block-resize::after {
    content: '';
    position: absolute;
    inset: 0 11px;
    border-radius: var(--home-round);
    background: color-mix(in srgb, var(--md-outline-variant) 70%, transparent);
    transition: background-color var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease),
        box-shadow var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-block-resize:is(:hover, :focus-visible, .is-resizing)::after {
    background: var(--md-primary);
    box-shadow: 0 0 6px rgb(0 0 0 / 0.15);
}
.home-block-resize:focus-visible::after { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary)); outline-offset: 2px; }
.home-resize-preview {
    position: absolute;
    z-index: 1;
    inset: 6px;
    display: grid;
    place-items: center;
    border: 2px dashed var(--md-primary);
    border-radius: var(--md-border-radius-large, 14px);
    background: color-mix(in srgb, var(--md-primary) 8%, transparent);
    font-size: 12px;
    font-weight: 600;
    pointer-events: none !important;
    transition: width var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease),
        opacity var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
@starting-style { .home-resize-preview { opacity: 0; } }
.home-resize-preview > b {
    position: absolute;
    right: 0;
    top: -30px;
    white-space: nowrap;
    padding: 2px 8px;
    border-radius: var(--home-round);
    background: var(--md-primary);
    color: var(--md-on-primary);
}
@media (prefers-reduced-motion: reduce) {
    .home-block-resize, .home-resize-preview { transition: none; }
}
.home-drop-line {
    position: absolute;
    inset: -4px 6px auto;
    height: 3px;
    border-radius: 2px;
    background: var(--md-primary);
}
.home-inline-text {
    display: block;
    border-radius: var(--md-border-radius-small, 6px);
    outline: none;
    cursor: text;
}
.home-inline-text:focus-visible { box-shadow: 0 0 0 4px color-mix(in srgb, var(--md-primary) 14%, transparent); }

.home-empty {
    display: grid;
    justify-items: center;
    gap: 10px;
    padding: 48px 24px;
    border: 1.5px dashed var(--md-outline-variant);
    border-radius: var(--md-border-radius-large, 14px);
    text-align: center;
}
.home-empty-icon {
    display: grid;
    place-items: center;
    width: 52px;
    height: 52px;
    margin-bottom: 4px;
    border-radius: var(--md-border-radius-large, 16px);
    background: color-mix(in srgb, var(--md-primary) 12%, transparent);
    color: var(--md-primary);
}
.home-empty-icon :deep(svg) { width: 26px; height: 26px; }
.home-empty h2 { font-size: 18px; font-weight: 600; }
.home-empty p { max-width: 26rem; font-size: 14px; color: var(--md-on-surface-variant); margin-bottom: 6px; }

/* Phone settings sheet */
.home-sheet {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
}
/* Desktop block toolbar and its small menus */
.home-tools {
    position: absolute;
    z-index: 3;
    /* Its size must not depend on where it last sat, or placement measures a wrapped bar. */
    width: max-content;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 4px;
    border: var(--md-border-width, 1px) solid var(--md-border-color, var(--md-outline-variant));
    border-radius: var(--home-round);
    background: var(--md-surface);
    box-shadow: var(--app-elevation-medium, 0 8px 28px rgb(0 0 0 / 0.12));
    white-space: nowrap;
}
.home-tools :deep(button) { border-radius: var(--home-round); }
.home-tools-divider {
    width: 1px;
    height: 18px;
    margin-inline: 3px;
    background: var(--md-outline-variant);
}
.home-menu {
    display: grid;
    gap: 4px;
    width: 300px;
    max-height: var(--reka-popover-content-available-height, 70vh);
    overflow: auto;
    padding: 4px 14px 12px;
}
.home-menu.home-field { padding-top: 12px; }
.home-menu--icons { width: auto; padding-top: 12px; }
.home-menu :deep(button) { white-space: nowrap; }
.home-icons { display: grid; gap: 10px; }
.home-icon-grid {
    display: grid;
    grid-template-columns: repeat(8, 32px);
    gap: 4px;
    height: 196px;
    align-content: start;
    overflow: auto;
}
.home-icon-option {
    display: grid;
    place-items: center;
    height: 32px;
    border-radius: var(--md-border-radius-small, 8px);
    color: var(--md-on-surface);
    transition: background var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease);
}
.home-icon-option:hover { background: var(--md-surface-container-high, var(--md-surface-variant)); }
.home-icon-option[aria-pressed='true'] {
    background: color-mix(in srgb, var(--md-primary) 14%, transparent);
    color: var(--md-primary);
    box-shadow: inset 0 0 0 1.5px var(--md-primary);
}
.home-icon-option :deep(svg) { width: 18px; height: 18px; }
.home-icon-option:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary)); outline-offset: 1px; }
.home-menu--icons .home-icons { width: 284px; grid-template-rows: auto 196px; }
.home-icons-empty { padding: 12px 4px; font-size: 13px; color: var(--md-on-surface-variant); }
.home-sheet-header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 10px 12px 14px;
    border-bottom: var(--md-border-width, 1px) solid var(--md-outline-variant);
}
.home-sheet-icon {
    display: grid;
    place-items: center;
    flex: none;
    width: 34px;
    height: 34px;
    border-radius: var(--md-border-radius, 10px);
    background: color-mix(in srgb, var(--md-primary) 12%, transparent);
    color: var(--md-primary);
}
.home-sheet-title { font-size: 15px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.home-sheet-subtitle { font-size: 12px; color: var(--md-on-surface-variant); }
.home-sheet-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 14px 6px; }
.home-sheet-section {
    display: grid;
    gap: 9px;
    padding-block: 10px;
    border-bottom: var(--md-border-width, 1px) solid color-mix(in srgb, var(--md-outline-variant) 60%, transparent);
}
.home-sheet-section:last-child { border-bottom: 0; }
.home-sheet-section h4 {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--md-on-surface-variant);
}
.home-sheet-line { display: flex; align-items: center; gap: 6px; }
.home-sheet-line-label { display: inline-flex; flex: 1; align-items: center; gap: 8px; font-size: 14px; }
.home-sheet-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(118px, 1fr)); gap: 8px; }
/* Sheet buttons keep their label on one line in every theme. */
.home-sheet :deep(button) { white-space: nowrap; }
.home-sheet-grid > :deep(button) { justify-content: center; }
.home-sheet-actions { display: grid; gap: 6px; padding-top: 14px; }
.home-sheet-footer { padding: 10px 14px 14px; border-top: var(--md-border-width, 1px) solid var(--md-outline-variant); }
.home-field { display: grid; gap: 6px; font-size: 13px; font-weight: 500; }
.home-field > span:first-child { display: flex; justify-content: space-between; color: var(--md-on-surface); }
.home-field output { color: var(--md-on-surface-variant); font-variant-numeric: tabular-nums; }
.home-field input[type='range'] { accent-color: var(--md-primary); }
.home-select {
    height: var(--app-control-height-medium, 36px);
    padding-inline: 10px;
    border: var(--md-border-width, 1px) solid var(--md-border-color, var(--md-outline-variant));
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    background: var(--md-surface);
    color: var(--md-on-surface);
    font-size: 14px;
}
.home-select:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary)); outline-offset: 1px; }

.home-recovery, .home-lift {
    position: fixed;
    display: flex;
    align-items: center;
    gap: 8px;
    z-index: 100;
    padding: 8px 14px;
    background: var(--md-surface);
    color: var(--md-on-surface);
    box-shadow: 0 6px 24px #0003;
    border-radius: 20px;
    font-size: 14px;
}
/* The disabled composer remains pinned at the bottom of the pane. */
.home-recovery {
    bottom: calc(88px + env(safe-area-inset-bottom));
    left: 50%;
    translate: -50% 0;
    white-space: nowrap;
    padding-block: 3px;
    border-radius: var(--home-round);
}
.home-lift {
    z-index: 10000;
    pointer-events: none;
    translate: -50% calc(-100% - 24px);
    max-width: min(72vw, 290px);
    white-space: nowrap;
    border: 2px solid var(--md-primary);
}
.home-lift span { overflow: hidden; text-overflow: ellipsis; }
.home-block-hit, .home-block-handle { user-select: none; -webkit-touch-callout: none; }
.home-block-chrome[data-low-contrast] { outline: 1px dashed var(--md-outline); }
.home-contrast { display: grid; grid-template-columns: 1fr 1fr; margin-top: 10px; gap: 6px; font-size: 13px; }
.home-contrast span { display: flex; align-items: center; justify-content: center; gap: 8px; text-align: center; border-radius: 8px; border: 1px solid var(--md-outline-variant); padding: 8px; }
.home-contrast p { grid-column: 1 / -1; color: var(--md-on-surface); }
.home-icon-details summary { padding: 10px 0; cursor: pointer; }
.home-width { display: flex; align-items: center; gap: 6px; font-size: 14px; }
.home-width span { margin-right: auto; }
.home-width button { width: 44px; height: 44px; border-radius: 10px; background: var(--md-surface-container); }
.home-width button[aria-pressed=true] { background: var(--md-primary); color: var(--md-on-primary); }
.home-sheet .home-icon-grid { grid-template-columns: repeat(auto-fill, minmax(40px, 1fr)); height: 176px; }
.home-sheet .home-icon-option { height: 40px; }
@media (pointer: coarse) {
    .home-sheet :deep(button), .home-edit-bar :deep(.home-bar-icon) { min-height: 40px; }
    .home-block-handle::before, .home-block-remove::before { content: ''; position: absolute; inset: -10px; }
    .home-row-move button { min-width: 32px; height: 38px; }
    .home-add:not(.home-add--empty) { min-height: 44px; }
}
@media (prefers-reduced-motion: no-preference) {
    .home-lift { animation: home-lift-in 150ms ease-out; }
    @keyframes home-lift-in { from { scale: .93; opacity: .65; } to { scale: 1; opacity: 1; } }
    .home-block-chrome.is-dragging { scale: .97; }
    .home-block-chrome.is-drop-target { scale: 1.015; box-shadow: var(--app-elevation-medium); }
}

/* Narrow panes: compact bar. */
@container chat-pane (width < 760px) {
    /* Visually hidden; the label still names the control. */
    .home-label {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
    }
    .home-seg button { padding-inline: 9px; }
}
@container chat-pane (width < 560px) {
    .home-edit { padding-inline: 0; }
    .home-row-name { display: none; }
    .home-row-head, .home-row-chrome { gap: 3px; }
    .home-row-move button[data-move="grip"] { display: none; }
    .home-seg.home-seg--small button { min-width: 24px; padding-inline: 3px; }
    /* Phones have no gutter to bleed into: keep the dashed edge on screen. */
    .home-edit :deep(.workspace-chat-home--editing .workspace-chat-home-row) { margin-inline: 0; padding-inline: 16px; }
    .home-row-head { margin-inline: 0; }
}
@container chat-pane (width < 440px) {
    .home-edit-status { display: none; }
    .home-edit-bar { gap: 2px; padding-left: 5px; }
    .home-edit-divider { margin-inline: 2px; }
    .home-edit-bar :deep(.home-bar-icon) { width: 36px; min-width: 36px; padding-inline: 0 !important; justify-content: center; }
}
@container chat-pane (width < 380px) {
    .home-edit-bar { gap: 1px; }
    .home-edit-divider, .home-publish-label { display: none; }
    .home-edit-bar :deep(.home-publish), .home-edit-bar :deep(.home-edit-label-button) {
        width: 36px;
        min-width: 36px;
        padding-inline: 0 !important;
        justify-content: center;
    }
    .home-edit-bar .home-seg button { padding-inline: 7px; }
}
</style>
