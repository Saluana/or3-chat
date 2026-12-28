<script setup lang="ts">
import AppModal from '~/components/ui/AppModal.vue';
import { acceptEnter, isComposingKey } from '~/utils/keyboard-composition';
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { createReusableTemplate, useEventListener, useManualRefHistory, useResizeObserver, useTimeoutFn } from '@vueuse/core';
import { useNuxtApp } from '#imports';
import { useIcon } from '~/composables/useIcon';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { NEUTRAL_SURFACES } from '~/theme/_shared/neutral-theme';
import { contrastRatio } from '~/utils/theme-colors';
import { isMobile as mobileShell } from '~/state/global';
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
    WorkspaceHomeLayoutSchema, phoneTileWidth, workspaceHomeAssetPath, workspaceHomeAssetIds, workspaceHomeMaxBlocks, type WorkspaceHomeBlock, type HomeTile,
    type WorkspaceHomeColumns, type WorkspaceHomeLayout, type WorkspaceHomeRowStyle,
} from '~~/shared/workspace-chat-home/schema';
import { workspaceHomeMaxArtworkBytes, workspaceHomeMaxArtworkUploads, type WorkspaceHomeSettings } from '~~/shared/workspace-chat-home/settings';
import { appendHomeBlock, blocksOf, bounds, desktopCanvasWidth, firstOpening, fitTiles, flowPhoneTiles, resizePhoneTile, gridBands, gridOrder, moveBand, newTile, phoneTile, placeTile, pruneGrid, insertPhoneTile } from '~~/shared/workspace-chat-home/grid';
import { EMPTY_CHAT_ACTIONS } from '~/theme/_shared/chat-empty-state';
import {
    deleteWorkspaceHomeDraft, readWorkspaceHomeDraft, writeWorkspaceHomeDraft,
    type WorkspaceHomeDraft,
} from './workspace-chat-home-drafts';
import { validTimerMinutes } from '~/utils/chat/widget-duration';
import { liveQuery } from 'dexie';
import { draftWidgetHtml, listWidgets, removeWidget, widgetUpload, type SavedWidget } from './widget-library';
import SaveHomeWidget from './SaveHomeWidget.vue';
import { reconcileHomeWidgets, timerFields } from './home-widget-draft';
import WorkspaceChatHome from './WorkspaceChatHome.vue';
import WorkspaceChatHomeBackdrop from './WorkspaceChatHomeBackdrop.vue';

type Target = { x?: number; y?: number; replace?: string };
type MediaTarget = { blockId: string; shortcut?: boolean } | { mode: 'light' | 'dark' };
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
    backdropHost?: HTMLElement | null;
    widgetEdit?: { blockId: string; action: 'replace' | 'remove' | 'select' };
}>();
const open = defineModel<boolean>('open', { required: true });
const session = useSessionContext({ autoLoad: false });
const workspaceId = computed(() => session.data.value?.session?.workspace?.id);
const key = computed(() => {
    const user = session.data.value?.session?.user?.id;
    return user && workspaceId.value && session.data.value?.session?.role === 'owner'
        ? JSON.stringify([user, workspaceId.value]) : undefined;
});
const emit = defineEmits<{ published: []; create: [prompt: string] }>();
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
// Only an explicit pick on a published tile can finish without a layout change.
const agentChoice = shallowRef<{ placementId: string; persisted: boolean }>();
let handledWidgetEdit = false;
/** Text typed on the canvas, committed when the field loses focus. */
const pendingCopy = shallowRef<{ id: string; field: CopyField; text: string }>();
const baseRevision = ref(0);
const dirty = computed(() => !!state.value &&
    JSON.stringify(layout.value) !== JSON.stringify(state.value.layout));
const preview = ref(false);
const selected = ref('');
const panel = ref<'backdrop' | 'block'>();
const sheetPage = ref<'main' | 'layout' | 'content'>('main');
const target = ref<Target>();
const moving = ref(false);
// A window resize must never redirect an edit to the other saved layout.
const isMobile = ref(mobileShell.value);
const compact = ref(isMobile.value);
const previewWidth = ref(desktopCanvasWidth);
const presets = [
    { label: 'Wide', width: desktopCanvasWidth },
    { label: 'Split', width: 560 },
    { label: 'Narrow', width: 360 },
];
const availableWidth = ref(desktopCanvasWidth);
const canvasWidth = computed(() => Math.min(availableWidth.value, compact.value ? 370 : preview.value ? previewWidth.value : desktopCanvasWidth));
function chooseLayout(phone: boolean) {
    if (compact.value === phone) return;
    finishCopy();
    clearSelection();
    compact.value = phone;
    announce(phone ? 'Phone layout selected.' : 'Desktop layout selected.');
}
const toolbarHost = inject('or3:mobile-toolbar-host', shallowRef<HTMLElement | null>(null));
const docked = computed(() => isMobile.value && !!toolbarHost.value);
const toolbar = ref<HTMLElement>();
// The phone bar can be docked outside the canvas. Measure its own usable space.
const barWidth = ref(desktopCanvasWidth);
useResizeObserver(toolbar, ([entry]) => {
    if (entry?.contentRect.width) barWidth.value = entry.contentRect.width;
});
const singleViewButton = computed(() => isMobile.value || barWidth.value < 400);
const backdropInMenu = computed(() => isMobile.value || barWidth.value < 470);
const historyInMenu = computed(() => barWidth.value < 320);
const [DefineEditor, ReuseEditor] = createReusableTemplate();
const [DefineTools, ReuseTools] = createReusableTemplate();
const projection = shallowRef<HomeTile[]>([]);
const selectedTile = computed(() => projection.value.find(tile => tile.id === selected.value));
const selectedBand = computed(() => gridBands(projection.value).findIndex(b => b.ids.includes(selected.value)));
const query = ref('');
const searchIcon = useIcon('ui.search');
const closeIcon = useIcon('ui.close');
const searchField = ref<{ inputRef?: HTMLInputElement }>();
const widgetSearch = useThemeOverrides({
    component: 'input', context: 'chat', identifier: 'chat.widget-search', isNuxtUI: true,
});
const pickerTitle = computed(() => target.value?.replace ? 'Replace widget' : 'Add widget');
const pickerDescription = 'Choose a saved widget, a shortcut or an app.';
const [DefineGallery, ReuseGallery] = createReusableTemplate();
const [DefineCreateWidget, ReuseCreateWidget] = createReusableTemplate();
const [DefineTextColor, ReuseTextColor] = createReusableTemplate();
const [DefinePhoneWidth, ReusePhoneWidth] = createReusableTemplate();
const [DefineWidth, ReuseWidth] = createReusableTemplate();
const [DefineSheet, ReuseSheet] = createReusableTemplate();
const [DefineTileStyle, ReuseTileStyle] = createReusableTemplate();
const [DefineBackdrop, ReuseBackdrop] = createReusableTemplate();
const [DefineIconPicker, ReuseIconPicker] = createReusableTemplate();
const [DefineWidgetSettings, ReuseWidgetSettings] = createReusableTemplate();
/** Desktop block toolbar, placed in editor coordinates where it covers nothing. */
const tools = ref<HTMLElement>();
const toolsAt = shallowRef<{ left: number; top: number; above: boolean; menuHeight: number }>();
/** Viewport offset that keeps small menus below the editing bar. */
const menuTop = ref(16);
const iconQuery = ref('');
/** Icon shown on the selected shortcut while the pointer rests on a choice. */
const previewIcon = ref('');
const sheetLabel = computed(() => panel.value === 'backdrop' ? 'Backdrop settings' : 'Selected block settings');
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
const confirm = ref(false);
const fileInput = ref<HTMLInputElement>();
const mediaTarget = ref<MediaTarget>();
const uploading = ref(false);
let generation = 0;
const decision = shallowRef<{ title: string; message: string; action: string; resolve: (allow: boolean) => void }>();
function answer(allow: boolean) {
    const pending = decision.value;
    decision.value = undefined;
    pending?.resolve(allow);
}
async function ask(title: string, message: string, action: string) {
    if (decision.value) return false;
    const scope = key.value;
    const revision = generation;
    const accepted = await new Promise<boolean>(resolve => {
        decision.value = { title, message, action, resolve };
    });
    return accepted && open.value && scope === key.value && revision === generation;
}
watch([key, open], () => answer(false), { flush: 'sync' });
onBeforeUnmount(() => answer(false));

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
const maxBlocks = workspaceHomeMaxBlocks;

function copy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}
const history = useManualRefHistory<WorkspaceHomeLayout | null>(layout, { capacity: 50, clone: copy });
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
function searchTerms(value: string) {
    return value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(term => term && !['a', 'an', 'the'].includes(term));
}
const library = shallowRef<SavedWidget[]>([]);
const libraryError = ref('');
watch([key, target], ([scope, picker], _, cleanup) => {
    library.value = [];
    libraryError.value = '';
    if (!scope || !picker) return;
    const subscription = liveQuery(() => listWidgets(scope)).subscribe({
        next: items => { if (key.value === scope) library.value = items; },
        error: () => { libraryError.value = 'Could not load widgets saved on this device.'; },
    });
    cleanup(() => subscription.unsubscribe());
}, { flush: 'sync' });

async function forgetDesign(entry: SavedWidget) {
    const scope = key.value;
    if (!scope || !await ask('Remove saved widget?', 'Remove “' + entry.block.title + '” from saved widgets on this device? Copies on Home will stay.', 'Remove widget')) return;
    try { await removeWidget(scope, entry.entryId ?? entry.block.assetId); }
    catch { if (scope === key.value) libraryError.value = 'Could not remove the saved design.'; }
}

function insertSaved(entry: SavedWidget) {
    if (!key.value || !library.value.includes(entry)) return;
    const asset = entry.block.assetId;
    const published = state.value?.layout && workspaceHomeAssetIds(state.value.layout).includes(asset);
    if (!published && !state.value?.canUploadArtwork) {
        libraryError.value = 'This workspace needs media storage to restore this widget.';
        return;
    }
    if (!published) images.value = { ...images.value, [asset]: widgetUpload(entry.html) };
    appendBlock({ ...copy(entry.block), id: crypto.randomUUID() });
}

const pickerGroups = computed(() => {
    const terms = searchTerms(query.value.trim().slice(0, 120));
    type Entry = { label: string; icon: string; source?: string; aliases?: string; remove?: () => void; onSelect: () => void };
    const group = (label: string, items: Entry[]) => ({
        label, items: items.filter(item => {
            const name = searchTerms(item.label + ' ' + (item.aliases ?? '')).join(' ');
            return terms.every(t => name.includes(t));
        }),
    });
    const builtin = (item: typeof builtins[number]): Entry => {
        const action = item.kind === 'action' && EMPTY_CHAT_ACTIONS.find(a => a.id === item.actionId);
        const label = item.kind === 'action' ? appearance.value?.actions.find(a => a.id === item.actionId)?.label ||
            (action && action.label) || item.label : item.label;
        const aliases = item.kind === 'action' ? [item.label, action && action.label, item.actionId,
            ...blocksOf(canvas.value).flatMap(b => b.kind === 'action' && b.actionId === item.actionId ? [b.label] : []),
        ].join(' ') : item.label;
        return { label, aliases, icon: item.icon, onSelect: () => addBuiltin(item) };
    };
    const saved = new Map<string, Entry>();
    const titles = new Map<string, number>();
    for (const { block } of library.value) titles.set(block.title, (titles.get(block.title) ?? 0) + 1);
    const instanceKey = (block: { id: string; assetId: string }) => block.id + ':' + block.assetId;
    for (const entry of library.value) {
        const variant = titles.get(entry.block.title)! > 1;
        const label = variant ? entry.block.title + ' · ' + (entry.block.fields.map(f => f.value).filter(Boolean).join(', ').slice(0, 48) ||
            new Date(entry.savedAt).toLocaleString()) : entry.block.title;
        saved.set(instanceKey(entry.block), { label, icon: 'i-lucide-bookmark',
            onSelect: () => insertSaved(entry), remove: () => void forgetDesign(entry) });
    }
    const existing = new Map<string, Entry>();
    for (const home of [state.value?.layout, canvas.value]) {
        for (const block of home ? blocksOf(home) : []) {
            if (block.kind !== 'generated' || missingArtwork.value.has(block.assetId) || saved.has(instanceKey(block))) continue;
            existing.set(instanceKey(block), { label: block.title, icon: 'i-lucide-panels-top-left',
                onSelect: () => appendBlock({ ...copy(block), id: crypto.randomUUID() }) });
        }
    }
    return [
        group('Saved widgets', [...saved.values()]),
        group('On Home or in this draft', [...existing.values()]),
        group('Content', builtins.filter(item => item.kind !== 'action').map(builtin)),
        group('Shortcuts', builtins.filter(item => item.kind === 'action' && props.availableActions.includes(item.actionId)).map(builtin)),
        group('From apps', widgets.value.filter(widget => widget.available).map(widget => ({
            label: widget.label, aliases: widget.pluginName, source: widget.pluginName,
            icon: widget.icon?.replace('lucide:', 'i-lucide-') ?? 'i-lucide-puzzle',
            onSelect: () => addWidget(widget),
        }))),
    ].filter(group => group.items.length);
});
async function closeEditor(create = false) {
    finishCopy();
    const scope = key.value;
    await pendingDraft;
    if (scope !== key.value || !scope || !open.value) return;
    if (draftWarning.value) {
        await persistDraft();
        if (scope !== key.value || !open.value) return;
        if (draftWarning.value && !await ask('Leave without saving?', draftWarning.value, 'Leave without saving')) return;
    }
    const request = query.value.trim();
    target.value = undefined;
    open.value = false;
    if (create) emit('create', request ? 'Create a home widget for ' + request : 'Create a home widget that ');
}

function currentImages(value: WorkspaceHomeLayout | null) {
    const refs = new Set(value ? workspaceHomeAssetIds(value) : []);
    return Object.fromEntries(Object.entries(images.value).filter(([id]) => refs.has(id)));
}

let localDraft: WorkspaceHomeDraft | undefined;
let draftBase: WorkspaceHomeLayout | null | undefined;
const anotherEditor = ref(false);
const writing = ref(false);
let pendingDraft: Promise<void> | undefined;
function persistDraft() {
    const scope = key.value;
    if (!scope) return;
    const request = generation;
    const draft = dirty.value || conflict.value ? {
        revision: baseRevision.value, layout: copy(layout.value), images: currentImages(layout.value),
        base: draftBase,
    } : undefined;
    writing.value = true;
    // Serialize per editor and coalesce intermediate edits while IndexedDB is busy.
    const save = async () => {
        const expected = localDraft;
        try {
            const saved = draft ? await writeWorkspaceHomeDraft(scope, draft, expected)
                : await deleteWorkspaceHomeDraft(scope, expected);
            // load() waits for the whole queue before installing another draft.
            if (saved !== false) localDraft = draft;
            if (request !== generation) return;
            anotherEditor.value = saved === false;
            if (anotherEditor.value) {
                draftWarning.value = 'Another tab changed this draft. Your edits here are unsaved.';
                return;
            }
            draftWarning.value = '';
        } catch {
            if (request === generation) draftWarning.value = draft
                ? 'This draft could not be kept in this browser.'
                : 'The saved draft could not be cleared from this browser.';
        }
    };
    const pending: Promise<void> = (pendingDraft ? pendingDraft.then(() => {
        if (pendingDraft === pending) return save();
    }) : save()).finally(() => {
        if (pendingDraft === pending) {
            pendingDraft = undefined;
            writing.value = false;
        }
    });
    pendingDraft = pending;
    return pending;
}

async function reloadDraft() {
    if (await ask('Load the other draft?', 'This will discard your unsaved changes here.', 'Load other draft')) void load();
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
    anotherEditor.value = false;
    state.value = undefined;
    saving.value = false;
    uploading.value = false;
    error.value = '';
    draftWarning.value = '';
    agentChoice.value = undefined;
    widgetEditNotice.value = '';
    pendingCopy.value = undefined;
    selected.value = '';
    panel.value = undefined;
    try {
        await pendingDraft;
        if (request !== generation) return;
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
        const matchesPublished = !published.readFailed && JSON.stringify(restored?.layout) === JSON.stringify(published.layout);
        baseRevision.value = restored && !matchesPublished ? restored.revision : published.revision;
        draftBase = baseRevision.value === published.revision ? published.layout : restored?.base;
        replaceLayout(restored ? restored.layout : published.layout);
        images.value = restored?.images ?? {};
        conflict.value = baseRevision.value !== published.revision;
        if (restored && !published.readFailed && !conflict.value && !dirty.value) void persistDraft();
        if (published.readFailed) error.value = 'Could not read the published start screen.';
        if (published.canEdit && props.widgetEdit && !handledWidgetEdit) {
            // Loading another tab’s draft must not replay the action that opened the editor.
            handledWidgetEdit = true;
            preview.value = false;
            const { blockId, action } = props.widgetEdit;
            const location = locate(canvas.value, blockId);
            if (!location) {
                widgetEditNotice.value = 'This widget is already missing from your draft.';
            } else {
                selectBlock(blockId);
                if (action === 'replace') replaceWidget();
                else if (action === 'remove') {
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
    if (visible) {
        handledWidgetEdit = false;
        void load();
    } else {
        target.value = undefined;
        confirm.value = false;
        ++generation;
    }
}, { immediate: true });
watch(target, () => { query.value = ''; });
function announce(message: string) {
    notice.value = '';
    void nextTick(() => { notice.value = message; });
}

function releaseUnusedImages() {
    const current = Object.keys(images.value);
    if (!current.length) return;
    const retained = new Set([...history.redoStack.value, ...history.history.value].flatMap(({ snapshot }) => snapshot ? workspaceHomeAssetIds(snapshot) : []));
    if (current.some(id => !retained.has(id))) {
        images.value = Object.fromEntries(Object.entries(images.value).filter(([id]) => retained.has(id)));
    }
}

function record(message: string) {
    recovery.value = '';
    history.commit();
    releaseUnusedImages();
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
    pruneGrid(next);
    const issue = WorkspaceHomeLayoutSchema.safeParse(next).error?.issues[0];
    const uploads = Object.keys(currentImages(next)).length;
    const tooMany = uploads > workspaceHomeMaxArtworkUploads && uploads >= Object.keys(currentImages(layout.value)).length;
    if (issue || tooMany) {
        rejection = tooMany ? 'Publish your six new images or saved designs before adding another.'
            : issue?.path.at(-1) === 'icon' ? 'Use an icon name like lucide:message-square.' : 'That value can’t be used here.';
        releaseUnusedImages();
        if (target.value) libraryError.value = rejection;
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
    sheetPage.value = 'main';
    selected.value = '';
    panel.value = undefined;
}

const sheet = ref<HTMLElement>();
const sheetSpace = ref(0);
let beforeSheet: number | undefined;
watch(panel, (next, previous) => {
    const pane = editor.value?.closest<HTMLElement>('.home-mobile-scroll, .chat-input-wrapper');
    if (!pane) return;
    if (isMobile.value && next === 'block' && !previous) beforeSheet = pane.scrollTop;
    if (!next && beforeSheet !== undefined) {
        const top = beforeSheet;
        beforeSheet = undefined;
        void nextTick(() => pane.scrollTo({ top, behavior: 'instant' }));
    }
});
function revealSelection() {
    const root = editor.value;
    const scroller = root?.closest<HTMLElement>('.home-mobile-scroll, .chat-input-wrapper');
    const target = blockElement(selected.value);
    if (!scroller || !target || !sheet.value || !panel.value) return;
    const pane = scroller.getBoundingClientRect();
    const top = (toolbar.value?.getBoundingClientRect().bottom ?? menuTop.value) + 8;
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

function project(tiles: HomeTile[], narrow: boolean) {
    if (narrow === compact.value) projection.value = tiles;
}

function setPhoneGrid(layout: WorkspaceHomeLayout, tiles: HomeTile[]) {
    layout.compactColumns = 3;
    layout.compactGrid = [...tiles].sort(gridOrder);
}

function arrange(tiles: HomeTile[], narrow: boolean, id: string) {
    if (narrow !== compact.value) return;
    change('Updated the widget layout.', next => {
        if (narrow) setPhoneGrid(next, tiles);
        else next.grid = copy(tiles);
    });
    if (id) {
        selectBlock(id, !isMobile.value || panel.value === 'block');
        void nextTick(placeTools);
    } else clearSelection();
}
function resetPhoneLayout() {
    clearSelection();
    change('Restored automatic phone layout.', next => { delete next.compactGrid; delete next.compactColumns; });
}
function phoneNeighbor(direction: number) {
    const tile = selectedTile.value;
    if (!tile) return;
    return projection.value[projection.value.findIndex(t => t.id === tile.id) + direction];
}
function setTile(tile: HomeTile) {
    const next = bounds(tile);
    if (compact.value) {
        arrange(resizePhoneTile(projection.value, next), true, tile.id);
    } else arrange(placeTile(projection.value, next, false).tiles, false, tile.id);
}
function setTileStyle<K extends keyof WorkspaceHomeRowStyle>(key: K, value: WorkspaceHomeRowStyle[K]) {
    const tile = selectedTile.value;
    if (!tile) return;
    const style = { ...tile.style, [key]: value };
    if (!value) delete style[key];
    setTile({ ...tile, style });
}
function shift(dx: number, dy: number) {
    const tile = selectedTile.value;
    if (!tile) return;
    if (compact.value) {
        const peer = phoneNeighbor(dy);
        if (!peer) return;
        if (tile.w === peer.w && tile.h === peer.h) {
            // Match a drag to the adjacent slot without filling other empty cells.
            arrange(placeTile(projection.value, { ...tile, x: peer.x, y: peer.y }).tiles, true, tile.id);
            return;
        }
        const order = projection.value.filter(t => t.id !== tile.id);
        order.splice(order.indexOf(peer) + Number(dy > 0), 0, tile);
        arrange(flowPhoneTiles(order), true, tile.id);
        return;
    }
    arrange(placeTile(projection.value, { ...tile, x: tile.x + dx, y: tile.y + dy }).tiles, false, tile.id);
}
function shiftRow(direction: number) {
    const index = selectedBand.value;
    arrange(moveBand(projection.value, index, index + direction), compact.value, selected.value);
}
function tidy() {
    arrange(fitTiles(projection.value), compact.value, '');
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

function appendBlock(block: WorkspaceHomeBlock, preferred?: WorkspaceHomeColumns) {
    const place = target.value;
    if (!place || (!place.replace && blockCount.value >= maxBlocks)) return;
    const existing = place.replace ? locate(canvas.value, place.replace) : undefined;
    if (place.replace && !existing) return;
    change('Added ' + (blockLabel(block) || 'text') + '.', next => {
        if (existing) {
            next.rows[existing.row]!.cells[existing.cell]!.blocks[existing.index] = block;
            for (const list of [next.grid, next.compactGrid]) {
                const tile = list?.find(t => t.id === place.replace);
                if (tile) tile.id = block.id;
            }
            return;
        }
        const width = preferred ? Math.min(12, preferred * 4) : block.kind === 'action' ? 4 : 12;
        const base = projection.value;
        if (compact.value) {
            setPhoneGrid(next, insertPhoneTile(base, phoneTile(block, width), place.x, place.y));
        } else {
            const draft = newTile(block, place.y ?? 0, width);
            const tile = place.y == null ? firstOpening(base, draft) : { ...draft, x: place.x ?? 0 };
            next.grid = placeTile([...base, tile], tile, false).tiles;
        }
        appendHomeBlock(next, block);
    });
    if (!locate(canvas.value, block.id)) return;
    target.value = undefined;
    selectBlock(block.id);
    if (isMobile.value) focusInserted(block);
    else pendingFocus = block;
    void nextTick(() => blockElement(block.id)?.scrollIntoView({ block: 'nearest' }));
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

// The gallery traps focus until its close animation finishes.
let pendingFocus: WorkspaceHomeBlock | undefined;
function restorePickerFocus(event: Event) {
    const block = pendingFocus;
    pendingFocus = undefined;
    if (!block || target.value || selected.value !== block.id) return;
    event.preventDefault();
    focusInserted(block);
}
function focusInserted(block: WorkspaceHomeBlock) {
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
    if (id !== selected.value || !panel.value) sheetPage.value = 'main';
    selected.value = id;
    panel.value = openSettings ? 'block' : undefined;
}

const editor = ref<HTMLElement>();
// A background click focuses the dialog itself. Listen at that boundary,
// leaving portalled pickers and confirmation dialogs to own their shortcuts.
const keyboardRoot = computed(() => isMobile.value ? editor.value
    : editor.value?.closest<HTMLElement>('[role="dialog"]') ?? editor.value);
useEventListener(keyboardRoot, 'keydown', keyboard);
useResizeObserver(editor, ([entry]) => {
    if (entry?.contentRect.width) availableWidth.value = Math.floor(entry.contentRect.width);
});
function focusControl(selector: string) {
    void nextTick(() => editor.value?.querySelector<HTMLElement>(selector)?.focus());
}

/** Prefer the space above the selection, then look for a clear gap beside the stack. */
let occupiedOffsets: Array<{ left: number; right: number; top: number; bottom: number }> | undefined;
let toolsFrame = 0;
function scheduleTools(layoutChanged = true) {
    if (layoutChanged) occupiedOffsets = undefined;
    if (toolsFrame) return;
    toolsFrame = requestAnimationFrame(() => {
        toolsFrame = 0;
        placeTools();
    });
}
onBeforeUnmount(() => { if (toolsFrame) cancelAnimationFrame(toolsFrame); });
function placeTools() {
    const root = editor.value;
    const bar = (root?.querySelector('.home-edit-controls') ?? toolbar.value)?.getBoundingClientRect().bottom ?? 0;
    menuTop.value = Math.round(bar) + 8;
    const element = tools.value;
    const block = blockElement(selected.value);
    if (!root || !element || !block) {
        toolsAt.value = undefined;
        return;
    }
    const frame = root.getBoundingClientRect();
    const anchor = element.parentElement!.getBoundingClientRect();
    const target = block.getBoundingClientRect();
    const { width, height } = element.getBoundingClientRect();
    // Prefer a clear slot above or below, then the free gutter beside the block.
    const gap = 12;
    const pane = (root.closest('.home-studio, .chat-input-wrapper') ?? root).getBoundingClientRect();
    const center = Math.min(Math.max(target.left + (target.width - width) / 2, frame.left), frame.right - width);
    const aboveY = target.top - gap - height;
    const belowY = target.bottom + gap;
    // Line up the menu edge with the bottom of a shortcut so the icon
    // picker can extend beyond the side gutter without obscuring the preview.
    const sideY = Math.max(menuTop.value, target.bottom - height);
    const add = root.querySelector('.grid-add')?.getBoundingClientRect();
    const occupied = occupiedOffsets ??= [...root.querySelectorAll('.workspace-chat-home-block')]
        .filter(node => node !== block).map(node => {
            const box = node.getBoundingClientRect();
            return { left: box.left - target.left, right: box.right - target.left,
                top: box.top - target.top, bottom: box.bottom - target.top };
        });
    const candidates = [
        { left: center, top: aboveY }, { left: center, top: belowY },
        { left: target.right + 16, top: sideY }, { left: target.left - width - 16, top: sideY },
    ];
    const clear = candidates.find(({ left, top }) =>
        left >= pane.left + 6 && left + width < pane.right - 6 && top >= menuTop.value && top + height < pane.bottom &&
        (!add || top + height <= add.top || top >= add.bottom) &&
        !occupied.some(rect => rect.left + target.left < left + width && rect.right + target.left > left &&
            rect.top + target.top < top + height && rect.bottom + target.top > top));
    // No free slot? The toolbar stays in the sticky layout strip, in flow.
    // Its contents must never hide a neighboring widget or the Add button.
    if (!clear) {
        toolsAt.value = undefined;
        return;
    }
    const above = clear.top < target.top;
    const zoom = frame.width / root.offsetWidth || 1;
    const room = above ? clear.top - menuTop.value : pane.bottom - clear.top - height;
    toolsAt.value = {
        left: Math.round((clear.left - frame.left - frame.width / 2) / zoom),
        top: Math.round((clear.top - anchor.top) / zoom), above,
        menuHeight: Math.max(140, Math.floor((room - 32) / zoom) - 24),
    };
}
watch([selected, canvas, preview, isMobile, panel], () => scheduleTools(), { flush: 'post', deep: true });
useResizeObserver([editor, tools, toolbar], () => scheduleTools());
useEventListener(window, 'resize', () => scheduleTools(), { passive: true });
useEventListener(window, 'scroll', () => scheduleTools(false), { capture: true, passive: true });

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
    focusControl('.grid-add');
}

function duplicateBlock() {
    const place = locate(canvas.value, selected.value);
    const block = selectedBlock.value;
    if (!place || !block || blockCount.value >= maxBlocks) return;
    const duplicate = { ...copy(block), id: crypto.randomUUID() };
    const tile = selectedTile.value;
    if (!tile) return;
    change('Duplicated ' + blockLabel(block) + '.', next => {
        const added = { ...tile, id: duplicate.id, y: tile.y + tile.h };
        if (compact.value) setPhoneGrid(next, [...projection.value, firstOpening(projection.value, added)]);
        else next.grid = placeTile([...projection.value, added], added, false).tiles;
        appendHomeBlock(next, duplicate);
    });
    selectBlock(duplicate.id);
    focusBlock(duplicate.id);
}
function replaceWidget() {
    if (!selected.value) return;
    if (isMobile.value) panel.value = undefined;
    target.value = { replace: selected.value };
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
    if (isComposingKey(event)) return;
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
    if (event.defaultPrevented || isComposingKey(event)) return;
    if (event.key === 'Escape') {
        if (event.target instanceof HTMLElement && event.target.closest('[contenteditable]')) return;
        event.preventDefault();
        if (panel.value) {
            const id = selected.value;
            clearSelection();
            if (id) focusBlock(id);
        } else if (!saving.value) void closeEditor();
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
        const shortcut = 'shortcut' in place && place.shortcut;
        const data = await readTemplateImage(file, shortcut ? 'shortcut' : 'cover');
        if (request !== generation) return;
        const assetId = crypto.randomUUID();
        images.value = { ...images.value, [assetId]: data };
        if ('mode' in place) backdrop(value => { value[place.mode] = { assetId }; });
        else change(shortcut ? 'Updated shortcut image.' : 'Replaced artwork.', next => {
            const coords = locate(next, place.blockId);
            if (!coords) return;
            const item = next.rows[coords.row]!.cells[coords.cell]!.blocks[coords.index]!;
            if (item.kind === 'action' && shortcut) item.iconImage = { assetId };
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
            if (block.kind === 'action' && block.iconImage && missing.has(block.iconImage.assetId)) delete block.iconImage;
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
            const merged = reconcileHomeWidgets(canvas.value, current.layout, images.value, draftBase);
            if (!merged.layout) {
                error.value = 'Make room for the published widgets in your draft, then try again.';
                return;
            }
            const differences = [
                merged.deleted.length && 'Keep removed despite edits elsewhere — ' + merged.deleted.join(', '),
                merged.retired.length && 'Use published replacements and discard local settings — ' + merged.retired.join(', '),
                merged.settings.length && 'Keep your draft settings — ' + merged.settings.join(', '),
            ].filter(Boolean);
            if (differences.length && !await ask('Review widget changes', differences.join('\n\n'), 'Apply changes')) return;
            if (merged.retired.length || merged.added || merged.updated) {
                replaceLayout(merged.layout);
                clearSelection();
                widgetEditNotice.value = 'Your draft now includes the latest published widgets. Review them before publishing.';
            }
        }
        state.value = current;
        baseRevision.value = current.revision;
        draftBase = current.layout;
        conflict.value = false;
        if (!keep) {
            replaceLayout(current.layout);
            images.value = {};
            clearSelection();
        }
        await persistDraft();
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
        error.value = 'Publish up to six new images or saved designs at a time.';
        return;
    }
    saving.value = true;
    error.value = '';
    try {
        await pendingDraft;
        if (scope !== key.value || request !== generation) return;
        if (anotherEditor.value && !await ask('Publish your layout instead?', 'The other tab’s draft will stay saved.', 'Publish layout')) {
            confirm.value = false;
            return;
        }
        const publishing = localDraft;
        const settings = await $fetch<WorkspaceHomeSettings, '/api/workspaces/home'>('/api/workspaces/home', {
            method: 'POST',
            headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: {
                workspaceId: id, revision: baseRevision.value, layout: result?.data ?? null,
                ...(media.length && { uploads: media.map(([assetId, data]) => ({ id: assetId, data })) }),
            },
        });
        if (scope !== key.value || request !== generation) return;
        let cleanupFailed = false;
        try { await deleteWorkspaceHomeDraft(scope, publishing); }
        catch { cleanupFailed = true; }
        if (scope !== key.value || request !== generation) return;
        session.applyWorkspaceHome({ userId, workspaceId: id }, settings);
        emit('published');
        confirm.value = false;
        if (cleanupFailed) {
            draftWarning.value = 'Published. Could not clear the local draft.';
            state.value = settings;
            baseRevision.value = settings.revision;
            draftBase = settings.layout;
            replaceLayout(settings.layout);
            images.value = {};
        } else open.value = false;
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
        if (block.kind !== 'action') return;
        if (field === 'icon') delete block.iconImage;
        block[field] = value;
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
        const html = draftWidgetHtml(images.value[asset]) ?? await $fetch<string, string>(workspaceHomeAssetPath(asset), {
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
function showPicker(x?: number, y?: number) {
    if (blockCount.value >= maxBlocks) {
        error.value = 'Remove a widget before adding another. Home holds up to 32 widgets.';
        return;
    }
    clearSelection();
    target.value = { x, y };
}
function closePicker() {
    const place = target.value;
    target.value = undefined;
    if (place?.replace) focusBlock(place.replace);
    else if (place?.x == null) {
        void nextTick(() => toolbar.value?.querySelector<HTMLElement>('.home-more')?.focus());
    } else focusControl('.grid-add');
}
const fieldValue = (event: Event) => (event.target as HTMLInputElement).value;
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
    if (!icon) return canvas.value;
    return { ...canvas.value, rows: canvas.value.rows.map(row => ({ ...row, cells: row.cells.map(cell => ({
        ...cell, blocks: cell.blocks.map(block => block.id === selected.value && block.kind === 'action' ? { ...block, icon, iconImage: undefined } : block),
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
const publishBlocked = computed(() => !state.value?.canEdit || state.value.readFailed || conflict.value ||
    missingArtwork.value.size > 0 || loading.value || uploading.value || saving.value);
const canFinishChoice = computed(() => !!agentChoice.value && !dirty.value && !pendingCopy.value &&
    !publishBlocked.value && !draftWarning.value && !writing.value &&
    !!state.value?.layout && !!locate(state.value.layout, agentChoice.value.placementId));
const status = computed(() => {
    if (conflict.value) return { tone: 'warning', label: 'Draft out of date' };
    if (draftWarning.value) return { tone: 'warning', label: 'Check draft storage' };
    if (writing.value) return { tone: 'draft', label: 'Saving draft…' };
    if (dirty.value) return { tone: 'draft', label: 'Draft saved on this device' };
    if (canFinishChoice.value) return {
        tone: 'choice',
        label: agentChoice.value?.persisted ? 'Agent saved on this device' : 'Agent selected for this visit only',
    };
    return null;
});
const historyItems = computed(() => [
    { label: 'Undo', icon: 'i-lucide-undo-2', disabled: !history.canUndo.value, onSelect: () => undo() },
    { label: 'Redo', icon: 'i-lucide-redo-2', disabled: !history.canRedo.value, onSelect: () => undo(true) },
]);
const moreItems = computed(() => preview.value ? [historyItems.value] : [[
    ...historyInMenu.value ? historyItems.value : [],
    { label: 'Add widget', icon: 'i-lucide-plus', disabled: blockCount.value >= maxBlocks, onSelect: () => showPicker() },
    ...backdropInMenu.value ? [{ label: 'Backdrop', icon: 'i-lucide-wallpaper', onSelect: () => { clearSelection(); panel.value = 'backdrop'; } }] : [],
    ...compact.value && canvas.value.compactGrid ? [{ label: 'Use desktop order', icon: 'i-lucide-rotate-ccw', onSelect: resetPhoneLayout }] : [],
    { label: 'Close gaps', icon: 'i-lucide-layout-grid', disabled: !blockCount.value, onSelect: tidy },
    { label: 'Reset to theme', icon: 'i-lucide-rotate-ccw', disabled: layout.value === null, onSelect: resetToTheme },
    {
        label: 'Clear layout', icon: 'i-lucide-eraser', color: 'error' as const,
        disabled: !!layout.value && !layout.value.rows.length && layout.value.backdrop === undefined, onSelect: emptyHome,
    },
]]);
onMounted(() => { announce('Editing the start screen. Select anything to change it.'); });
</script>

<template>
    <AppModal v-if="decision" :open="true" :title="decision.title" size="sm" @update:open="!$event && answer(false)">
        <p class="whitespace-pre-line text-sm">{{ decision.message }}</p>
        <template #footer>
            <UButton color="neutral" variant="outline" data-home-cancel @click="answer(false)">Cancel</UButton>
            <UButton color="primary" data-home-confirm @click="answer(true)">{{ decision.action }}</UButton>
        </template>
    </AppModal>
    <DefineEditor>
    <div
        ref="editor" class="home-edit" :class="{ 'chat-empty-state': isMobile, 'home-edit--preview': preview }"
        :style="sheetSpace ? { paddingBottom: sheetSpace + 'px' } : undefined"
        :data-layout="isMobile ? appearance?.layout ?? 'cards' : undefined"
        role="region" aria-label="Customize start screen"
    >
        <div role="status" aria-live="polite" class="sr-only">{{ notice }}</div>
        <div v-if="recovery && !panel && !preview" class="home-recovery">
            {{ recovery }}
            <UButton variant="link" color="primary" @click="undo()">Undo</UButton>
        </div>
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
        <DefineTileStyle>
            <template v-if="selectedTile">
                <section class="home-sheet-section">
                    <h4>Background</h4>
                    <div class="home-surfaces" role="group" aria-label="Widget background">
                        <button
                            v-for="option in surfaces" :key="option.label" type="button" class="home-surface"
                            :aria-pressed="selectedTile.style?.surface === option.value"
                            @click="setTileStyle('surface', option.value)"
                        >
                            <span class="home-surface-swatch" :data-swatch="option.value ?? 'theme'" aria-hidden="true" />
                            {{ option.label }}
                        </button>
                    </div>
                </section>
                <section class="home-sheet-section">
                    <h4>Padding</h4>
                    <div class="home-seg home-seg--fill" role="group" aria-label="Widget padding">
                        <button
                            v-for="option in spacings" :key="option.label" type="button" class="flex-1"
                            :aria-pressed="selectedTile.style?.spacing === option.value"
                            @click="setTileStyle('spacing', option.value)"
                        >{{ option.label }}</button>
                    </div>
                </section>
                <section class="home-sheet-section">
                    <h4>Vertical alignment</h4>
                    <div class="home-seg home-seg--fill" role="group" aria-label="Vertical alignment">
                        <button v-for="option in alignments" :key="option.label" type="button"
                            :aria-pressed="selectedTile.style?.align === option.value"
                            @click="setTileStyle('align', option.value)">{{ option.label }}</button>
                    </div>
                </section>
            </template>
        </DefineTileStyle>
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
                <div v-if="selectedBlock?.kind === 'action' && (state?.canUploadArtwork || selectedBlock.iconImage)" class="home-sheet-line">
                    <img v-if="selectedBlock.iconImage" alt="" class="size-9 rounded-lg object-cover"
                        :src="images[selectedBlock.iconImage.assetId] ?? workspaceHomeAssetPath(selectedBlock.iconImage.assetId)" />
                    <UButton v-if="state?.canUploadArtwork" size="sm" color="neutral" variant="soft" icon="i-lucide-upload"
                        :disabled="uploading" @click="chooseMedia({ blockId: selected, shortcut: true })">
                        {{ selectedBlock.iconImage ? 'Replace image' : 'Upload square image' }}
                    </UButton>
                    <UButton v-if="selectedBlock.iconImage" size="sm" color="neutral" variant="ghost"
                        @click="actionField('icon', selectedBlock.icon)">Use icon</UButton>
                </div>
                <UInput v-model="iconQuery" icon="i-lucide-search" size="sm" placeholder="Search icons" aria-label="Search icons" class="w-full" />
                <div v-if="shownIcons.length" class="home-icon-grid" role="group" aria-label="Icons">
                    <UTooltip v-for="name in shownIcons" :key="name" :text="name.replaceAll('-', ' ')" :delay-duration="400">
                        <button
                            type="button" class="home-icon-option" :aria-label="name.replaceAll('-', ' ')"
                            :aria-pressed="selectedBlock?.kind === 'action' && !selectedBlock.iconImage && selectedBlock.icon === 'lucide:' + name"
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
        <DefinePhoneWidth>
            <div v-if="selectedTile" class="phone-width" role="group" aria-label="Width">
                <button v-for="units in 3" :key="units" type="button"
                    :aria-label="units + (units === 1 ? ' column' : ' columns')"
                    :aria-pressed="selectedTile.w === units * phoneTileWidth"
                    @click="selectedTile.w !== units * phoneTileWidth && setTile({ ...selectedTile, w: units * phoneTileWidth })">
                    <span class="size-diagram" aria-hidden="true" :style="{ width: units * 10 + 4 + 'px' }" />
                    {{ units }} × {{ selectedTile.h }}
                </button>
            </div>
        </DefinePhoneWidth>
        <DefineWidth>
            <template v-if="selectedTile">
                <ReusePhoneWidth v-if="compact && !isMobile" />
                <div v-else-if="!compact" class="home-width" role="group" aria-label="Width">
                    <span>Width</span>
                    <button type="button" aria-label="Narrower" :disabled="selectedTile.w <= 3" @click="setTile({ ...selectedTile, w: selectedTile.w - 1 })">−</button>
                    <output>{{ selectedTile.w }} / 12</output>
                    <button type="button" aria-label="Wider" :disabled="selectedTile.w === 12" @click="setTile({ ...selectedTile, w: selectedTile.w + 1 })">+</button>
                </div>
                <div class="home-width" role="group" aria-label="Height">
                    <span>Height</span>
                    <button type="button" aria-label="Shorter" :disabled="selectedTile.h <= 1" @click="setTile({ ...selectedTile, h: selectedTile.h - 1, fixed: true })">−</button>
                    <output>{{ selectedTile.fixed ? selectedTile.h : 'Auto' }}</output>
                    <button type="button" aria-label="Taller" :disabled="selectedTile.h >= 24" @click="setTile({ ...selectedTile, h: selectedTile.h + 1, fixed: true })">+</button>
                </div>
                <UButton v-if="selectedTile.fixed" color="neutral" variant="ghost" size="sm" @click="setTile({ ...selectedTile, fixed: undefined })">Fit height to content</UButton>
                <div v-if="gridBands(projection).length > 1" class="home-sheet-grid">
                        <UButton color="neutral" variant="soft" size="sm" :disabled="selectedBand <= 0" @click="shiftRow(-1)">Move row up</UButton>
                        <UButton color="neutral" variant="soft" size="sm" :disabled="selectedBand >= gridBands(projection).length - 1" @click="shiftRow(1)">Move row down</UButton>
                </div>
                <ReuseTileStyle v-if="isMobile" />
                <details v-else class="home-icon-details"><summary>Appearance</summary><ReuseTileStyle /></details>
            </template>
        </DefineWidth>
        <DefineSheet>
                <header class="home-sheet-header">
                    <UButton v-if="sheetPage !== 'main'" color="neutral" variant="ghost" icon="i-lucide-chevron-left"
                        aria-label="Back to widget options" @click="sheetPage = 'main'" />
                    <h3 class="home-sheet-title min-w-0 flex-1">
                        {{ panel === 'backdrop' ? 'Backdrop' : sheetPage === 'layout' ? 'Layout and style'
                            : selectedBlock && (blockLabel(selectedBlock) || kindName(selectedBlock)) }}
                    </h3>
                    <UButton icon="i-lucide-x" color="neutral" variant="ghost" aria-label="Close element controls" @click="clearSelection" />
                </header>

                <div :key="sheetPage" class="home-sheet-body">
                    <template v-if="panel === 'backdrop'">
                        <ReuseBackdrop />
                    </template>

                    <template v-else-if="selectedBlock">
                        <div v-if="sheetPage === 'main'" class="widget-options">
                            <ReusePhoneWidth v-if="compact" />
                            <button v-if="selectedBlock.kind === 'action' || selectedBlock.kind === 'artwork' || isText(selectedBlock) || hasWidgetSettings"
                                type="button" @click="sheetPage = 'content'">
                                <UIcon name="i-lucide-pencil" />
                                {{ selectedBlock.kind === 'action' ? 'Edit shortcut' : selectedBlock.kind === 'artwork' ? 'Edit image' : isText(selectedBlock) ? 'Text style' : 'Widget settings' }}
                                <UIcon name="i-lucide-chevron-right" />
                            </button>
                            <button type="button" @click="sheetPage = 'layout'">
                                <UIcon name="i-lucide-sliders-horizontal" />Layout and style<UIcon name="i-lucide-chevron-right" />
                            </button>
                            <SaveHomeWidget v-if="selectedBlock.kind === 'generated'" :block="selectedBlock" :html="draftWidgetHtml(images[selectedBlock.assetId])" />
                            <button v-if="selectedBlock.kind === 'widget' || selectedBlock.kind === 'generated'" type="button" @click="replaceWidget">
                                <UIcon name="i-lucide-repeat-2" />Replace<UIcon name="i-lucide-chevron-right" />
                            </button>
                            <div class="widget-option-actions">
                                <button type="button" :disabled="blockCount >= maxBlocks" @click="duplicateBlock"><UIcon name="i-lucide-copy" />Duplicate</button>
                                <button type="button" class="remove-widget" @click="removeBlock"><UIcon name="i-lucide-trash-2" />Remove</button>
                            </div>
                        </div>
                        <section v-else-if="sheetPage === 'layout'" class="home-sheet-section">
                            <div class="home-sheet-grid">
                                <UButton color="neutral" variant="soft" icon="i-lucide-arrow-up" :disabled="compact && !phoneNeighbor(-1)" @click="shift(0, -1)">{{ compact ? 'Move earlier' : 'Move up' }}</UButton>
                                <UButton color="neutral" variant="soft" icon="i-lucide-arrow-down" :disabled="compact && !phoneNeighbor(1)" @click="shift(0, 1)">{{ compact ? 'Move later' : 'Move down' }}</UButton>
                            </div>
                            <ReuseWidth />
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
                            <!-- Editing the first field reveals Reset on blur. Reserve its
                                 height so Close stays under the finger during the tap. -->
                            <div class="home-sheet-line min-h-11 justify-between">
                                <h4>Shortcut</h4>
                                <UButton v-if="selectedBlock.label || selectedBlock.icon || selectedBlock.iconImage || selectedBlock.description !== undefined" color="neutral" variant="ghost" size="sm" icon="i-lucide-rotate-ccw" class="-me-2.5" @click="updateBlock('Restored the theme action.', block => { if (block.kind === 'action') { delete block.label; delete block.description; delete block.icon; delete block.iconImage; } })">Use theme defaults</UButton>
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
        </DefineSheet>
        <input ref="fileInput" type="file" accept="image/jpeg,image/png,image/webp" hidden @change="upload" />
        <!-- Keep the draft backdrop outside the phone scroller so it covers
             the same pane as the published backdrop, including the composer. -->
        <Teleport :to="backdropHost ?? 'body'" :disabled="!isMobile || !backdropHost">
            <WorkspaceChatHomeBackdrop
                class="home-edit-backdrop"
                :backdrop="canvas.backdrop" :appearance="appearance" :media-variants="mediaVariants"
                :draft-images="images"
            />
        </Teleport>

        <DefineTools>
            <div
                v-if="!isMobile && !preview && selectedBlock && panel === 'block'" v-show="!moving"
                ref="tools" class="home-tools" :class="{ floating: toolsAt }" role="toolbar" aria-label="Block tools"
                :style="toolsAt ? { left: 'calc(50% + ' + toolsAt.left + 'px)', top: toolsAt.top + 'px' } : undefined"
            >
                <template v-if="selectedBlock.kind === 'action'">
                    <UPopover :content="toolMenu" @update:open="(value: boolean) => { if (!value) closeIcons(); }">
                        <UButton color="neutral" variant="ghost" size="sm" :icon="selectedBlock.iconImage ? 'i-lucide-image' : selectedBlock.icon?.replace('lucide:', 'i-lucide-') ?? 'i-lucide-shapes'" trailing-icon="i-lucide-chevron-down" title="Icon"><span class="home-label">Icon</span></UButton>
                        <template #content>
                            <div class="home-menu home-menu--icons" :style="toolsAt && { '--picker-height': toolsAt.menuHeight + 'px' }">
                                <ReuseIconPicker />
                            </div>
                        </template>
                    </UPopover>
                    <UTooltip text="Use theme label, description, and icon">
                        <UButton
                            color="neutral" variant="ghost" size="sm" square icon="i-lucide-rotate-ccw" aria-label="Use theme defaults"
                            @click="updateBlock('Restored the theme action.', block => { if (block.kind === 'action') { delete block.label; delete block.description; delete block.icon; delete block.iconImage; } })"
                        />
                    </UTooltip>
                </template>
                <template v-else-if="selectedBlock.kind === 'heading' || selectedBlock.kind === 'text'">
                    <UPopover :content="toolMenu">
                        <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-palette" trailing-icon="i-lucide-chevron-down" title="Color"><span class="home-label">Color</span></UButton>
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
                    <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-upload" :disabled="uploading || !state?.canUploadArtwork" @click="chooseMedia({ blockId: selected })" title="Replace"><span class="home-label">Replace</span></UButton>
                    <UPopover :content="toolMenu">
                        <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-text" trailing-icon="i-lucide-chevron-down" title="Alt text"><span class="home-label">Alt text</span></UButton>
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
                    <SaveHomeWidget v-if="selectedBlock.kind === 'generated'" compact :block="selectedBlock" :html="draftWidgetHtml(images[selectedBlock.assetId])" />
                    <UPopover v-if="hasWidgetSettings" :content="toolMenu">
                        <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-settings-2" trailing-icon="i-lucide-chevron-down" title="Settings"><span class="home-label">Settings</span></UButton>
                        <template #content><div class="home-menu"><ReuseWidgetSettings /></div></template>
                    </UPopover>
                    <UButton color="neutral" variant="ghost" size="sm" icon="i-lucide-repeat-2" @click="replaceWidget" title="Replace"><span class="home-label">Replace</span></UButton>
                </template>
                <UPopover v-if="selectedTile" :content="toolMenu">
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
        </DefineTools>

        <div class="home-edit-controls">
            <Teleport :to="toolbarHost ?? 'body'" :disabled="!docked">
                <div ref="toolbar" class="home-edit-bar" :class="{ 'phone-bar': isMobile, docked }" @keydown="docked && keyboard($event)" role="toolbar" aria-label="Start screen editing">
                    <UTooltip text="Close editor">
                        <UButton color="neutral" variant="ghost" :icon="closeIcon" aria-label="Close editor"
                            class="home-bar-icon" :disabled="saving" @click="closeEditor()" />
                    </UTooltip>
                    <div class="home-seg" role="group" aria-label="Editor view">
                        <button v-if="singleViewButton" type="button" :title="preview ? 'Edit' : 'Preview'"
                            :aria-label="preview ? 'Edit' : 'Preview'" @click="preview = !preview; clearSelection()">
                            <UIcon :name="preview ? 'i-lucide-pencil' : 'i-lucide-eye'" aria-hidden="true" />
                        </button>
                        <template v-else>
                            <button type="button" title="Edit" :aria-pressed="!preview" @click="preview = false">
                                <UIcon name="i-lucide-pencil" aria-hidden="true" /><span class="home-label">Edit</span>
                            </button>
                            <button type="button" title="Preview" :aria-pressed="preview" @click="preview = true; clearSelection()">
                                <UIcon name="i-lucide-eye" aria-hidden="true" /><span class="home-label">Preview</span>
                            </button>
                        </template>
                    </div>
                    <div class="home-edit-tools" :inert="!state?.canEdit || state.readFailed">
                        <template v-if="!historyInMenu">
                            <UTooltip text="Undo" :kbds="['meta', 'z']">
                                <UButton icon="i-lucide-undo-2" color="neutral" variant="ghost" aria-label="Undo layout change" class="home-bar-icon" :disabled="!history.canUndo.value" @click="undo()" />
                            </UTooltip>
                            <UTooltip text="Redo" :kbds="['meta', 'shift', 'z']">
                                <UButton icon="i-lucide-redo-2" color="neutral" variant="ghost" aria-label="Redo layout change" class="home-bar-icon" :disabled="!history.canRedo.value" @click="undo(true)" />
                            </UTooltip>
                        </template>
                        <UPopover
                            v-if="!preview && !backdropInMenu" :open="panel === 'backdrop'" :content="{ ...menu(), align: 'start' }"
                            @update:open="(value: boolean) => { if (value) { clearSelection(); panel = 'backdrop'; } else if (panel === 'backdrop') panel = undefined; }"
                        >
                            <UButton
                                icon="i-lucide-wallpaper" color="neutral" :variant="panel === 'backdrop' ? 'soft' : 'ghost'"
                                class="home-edit-label-button" title="Backdrop" :aria-pressed="panel === 'backdrop'"
                            ><span class="home-label">Backdrop</span></UButton>
                            <template #content><div class="home-menu"><ReuseBackdrop /></div></template>
                        </UPopover>
                        <UDropdownMenu v-if="!preview || historyInMenu" :items="moreItems" :content="{ align: 'end' }">
                            <UButton icon="i-lucide-ellipsis" color="neutral" variant="ghost" :aria-label="preview ? 'Undo and redo' : 'More layout options'" class="home-bar-icon home-more" />
                        </UDropdownMenu>
                    </div>
                    <UButton
                        v-if="canFinishChoice" class="home-publish" color="primary" variant="solid"
                        aria-label="Done" icon="i-lucide-check" @click="closeEditor()"
                    >Done</UButton>
                    <UButton
                        v-else class="home-publish" color="primary" variant="solid" aria-label="Publish" icon="i-lucide-send"
                        :disabled="publishBlocked || !dirty"
                        @click="finishCopy(); confirm = true"
                    ><span class="home-publish-label">Publish</span></UButton>
                </div>
            </Teleport>
            <div v-if="!isMobile" class="home-layout-controls">
                <div class="home-seg" role="group" aria-label="Layout to customize">
                    <button type="button" :aria-pressed="!compact" @click="chooseLayout(false)">
                        <UIcon name="i-lucide-monitor" aria-hidden="true" />Desktop
                    </button>
                    <button type="button" :aria-pressed="compact" @click="chooseLayout(true)">
                        <UIcon name="i-lucide-smartphone" aria-hidden="true" />Phone
                    </button>
                </div>
                <ReuseTools />
                <template v-if="preview && !compact">
                    <div class="home-seg" role="group" aria-label="Preview sizes">
                        <button v-for="size in presets" :key="size.width" type="button"
                            :aria-pressed="previewWidth === size.width" @click="previewWidth = size.width">{{ size.label }}</button>
                    </div>
                    <label class="home-preview-size">
                        <input v-model.number="previewWidth" aria-label="Preview width" type="range"
                            min="280" :max="Math.min(desktopCanvasWidth, availableWidth)" step="1" />
                        <output>{{ canvasWidth }} px</output>
                    </label>
                </template>
            </div>
            <div v-if="!docked" class="home-edit-status" :data-tone="status?.tone" aria-live="polite">
                <span v-if="compact && isMobile">Phone layout</span>
                <span v-if="loading || status" :class="{ 'or3-loading-delay': loading }">{{ loading ? 'Loading…' : status?.label }}</span>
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
                    <UButton v-if="anotherEditor" size="sm" color="neutral" variant="soft" @click="reloadDraft">Load other draft</UButton>
                </p>
                <p v-if="widgetEditNotice" class="home-callout" role="status">
                    <UIcon name="i-lucide-info" aria-hidden="true" /><span>{{ widgetEditNotice }}</span>
                </p>
                <p v-if="state && !state.canEdit && !state.readFailed" class="home-callout" role="status">
                    <UIcon name="i-lucide-lock" aria-hidden="true" />
                    <span>This workspace provider does not support start screen publishing.</span>
                </p>
            </div>
        </div>
        <WorkspaceChatHome
            v-if="state && !state.readFailed"
            :layout="shown" :preview-workspace-id="workspaceId" :appearance="appearance" :media-variants="mediaVariants"
            :draft-images="images" :editing="!preview" :preview="preview" :phone="compact"
            :canvas-width="isMobile ? undefined : canvasWidth"
            :available-actions="availableActions" owner
            :override-block="inlineText" :editing-action="editingAction"
            :selected="selected" :typing="typingOnCanvas" :block-label="blockLabel"
            @arrange="arrange" @projection="project" @moving="moving = $event"
            @agent-chosen="(placementId, persisted) => agentChoice = { placementId, persisted }"
            @select="(block, controls) => controls ? selectBlock(block.id, true) : tapBlock(block)"
            @pick="selectBlock($event, false)"
            @add="showPicker" @dismiss="clearSelection"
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

        </WorkspaceChatHome>
        <div v-if="docked && !preview && (loading || status)" class="home-edit-status mt-3" :data-tone="status?.tone" aria-live="polite">
            <span :class="{ 'or3-loading-delay': loading }">{{ loading ? 'Loading…' : status?.label }}</span>
        </div>
        <p v-if="!preview && blockCount && (isMobile || !selected)" class="home-edit-hint" :class="{ invisible: selected }">
            {{ isMobile ? 'Hold to move. Tap for options.' : 'Drag to move. Select a widget to resize it.' }}
        </p>

        <!-- Narrow desktop windows also open Backdrop from the menu. -->
        <ResponsiveSettingsSurface
            v-if="isMobile || (backdropInMenu && panel === 'backdrop')" :open="!!panel && !preview" mobile fit-content :title="sheetLabel" description="Change the selected part of the start screen."
            @update:open="value => { if (!value) clearSelection(); }"
        >
            <template #content>
                <div ref="sheet" class="home-sheet"><ReuseSheet /></div>
            </template>
        </ResponsiveSettingsSurface>

        <DefineGallery>
            <div class="home-gallery" :class="{ 'home-gallery--phone': isMobile }">
                <UInput ref="searchField" v-model="query" v-bind="widgetSearch" :icon="searchIcon"
                    placeholder="Search widgets" aria-label="Search widgets" autocomplete="off"
                    :autofocus="!isMobile" maxlength="120" class="w-full shrink-0" @keydown.enter="acceptEnter($event) && pickerGroups[0]?.items[0]?.onSelect()">
                    <template v-if="query" #trailing>
                        <UButton type="button" color="neutral" variant="ghost" :icon="closeIcon"
                            aria-label="Clear search" @pointerdown.prevent @click="query = ''; searchField?.inputRef?.focus()" />
                    </template>
                </UInput>
                <div class="home-gallery-results">
                    <p v-if="libraryError" class="text-sm text-error" role="alert">{{ libraryError }}</p>
                    <div v-if="!pickerGroups.length" role="status" class="text-sm text-muted">
                        No saved widgets or shortcuts found.
                    </div>
                    <section v-for="group in pickerGroups" :key="group.label">
                        <h4>{{ group.label }}</h4>
                        <div class="home-gallery-grid" :class="{ 'home-gallery-content': group.label === 'Content' }">
                            <div v-for="(item, i) in group.items" :key="i" class="relative">
                                <button type="button" class="gallery-item" @click="item.onSelect()">
                                    <UIcon :name="item.icon" aria-hidden="true" />{{ item.label }}
                                    <span v-if="item.source" class="text-xs text-muted">{{ item.source }}</span>
                                </button>
                                <button v-if="item.remove" type="button" class="gallery-remove" title="Remove from saved widgets"
                                    :aria-label="'Remove ' + item.label + ' from saved widgets'" @click="item.remove">
                                    <UIcon name="i-lucide-x" aria-hidden="true" />
                                </button>
                            </div>
                        </div>
                    </section>
                </div>
            </div>
        </DefineGallery>
        <DefineCreateWidget>
            <UButton type="button" block color="primary" variant="solid" icon="i-lucide-sparkles"
                class="max-md:min-h-[48px]!" title="Opens a draft in chat for you to review before sending" @click="closeEditor(true)">
                Create widget
            </UButton>
        </DefineCreateWidget>
        <ResponsiveSettingsSurface v-if="isMobile" mobile manual-focus-return :open="!!target"
            :title="pickerTitle" :description="pickerDescription" @update:open="value => { if (!value) closePicker(); }">
            <template #content>
                <header class="home-sheet-header shrink-0">
                    <h3 class="home-sheet-title home-gallery-title flex-1">{{ pickerTitle }}</h3>
                    <UButton type="button" color="neutral" variant="ghost" :icon="closeIcon"
                        aria-label="Close widget gallery" @click="closePicker" />
                </header>
                <ReuseGallery />
                <footer class="shrink-0 px-4 py-3">
                    <ReuseCreateWidget />
                </footer>
            </template>
        </ResponsiveSettingsSurface>
        <UModal v-else :ui="{ content: 'h-[min(680px,85dvh)]' }" :open="!!target" :title="pickerTitle"
            :content="{ onCloseAutoFocus: restorePickerFocus }" :description="pickerDescription"
            @update:open="(value: boolean) => { if (!value) closePicker(); }">
            <template #body><ReuseGallery /></template>
            <template #footer><ReuseCreateWidget /></template>
        </UModal>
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
                    <UButton icon="i-lucide-send" class="justify-center" :loading="saving" :disabled="conflict" @click="publish">Publish</UButton>
                </div>
            </template>
        </UModal>
    </div>
    </DefineEditor>
    <ReuseEditor v-if="isMobile" />
    <UModal v-else :open="open" fullscreen :transition="false" :dismissible="false"
        title="Customize start screen" description="Edit the desktop and phone layouts or preview different widths."
        :content="{ onCloseAutoFocus: (event: Event) => event.preventDefault() }">
        <template #content>
            <div class="home-studio"><ReuseEditor /></div>
        </template>
    </UModal>
</template>

<style scoped>
/* The desktop canvas has its own scrollport, independent of the pane
   that opened it. The phone editor stays in its original shell. */
.home-studio {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    padding: 0 clamp(20px, 5vw, 48px) 72px;
    background: var(--md-surface);
    container: chat-pane / size;
}
.home-studio .home-edit {
    display: flex;
    flex-direction: column;
    color: var(--md-on-surface);
    text-align: center;
    margin-inline: auto;
    max-width: 780px;
    align-items: stretch;
    min-height: 100%;
}
.home-studio .home-edit-controls {
    display: block;
    position: sticky;
    top: 0;
    z-index: 5;
    padding: 22px 0 12px;
    margin-bottom: 22px;
}
.home-layout-controls, .home-preview-size {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 12px;
}
.home-layout-controls {
    position: relative;
    width: fit-content;
    max-width: 100%;
    margin: 0 auto 6px;
    border-radius: var(--home-round);
    padding: 4px;
    background: color-mix(in srgb, var(--md-surface) 90%, transparent);
    backdrop-filter: blur(14px);
}
.home-preview-size {
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    padding: 0 12px;
}
.home-preview-size input { width: 112px; accent-color: var(--md-primary); cursor: ew-resize; }
.home-preview-size output { min-width: 6ch; }
.home-studio .home-edit-status { margin-bottom: 0; }
.home-studio .home-edit-status:empty { display: none; }
.home-studio .home-edit--preview :deep(.workspace-chat-home) {
    outline: 1px dashed color-mix(in srgb, var(--md-outline) 42%, transparent);
    outline-offset: 12px;
    border-radius: var(--md-border-radius-large, 14px);
}
.home-edit {
    /* Pills and round badges follow the theme's corner scale, so square themes stay square. */
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
    --home-round: calc(var(--md-border-radius, 10px) * 3);
    position: relative;
    width: 100%;
    padding: 0;
    min-width: 0;
    max-width: 780px;
    container: home-editor / inline-size;
}
.home-edit :deep(:is([contenteditable="true"], input, textarea)) { -webkit-user-select: text; user-select: text; -webkit-touch-callout: default; }
.home-edit :deep(.workspace-chat-home) { margin-inline: auto; }
.home-edit-controls { display: contents; }
.home-edit-status > span + span::before { content: '·'; margin-inline-end: 9px; }
/* While editing, the canvas is a plain grid inside that placement. */
.home-edit :deep(.chat-empty-state.workspace-chat-home--editing[data-layout]) {
    flex: none;
    min-height: auto;
    justify-content: normal;
    align-items: normal;
}
/* The pane is the containing block (see ChatContainer), so these stay pinned. */
.home-edit-backdrop { z-index: -1; }
.home-edit > .home-edit-backdrop { position: fixed; }

/* Floating bar */
.home-edit-bar {
    position: sticky;
    z-index: 4;
    top: 0;
    flex: none;
    margin: 0 auto 4px;
    display: flex;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    width: 100%;
    max-width: 660px;
    flex-wrap: nowrap;
    padding: 5px;
    border: var(--md-border-width, 1px) solid var(--md-border-color, var(--md-outline-variant));
    border-radius: min(var(--home-round), 26px);
    background: color-mix(in srgb, var(--md-surface) 88%, transparent);
    backdrop-filter: blur(14px) saturate(1.4);
    box-shadow: var(--app-elevation-low, 0 2px 6px rgb(0 0 0 / 0.08));
    white-space: nowrap;
}
.home-edit-bar :deep(button) { border-radius: var(--home-round); }
.home-edit-status {
    display: flex;
    justify-content: center;
    flex-wrap: wrap;
    gap: 12px;
    font-size: 12px;
    color: var(--md-on-surface-variant);
    margin-bottom: 16px;
}
/* The docked phone toolbar sits outside the scrollable canvas. Keep feedback in view on long layouts. */
.home-edit > .home-edit-status[data-tone='choice'] {
    position: sticky;
    bottom: 0;
    z-index: 3;
    width: fit-content;
    margin-inline: auto;
    padding: 4px 10px;
    border-radius: var(--home-round);
    background: var(--md-surface);
    pointer-events: none;
}
.home-gallery, .home-gallery-results { display: grid; gap: 18px; }
.home-gallery--phone {
    display: flex; flex-direction: column; flex: 1; min-height: 0;
    gap: 12px; padding-inline: 16px;
}
.home-gallery--phone .home-gallery-results {
    overflow-y: auto; overscroll-behavior: contain; align-content: start;
    padding: 4px; margin-inline: -4px;
}
.home-gallery--phone .home-gallery-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.home-gallery--phone .home-gallery-content { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.home-gallery--phone .home-gallery-content .gallery-item { min-height: 76px; padding-inline: 4px; }
.home-gallery h4 { font-weight: 600; font-size: 13px; margin-bottom: 8px; }
.home-gallery-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 10px; }
.gallery-remove { position: absolute; inset: 2px 2px auto auto; width: 30px; height: 30px; display: grid; place-items: center; }
.gallery-remove:hover { color: var(--md-error); }
.gallery-item {
    width: 100%; height: 100%;
    min-height: 92px; display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 9px; padding: 10px; color: var(--md-on-surface); background: var(--md-surface-container);
    border: 1px solid var(--md-outline-variant); border-radius: var(--md-border-radius-large, 14px);
    font-size: 13px; line-height: 1.3; overflow-wrap: anywhere;
}
.gallery-item:hover, .gallery-item:focus-visible { border-color: var(--md-primary); background: var(--md-surface-hover); }
.gallery-item > :first-child { color: var(--md-primary); font-size: 24px; }
.home-edit-tools { margin-inline: auto; display: flex; align-items: center; gap: inherit; transition: opacity var(--app-motion-duration-fast, 120ms) var(--app-motion-easing-standard, ease); }
.home-edit-tools[inert] { opacity: 0.35; }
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
:is(.home-seg button, .gallery-item, .gallery-remove):focus-visible {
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

.home-inline-text {
    display: block;
    border-radius: var(--md-border-radius-small, 6px);
    outline: none;
    cursor: text;
}
.home-inline-text:focus-visible { box-shadow: 0 0 0 4px color-mix(in srgb, var(--md-primary) 14%, transparent); }

/* Phone settings sheet */
.home-sheet {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
}
/* Desktop block toolbar and its small menus */
.home-tools {
    position: static;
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
    box-shadow: var(--app-elevation-low, 0 2px 6px rgb(0 0 0 / 0.08));
    white-space: nowrap;
}
.home-tools.floating { position: absolute; }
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
.home-menu--icons .home-icons {
    display: flex;
    flex-direction: column;
    width: 284px;
    max-height: var(--picker-height, 320px);
}
.home-icons-empty { padding: 12px 4px; font-size: 13px; color: var(--md-on-surface-variant); }
.home-sheet-header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 14px 10px 20px;
}
.home-sheet-title { font-size: 17px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.widget-options { padding: 0 4px; }
.widget-options button, .phone-width button {
    min-height: 48px;
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 15px;
    font-weight: 500;
    border-radius: var(--md-border-radius, 10px);
}
.widget-options > button { padding: 0 6px; width: 100%; }
.widget-options > button :last-child { margin-inline-start: auto; color: var(--md-on-surface-variant); }
.widget-options button:active { background: var(--md-surface-container-high); }
.widget-options button:disabled { opacity: .45; }
.widget-options :deep(.iconify) { font-size: 19px; }
.widget-option-actions {
    display: flex;
    border-top: 1px solid var(--md-outline-variant);
    margin-top: 8px;
    padding: 6px 0;
}
.widget-option-actions button { flex: 1; justify-content: center; gap: 8px; }
.remove-widget { color: var(--md-error); }
.phone-width {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    padding: 4px;
    border-radius: var(--md-border-radius-large, 14px);
    background: var(--md-surface-container-high);
    margin-bottom: 12px;
}
.phone-width button { justify-content: center; min-height: 44px; gap: 7px; font-size: 14px; color: var(--md-on-surface-variant); }
.phone-width button[aria-pressed="true"] { background: var(--md-surface); color: var(--md-on-surface); box-shadow: var(--app-elevation-low); }
.size-diagram { height: 14px; border: 1.5px solid currentColor; border-radius: 4px; }
.home-sheet-body { overscroll-behavior: contain; flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 14px 6px; }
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
.home-sheet-actions { display: grid; gap: 6px; padding-top: 14px; }
.home-sheet-line { display: flex; align-items: center; gap: 6px; }
.home-sheet-line-label { display: inline-flex; flex: 1; align-items: center; gap: 8px; font-size: 14px; }
.home-sheet-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
/* Sheet buttons keep their label on one line in every theme. */
.home-sheet :deep(button) { white-space: nowrap; }
.home-sheet-grid > :deep(button) { justify-content: center; }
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

.home-recovery {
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
.home-contrast { display: grid; grid-template-columns: 1fr 1fr; margin-top: 10px; gap: 6px; font-size: 13px; }
.home-contrast span { display: flex; align-items: center; justify-content: center; gap: 8px; text-align: center; border-radius: 8px; border: 1px solid var(--md-outline-variant); padding: 8px; }
.home-contrast p { grid-column: 1 / -1; color: var(--md-on-surface); }
.home-icon-details summary { padding: 10px 0; cursor: pointer; }
.home-width { display: flex; align-items: center; gap: 6px; font-size: 14px; }
.home-width span { margin-right: auto; }
.home-width button { width: 44px; height: 44px; border-radius: 10px; background: var(--md-surface-container); }
.home-width button[aria-pressed=true] { background: var(--md-primary); color: var(--md-on-primary); }
.home-sheet .home-surfaces { grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 3px; }
.home-sheet .home-surface { padding-inline: 3px; min-width: 0; }
.home-sheet .home-surface-swatch { width: 100%; }
.home-sheet .home-field :deep(input:not([type="range"])) { font-size: 16px; }
.home-sheet .home-icon-details summary { padding-block: 12px; font-size: 15px; }
.home-sheet .home-icon-grid { grid-template-columns: repeat(auto-fill, minmax(40px, 1fr)); height: 176px; }
.home-sheet .home-icon-option { height: 40px; }
@media (pointer: coarse) {
    .home-sheet :deep(button), .home-layout-controls .home-seg button { min-height: 40px; }
}
.home-edit-bar :deep(button) {
    min-width: 0;
    min-height: 40px;
    justify-content: center;
    padding-inline: 10px !important;
}
.home-edit-bar :deep(.home-bar-icon) {
    width: 42px;
    padding-inline: 0 !important;
}
.home-edit-bar .home-seg { padding: 2px; }
.home-edit-bar .home-seg:has(button:only-child) { padding: 0; background: none; }
.home-edit-bar .home-seg button:only-child { width: 42px; color: var(--md-on-surface); }
.home-edit-bar :deep(.home-publish) { padding-inline: 14px !important; }
@container home-editor (width < 640px) {
    /* Keep the button names available to screen readers. */
    .home-label {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
    }
    /* A selected widget can have up to seven actions in the layout strip. */
    .home-tools :deep(button) {
        width: clamp(30px, 12cqw, 40px);
        min-width: 0;
        min-height: 40px;
        padding-inline: 0 !important;
        justify-content: center;
    }
    .home-tools-divider, .home-tools :deep([data-slot="trailingIcon"]) { display: none; }
    .home-edit-bar .home-seg button, .home-edit-bar :deep(.home-edit-label-button) {
        width: 42px;
        padding-inline: 0 !important;
    }
}
@container home-editor (width < 480px) {
    .home-edit-bar { gap: 1px; }
    .home-edit-bar :deep(.home-publish [data-slot="leadingIcon"]) { display: none; }
    .home-edit-bar :deep(.home-publish) { padding-inline: 10px !important; }
}
@container home-editor (width < 270px) {
    .home-edit-bar :deep(.home-bar-icon), .home-edit-bar .home-seg button:only-child { width: 16cqw; }
}
.home-edit-bar.phone-bar {
    max-width: none;
    gap: 0;
    padding: 4px;
    margin-bottom: 9px;
}
.home-edit-bar.docked {
    --home-round: calc(var(--md-border-radius, 10px) * 3);
    min-height: var(--or3-workspace-chrome-mobile-size, 52px);
    padding-inline: 6px;
    position: static;
    margin: 0;
    border: none;
    box-shadow: none;
    background: transparent;
    backdrop-filter: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
}
.phone-bar :deep(.home-publish [data-slot="leadingIcon"]) { display: none; }
.phone-bar + .home-edit-status { gap: 9px; margin-bottom: 13px; }
</style>
