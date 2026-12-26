<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, toRaw, watch } from 'vue';
import { createReusableTemplate, useDebouncedRefHistory, useElementSize } from '@vueuse/core';
import { DialogDescription, DialogTitle } from 'reka-ui';
import { DASHBOARD_SUBPAGE_KEY, DASHBOARD_TEMPLATE_HEADER_KEY } from '~/core/dashboard/dashboard-navigation-types';
import {
    maxPublishBytes,
    maxTemplateSlugLength,
    publicTemplatePage,
    labels,
    sectionMeta,
    templatePageSchema,
    templateSlug,
    type Category,
    type Choice,
    type PageSection,
    type TemplatePage,
    type TemplateSetup,
    type Appearance,
} from '~~/shared/workspace-templates/schema';
import { subscribeActiveWorkspaceDb, getActiveWorkspaceId } from '~/db/client';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import {
    appearanceStyle, availableTemplateItems, includedTemplateItems, slugifyTemplateLink, templateSlugFromTitle,
    unavailableTemplateSelections, useWorkspaceTemplateInventory,
} from './template-inventory';
import { templateSwatchesKey } from './template-swatches';
import type { ThemePlugin } from '~/theme/_shared/types';
import { NEUTRAL_SURFACES } from '~/theme/_shared/neutral-theme';
import TemplateShareDialog from './TemplateShareDialog.vue';
import WorkspaceModelPicker from '../workspace/WorkspaceModelPicker.vue';
import type { WorkspaceModelChoices } from '~~/shared/ai/workspace-models';
import TemplatePicker from './TemplatePicker.vue';
import TemplateToolPicker from './TemplateToolPicker.vue';
import TemplateLanding from './TemplateLanding.vue';
import TemplatePreview from './TemplatePreview.vue';
import { templateImageBudgetBytes, templateImageBudgetMessage, templateImageBytes } from './template-image';
import { changeDraft, loadDraft, type TemplateDraftSettings, type TemplatePluginOptions } from './template-drafts';
import { aboutSection, newSection, withIncludedTemplateHighlights } from './template-sections';

const props = defineProps<{ chatDraftId?: string }>();
const config = useRuntimeConfig();
const toast = useToast();
const session = useSessionContext().data;
const workspace = computed(() => session.value?.session?.workspace);
const loadInventory = useWorkspaceTemplateInventory();
const catalogs = ref<Record<Category, Choice[]>>({
    appearance: [],
    plugins: [],
    tools: [],
    connectors: [],
    prompts: [],
});
const chosen = ref<Record<Category, string[]>>({
    appearance: ['current'],
    plugins: [],
    tools: [],
    connectors: [],
    prompts: [],
});
const appearances = ref<Record<string, Appearance>>({});
const toolOwners = shallowRef<ReadonlyMap<string, string | undefined>>(new Map());
const pluginNames = shallowRef<Record<string, string>>({});
const connectorNames = shallowRef<Record<string, string | undefined>>({});
type EditorPlugin = Awaited<ReturnType<typeof loadInventory>>['editor']['plugins'][number];
const pluginDetails = shallowRef<EditorPlugin[]>([]);
const pluginOptions = ref<TemplatePluginOptions>({ optional: [], descriptions: {} });
const modelChoices = ref<WorkspaceModelChoices>({ pinned: [], defaultModel: null });
const hiddenModels = ref<string[]>([]);
type SetupCategory = Category | 'models';
const picker = ref<SetupCategory | null>(null),
    error = ref(''),
    busy = ref(false),
    ready = ref(false);
const subpage = inject(DASHBOARD_SUBPAGE_KEY, null);
const templateHeader = inject(DASHBOARD_TEMPLATE_HEADER_KEY, null);
// Plugins and their tools share one row and one picker.
const setupRows = ['appearance', 'models', 'plugins', 'connectors', 'prompts'] as const;
const includedRows = computed(() => setupRows.filter((c) => c === 'appearance' || c === 'models' || chosen.value[c].length || (c === 'plugins' && chosen.value.tools.length)));
function rowLabel(category: SetupCategory) {
    if (category === 'models') return 'Available models';
    return category === 'plugins' ? 'Plugins & tools' : labels[category];
}
watch(picker, (category, previous) => {
    if (previous) refreshHighlights();
    if (!subpage) return;
    subpage.value = category
        ? {
              title: rowLabel(category),
              ...(category === 'plugins' && {
                  description: 'Choose which plugins and built-in tools are included in this template.',
                  scrollInside: true,
              }),
              back: () => {
                  picker.value = null;
              },
          }
        : null;
});
onBeforeUnmount(() => {
    disposed = true;
    flushDraft();
    if (subpage) subpage.value = null;
});
const slug = ref(''),
    slugEdited = ref(false),
    suffix = ref(''),
    publishedSlug = ref(''),
    publicationRevision = ref<string | null>(null),
    stats = ref({ views: 0, starts: 0, created: 0, signups: 0 });
const page = ref<TemplatePage>({ title: '', byline: '', headline: '', intro: '', sections: [], cover: null });
// Undo covers whole-page changes; history entries share the image strings instead of copying them.
function copy<T>(value: T): T {
    if (Array.isArray(value)) return value.map(copy) as T;
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)])) as T;
    return value;
}
const history = useDebouncedRefHistory(page, {
    deep: true,
    debounce: 400,
    capacity: 80,
    dump: (value) => copy(toRaw(value)),
    parse: copy,
});
/** Replaces the page without an undo step, as on load. */
function resetPage(update: () => void) {
    history.batch(update);
    history.clear();
}
// The last published (or starting) page; edits that differ are kept as a draft on this device.
let publishedJson: string | undefined;
let savedSettings = '';
let draftState: { key: string; cardId?: string; revision?: string | number; queued: Promise<void> } | undefined;
function draftRevision(draft: Awaited<ReturnType<typeof loadDraft>>) {
    return draft?.version ?? draft?.saved;
}
function enqueueDraft(page: TemplatePage | undefined, settings = draftSettings()) {
    const state = draftState;
    if (!state) return;
    const pending = state.queued.then(async () => {
        const result = await changeDraft(state.key, current => {
            if (draftRevision(current) !== state.revision)
                throw new Error('Another tab saved a newer draft. Close and reopen this editor to load it.');
            return page && { page, settings, cardId: state.cardId };
        });
        state.revision = draftRevision(result);
        if (!result) state.cardId = undefined;
    });
    state.queued = pending.catch(error => {
        if (!disposed && draftState === state) fail(error);
    });
}
let disposed = false;
const restoredDraft = ref(0);
let draftDirty = false;
let draftTimer: ReturnType<typeof setTimeout> | undefined;
function draftSettings(): TemplateDraftSettings {
    return { chosen: copy(toRaw(chosen.value)), pluginOptions: copy(toRaw(pluginOptions.value)), models: copy(toRaw(modelChoices.value)), slug: slug.value, slugEdited: slugEdited.value };
}
watch(() => page.value.title, (title) => {
    if (ready.value && publicationRevision.value === null && !slugEdited.value)
        slug.value = templateSlugFromTitle(title, suffix.value);
}, { flush: 'sync' });
function flushDraft(force = false) {
    if (!force && !draftDirty) return;
    draftDirty = false;
    clearTimeout(draftTimer);
    draftTimer = undefined;
    if (!draftState) return;
    const settings = draftSettings();
    const unchanged = JSON.stringify(page.value) === publishedJson
        && JSON.stringify(settings) === savedSettings && !draftState.cardId;
    enqueueDraft(unchanged ? undefined : copy(toRaw(page.value)), settings);
}
// Stop tracking the deep graph on the first synchronous write of a batch.
// Re-arm after Vue has flushed the batch. A scope change can still flush the
// dirty draft synchronously, even before the timer has been scheduled.
const trackDraft = ref(true);
watch(() => trackDraft.value && ready.value
    ? [page.value, chosen.value, pluginOptions.value, modelChoices.value, slug.value, slugEdited.value]
    : null, (next, previous) => {
    if (!next || !previous || !draftState) return;
    draftDirty = true;
    trackDraft.value = false;
    clearTimeout(draftTimer);
    void nextTick(() => {
        if (disposed) return;
        trackDraft.value = true;
        if (draftDirty) draftTimer = setTimeout(flushDraft, 800);
    });
}, { deep: true, flush: 'sync' });
function discardDraft() {
    if (!publishedJson) return;
    page.value = JSON.parse(publishedJson);
    const settings = JSON.parse(savedSettings) as TemplateDraftSettings;
    chosen.value = settings.chosen;
    if (settings.pluginOptions) pluginOptions.value = settings.pluginOptions;
    if (settings.models) modelChoices.value = settings.models;
    slug.value = settings.slug;
    slugEdited.value = settings.slugEdited ?? false;
    restoredDraft.value = 0;
    draftDirty = false;
    clearTimeout(draftTimer);
    draftTimer = undefined;
    enqueueDraft(undefined);
}
let suggestHighlights = false;
// Page colours start from the workspace theme people will get, resolved through its base theme.
const theme = useNuxtApp().$theme as ThemePlugin;
const appearance = computed(() => appearances.value[chosen.value.appearance[0]!]);
const themeStyle = ref<Record<string, string>>({});
watch(appearance, async (palette, _, onCleanup) => {
    let current = true;
    onCleanup(() => {
        current = false;
    });
    const style = palette ? await appearanceStyle(theme, palette, 'light') : {};
    if (current) themeStyle.value = style;
}, { immediate: true });
function hexColor(value?: string) {
    const digits = value?.trim().match(/^#([a-f\d]{3}|[a-f\d]{6})$/i)?.[1];
    if (!digits) return undefined;
    return '#' + (digits.length === 3 ? [...digits].map((d) => d + d).join('') : digits).toUpperCase();
}
const themeColor = computed(() => hexColor(appearance.value?.light.primary) ?? hexColor(themeStyle.value['--md-primary']));
const themeSwatches = computed(() =>
    ([['Theme main colour', 'primary'], ['Theme second colour', 'secondary'], ['Theme third colour', 'tertiary']] as const)
        .flatMap(([label, key]) => {
            const color = hexColor(appearance.value?.light[key]) ?? hexColor(themeStyle.value['--md-' + key]);
            return color ? [{ label, color }] : [];
        }),
);
provide(templateSwatchesKey, themeSwatches);
const themeName = computed(() => {
    const id = chosen.value.appearance[0];
    const base = appearance.value?.base;
    const name = id !== 'current' && id !== 'published'
        ? catalogs.value.appearance.find((item) => item.id === id)?.label
        : theme.availableThemes?.find((t) => t.name === base)?.displayName || (base && sentence(base));
    // The sentence adds "theme" itself.
    return name?.replace(/\s+theme$/i, '');
});
const funnel = computed(() => {
    const { views, starts, created } = stats.value;
    return `${plural(views, 'visit')} · ${plural(starts, 'click')} · ${plural(created, 'workspace')}`;
});
const funnelDetail = computed(() => {
    const { views, starts, created, signups } = stats.value;
    const action = page.value.action || 'Use this workspace';
    return `${plural(views, 'visit')} · ${starts} clicked “${action}” · ${plural(created, 'workspace')} created (${plural(signups, 'new account')})`;
});
const previewPage = computed(() => {
    const preview = publicTemplatePage(page.value, appearance.value);
    return { ...preview, accent: preview.accent ?? themeColor.value };
});
/** The same list visitors get from the public page, worked out from the draft. */
const previewPlugins = computed(() => chosen.value.plugins.flatMap((id) => {
    const plugin = pluginDetails.value.find((item) => item.id === id);
    if (!plugin) return [];
    return [{
        name: plugin.label,
        description: pluginOptions.value.descriptions[id]?.trim() || plugin.description,
        optional: plugin.canBeOptional && pluginOptions.value.optional.includes(id),
        terms: plugin.terms,
        externalCostNote: plugin.externalCostNote,
    }];
}));
function availableItems(category: Category) {
    return availableTemplateItems(category, catalogs.value, chosen.value, toolOwners.value);
}
const unavailable = computed(() => unavailableTemplateSelections(catalogs.value, chosen.value));
const unavailableCategories = ['plugins', 'connectors'] as const;
const hasUnavailable = computed(() => unavailableCategories.some(category => unavailable.value[category].length));
const removeUnavailableButton = ref<{ $el: HTMLElement }>();
function unavailableName(category: (typeof unavailableCategories)[number], id: string) {
    if (category === 'connectors') return connectorNames.value[id] ?? 'Connector';
    return Object.hasOwn(pluginNames.value, id) ? pluginNames.value[id]! : id;
}
const unavailableSummary = computed(() => {
    const names = unavailableCategories.flatMap((category) => unavailable.value[category].map((id) => unavailableName(category, id)));
    const list = names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names.at(-1) : names[0];
    return `${list} ${names.length === 1 ? 'isn’t' : 'aren’t'} installed here anymore. Remove ${names.length === 1 ? 'it' : 'them'} to publish.`;
});
function removeUnavailable() {
    for (const category of unavailableCategories)
        chosen.value[category] = chosen.value[category].filter(id => !unavailable.value[category].includes(id));
    page.value = withIncludedTemplateHighlights(page.value, includedKeys.value);
    error.value = '';
}
const unavailablePlugins = computed(() =>
    unavailable.value.plugins.map((id) => ({ id, label: unavailableName('plugins', id), description: '' })),
);
function pickerItems(category: Category): Choice[] {
    const items = availableItems(category);
    if (category === 'plugins') return [...items, ...availableItems('tools'), ...unavailablePlugins.value];
    if (category !== 'connectors') return items;
    return [...items, ...unavailable.value.connectors.map(id => ({
        id,
        label: unavailableName(category, id),
        description: 'No longer available on this site',
    }))];
}
const currentPickerItems = computed(() => picker.value && picker.value !== 'models' ? pickerItems(picker.value) : []);
function updateSelection(category: Category, ids: string[]) {
    chosen.value[category] = ids;
    if ((category === 'plugins' || category === 'connectors') && !unavailable.value[category].length)
        error.value = '';
}
const included = computed(() => includedTemplateItems(catalogs.value, chosen.value, toolOwners.value));
const includedKeys = computed(() => new Set(included.value.map(item => item.key)));
const expandedPreview = ref(false);
// A never-published page is shown full size once before it goes live.
const previewingPublish = ref(false);
const issuesOpen = ref({ page: false, editor: false });
const previewMode = ref<'edit' | 'preview'>('edit');
const unpublishAction = ref<'unpublish' | 'change-link'>();
const confirmingUnpublish = computed({
    get: () => !!unpublishAction.value,
    set: (open) => { if (!open) unpublishAction.value = undefined; },
});
const confirmingPublish = ref(false);
const share = ref<{ title: string; pageTitle: string; cover: boolean }>();
const shareOpen = ref(false);
const livePage = ref<{ title: string; cover: boolean }>();
function openSharing(title = 'Share template') {
    if (!livePage.value || !publishedSlug.value) return;
    share.value = { title, pageTitle: livePage.value.title, cover: livePage.value.cover };
    shareOpen.value = true;
}
const layout = computed({
    get: () => page.value.layout ?? 'classic',
    set: (value) => {
        page.value.layout = value;
    },
});
const url = computed(
    () => publishedSlug.value && new URL('/s/' + publishedSlug.value, window.location.origin).href,
);
async function copyLink() {
    try {
        await navigator.clipboard.writeText(url.value);
        toast.add({ title: 'Link copied' });
    } catch {
        toast.add({ title: 'Couldn’t copy the link', description: url.value, color: 'error' });
    }
}
const headers = { 'x-or3-cloud-intent': 'mutation', 'x-or3-admin-intent': 'admin' };
function sentence(value: string) {
    return value.charAt(0).toUpperCase() + value.slice(1);
}
function plural(n: number, word: string) {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}
function summary(c: SetupCategory) {
    if (c === 'models') {
        const s = modelChoices.value.selection;
        return s ? [s.platforms.length && plural(s.platforms.length, 'service'),
            s.makers.length && (s.makers.length === 1 ? '1 company' : s.makers.length + ' companies'),
            s.models.length && plural(s.models.length, 'model')].filter(Boolean).join(' · ') : 'Full catalog';
    }
    if (c === 'plugins') {
        if (!pickerItems('plugins').length) return 'None in this workspace';
        const names = availableItems('plugins').filter((i) => chosen.value.plugins.includes(i.id)).map((i) => i.label);
        const tools = included.value.filter((i) => i.key.startsWith('tools/')).length;
        const parts = unavailable.value.plugins.length ? [`${unavailable.value.plugins.length} unavailable`] : [];
        if (names.length) parts.push(names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(' and '));
        if (tools) parts.push(plural(tools, 'tool'));
        return parts.join(' · ') || 'None selected';
    }
    if (c === 'connectors' && unavailable.value[c].length)
        return `${unavailable.value[c].length} unavailable`;
    const names = availableItems(c)
        .filter((i) => chosen.value[c].includes(i.id))
        .map((i) => i.label);
    if (!availableItems(c).length) return 'None in this workspace';
    if (!names.length) return 'None selected';
    if (c === 'appearance') return names[0]!;
    const shown = names.slice(0, 3).join(', ');
    return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}
/** The short value at the end of a What's included row. */
function setupValue(c: SetupCategory) {
    if (c === 'models') return summary(c);
    if (c === 'appearance') return themeName.value ?? summary(c);
    if (c === 'plugins') {
        const tools = included.value.filter((i) => i.key.startsWith('tools/')).length;
        const plugins = availableItems('plugins').filter((i) => chosen.value.plugins.includes(i.id)).length;
        return [plugins && plural(plugins, 'plugin'), tools && plural(tools, 'tool')].filter(Boolean).join(' · ') || 'None';
    }
    const count = availableItems(c).filter((item) => chosen.value[c].includes(item.id)).length;
    return count ? String(count) : 'None';
}
const setupSummary = computed(() => setupRows.map((category) => {
    const editable = category === 'models' || pickerItems(category).length > 0;
    const value = editable ? setupValue(category) : 'None';
    return { category, label: rowLabel(category), editable, value, muted: value === 'None' || value === 'Blank' };
}));
const unavailableCount = computed(() => {
    const n = unavailableCategories.reduce((sum, category) => sum + unavailable.value[category].length, 0);
    return n === 1 ? '1 item' : `${n} items`;
});
// The form's error line is hidden behind the visual editor, so it speaks up there too.
watch(error, (message) => {
    if (message && (expandedPreview.value || confirmingPublish.value || previewingPublish.value)) toast.add({ title: message, color: 'error', icon: 'i-lucide-circle-alert' });
}, { flush: 'sync' });
function fail(e: unknown) {
    error.value =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ||
        (e instanceof Error ? e.message : 'Try again.');
}
const activeDb = ref(getActiveWorkspaceId());
onScopeDispose(
    subscribeActiveWorkspaceDb((event) => {
        activeDb.value = event.newWorkspaceId;
    }),
);
watch(
    [() => workspace.value?.id, activeDb, () => session.value?.session?.user?.id, () => session.value?.session?.role],
    async ([id, dbId, userId, role], _, cleanup) => {
        let current = true;
        cleanup(() => {
            current = false;
        });
        flushDraft();
        ready.value = false;
        draftState = undefined;
        expandedPreview.value = false;
        shareOpen.value = false;
        confirmingPublish.value = false;
        previewingPublish.value = false;
        confirmingUnpublish.value = false;
        picker.value = null;
        error.value = '';
        if (!id || id !== dbId || !userId || role !== 'owner') return;
        try {
            const key = `${userId}:${id}`;
            const [draft, inventory] = await Promise.all([
                loadDraft(key).catch(() => undefined),
                loadInventory(id, workspace.value!.name, session.value?.session?.user?.displayName ?? '', () => {
                    if (!current || getActiveWorkspaceId() !== id) throw new Error('Switch back to the source workspace and reopen the editor.');
                }),
            ]);
            if (!current) return;
            if (props.chatDraftId && draft?.cardId !== props.chatDraftId) {
                error.value = 'This chat card points to an older draft. Open Share as template in Workspaces to review the current draft.';
                return;
            }
            const { editor, page: loaded, slug: defaultSlug } = inventory;
            catalogs.value = inventory.catalogs;
            toolOwners.value = inventory.toolOwners;
            appearances.value = inventory.appearances;
            pluginNames.value = editor.previous?.pluginNames ?? {};
            connectorNames.value = editor.previous?.connectorNames ?? {};
            publicationRevision.value = editor.previous?.revision ?? null;
            chosen.value = inventory.chosen;
            pluginDetails.value = editor.plugins;
            pluginOptions.value = {
                optional: editor.previous?.setup.optionalPlugins ?? [],
                descriptions: editor.previous?.setup.pluginDescriptions ?? {},
            };
            const { hidden, ...choices } = editor.models;
            hiddenModels.value = hidden;
            modelChoices.value = editor.previous?.setup.models ?? choices;
            suggestHighlights = !editor.previous;
            publishedJson = JSON.stringify(loaded);
            suffix.value = editor.suffix;
            slug.value = editor.previous ? editableSlug(defaultSlug) : defaultSlug;
            slugEdited.value = false;
            savedSettings = JSON.stringify(draftSettings());
            const cardId = draft?.cardId;
            draftState = { key, cardId, revision: draftRevision(draft), queued: Promise.resolve() };
            if (draft?.settings) {
                chosen.value = draft.settings.chosen;
                if (draft.settings.pluginOptions) pluginOptions.value = draft.settings.pluginOptions;
                if (draft.settings.models) modelChoices.value = draft.settings.models;
                if (!editor.previous?.live) {
                    slugEdited.value = draft.settings.slugEdited ?? draft.settings.slug !== defaultSlug;
                    if (slugEdited.value)
                        slug.value = slugifyTemplateLink(draft.settings.slugEdited === undefined
                            ? editableSlug(draft.settings.slug) : draft.settings.slug);
                }
            }
            if (draft && !editor.previous && !slugEdited.value)
                slug.value = templateSlugFromTitle(draft.page.title, suffix.value);
            const restore = draft && (cardId || JSON.stringify(draft.page) !== publishedJson
                || JSON.stringify(draftSettings()) !== savedSettings);
            restoredDraft.value = restore ? draft.saved : 0;
            if (restore) suggestHighlights = false;
            resetPage(() => {
                const restoredPage = restore ? draft.page : loaded;
                page.value = props.chatDraftId ? withIncludedTemplateHighlights(restoredPage, includedKeys.value) : restoredPage;
                // A brand-new template starts with the sections a first-time visitor needs to decide.
                if (suggestHighlights) {
                    page.value.sections = starterSections();
                    publishedJson = JSON.stringify(page.value);
                }
            });
            publishedSlug.value = editor.previous?.live ? editor.previous.slug : '';
            livePage.value = editor.previous?.live
                ? { title: editor.previous.page.title, cover: !!editor.previous.page.cover }
                : undefined;
            stats.value = editor.stats;
            ready.value = true;
        } catch (e) {
            if (current) fail(e);
        }
    },
    { immediate: true },
);
const siteName = config.public.branding?.appName ?? 'OR3';
function starterSections(): PageSection[] {
    return [
        {
            id: crypto.randomUUID(),
            type: 'features',
            heading: 'What’s included',
            items: included.value.filter((i) => !i.key.startsWith('tools/')).slice(0, 3).map((i) => ({
                key: i.key,
                title: i.label,
                description: i.key.startsWith('prompts/') ? '' : i.description.slice(0, 220),
            })),
        },
        newSection('steps'),
        aboutSection(siteName),
        newSection('cta'),
    ];
}
const featuredKeys = computed(
    () => new Set(page.value.sections.flatMap((s) => (s.type === 'features' ? s.items.map((i) => i.key) : []))),
);
const unfeatured = computed(() => included.value.filter((i) => !featuredKeys.value.has(i.key)));
// After picking, highlights follow the selection. Untouched starter sections are rebuilt
// from it; edited pages only lose highlights for items that are no longer included.
function refreshHighlights() {
    if (suggestHighlights && !history.canUndo.value) resetPage(() => {
        page.value.sections = starterSections();
    });
    else page.value = withIncludedTemplateHighlights(page.value, includedKeys.value);
}
const uploads = ref(0);
function trackUpload(started: boolean) {
    uploads.value += started ? 1 : -1;
}
// The dashboard preview uses a narrower canvas to make the hero readable in the available space.
const publisherPreviewWidth = 640;
const thumb = ref<HTMLElement>();
const { width: thumbWidth } = useElementSize(thumb);
const previewSurface = computed(() => {
    const { pageColor, theme } = previewPage.value;
    return pageColor ?? (theme === 'light' ? NEUTRAL_SURFACES.light : theme === 'dark' ? NEUTRAL_SURFACES.dark : undefined);
});
const [DefineLink, LinkField] = createReusableTemplate();
const [DefineIssues, PublishIssues] = createReusableTemplate<{ where: 'page' | 'editor' }>();
const [DefineWarning, WarningContent] = createReusableTemplate<{ message: string }>();
const [DefineImageMeter, ImageMeter] = createReusableTemplate();
const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1) + ' MB';
// Small images read in KB, so a first icon never shows as "0.0 MB".
const imageSize = (bytes: number) => (bytes < 100_000 ? Math.max(1, Math.round(bytes / 1000)) + ' KB' : megabytes(bytes));
const imageTone = computed(() => {
    const share = imageBudget.value.used / imageBudget.value.limit;
    return share > 1 ? 'error' : share > 0.8 ? 'warning' : 'primary';
});
const slugInput = ref<HTMLInputElement>();
const slugLimit = computed(() => maxTemplateSlugLength - suffix.value.length);
const finalSlug = computed(() => publishedSlug.value || slug.value.replace(/-$/, '') + suffix.value);
const slugValid = computed(() => templateSlug.safeParse(finalSlug.value).success);
const linkPrefix = computed(() => window.location.host + '/s/');
const compactLinkPrefix = computed(() => {
    const { host, hostname } = window.location;
    const loopback = /^(localhost|127\.|\[::1\])/.test(hostname);
    return loopback || host.length > 20 ? '/s/' : linkPrefix.value;
});
function editableSlug(value: string) {
    return suffix.value && value.endsWith(suffix.value) ? value.slice(0, -suffix.value.length) : value;
}
function editSlug(event: Event) {
    const input = event.target as HTMLInputElement;
    const next = slugifyTemplateLink(input.value).slice(0, slugLimit.value);
    if (input.value !== next) {
        const cursor = Math.min(next.length, slugifyTemplateLink(input.value.slice(0, input.selectionStart ?? undefined)).length);
        input.value = next;
        input.setSelectionRange(cursor, cursor);
    }
    slugEdited.value = true;
    slug.value = next;
}
async function focusLink() {
    expandedPreview.value = false;
    picker.value = null;
    await nextTick();
    slugInput.value?.scrollIntoView({ block: 'nearest' });
    slugInput.value?.focus();
}

const heroFields: Record<string, string> = {
    title: 'Page title', headline: 'Headline', byline: 'Byline', intro: 'Introduction',
    introFormatting: 'Introduction', action: 'Button text', secondary: 'Header settings',
    cover: 'Header image', icon: 'Change workspace icon',
};
const sectionFields: Record<string, string> = { body: 'Section text', image: 'Image', alt: 'Image description', heading: 'Section heading' };
const itemFields: Partial<Record<PageSection['type'], Record<string, string>>> = {
    features: { key: 'Feature title', title: 'Feature title', description: 'Feature description', icon: 'Highlight icon' },
    steps: { title: 'Step title', description: 'Step description' },
    gallery: { caption: 'Screenshot caption', image: 'Image' },
    quotes: { quote: 'Testimonial', name: 'Name', role: 'Role' },
    faq: { question: 'Question', answer: 'Answer' },
};
function fieldLabel(path: PropertyKey[], section?: PageSection) {
    if (!section) return heroFields[String(path[0])];
    const field = String(path[2]);
    if (field === 'items') return itemFields[section.type]?.[String(path[4])];
    if (section.type === 'cta' && field === 'heading') return 'Call to action heading';
    if (section.type === 'cta' && field === 'body') return 'Call to action text';
    if (section.type === 'chat' && field === 'question') return 'Example question';
    if (section.type === 'chat' && field === 'answer') return 'Example answer';
    if (field === 'backgroundColor') return sectionMeta[section.type].label + ' section background';
    return sectionFields[field];
}
const itemToReveal = ref<{ section: string; index: number }>();
async function revealInvalid(path: PropertyKey[]) {
    const section = path[0] === 'sections' ? page.value.sections[Number(path[1])] : undefined;
    const index = path[2] === 'items' && typeof path[3] === 'number' ? path[3] : undefined;
    const label = fieldLabel(path, section);
    itemToReveal.value = section && index !== undefined ? { section: section.id, index } : undefined;
    previewMode.value = 'edit';
    expandedPreview.value = true;
    let selector = label ? `[aria-label="${CSS.escape(label)}"]` : 'h2[contenteditable]';
    if (label === 'Image') selector = '[data-media-upload], [data-screenshot-upload]';
    if (label === 'Highlight icon') selector = '[aria-label^="Change icon for "]';
    if (label === 'Cover image') selector = '[data-cover-upload]';
    if (['accent', 'pageColor', 'cardColor', 'headingColor', 'buttonColor'].includes(String(path[0])))
        selector = '[aria-label="Page colours"]';
    if (path[0] === 'theme' || path[0] === 'font') selector = '[aria-label="Page style"]';
    if (path[0] === 'layout') selector = '[aria-label="Header style"]';
    if (!label && ['heroAlign', 'heroHeight', 'overlay', 'backdrop', 'heroColor', 'coverFocus'].includes(String(path[0])))
        selector = '[aria-label="Header settings"]';
    // Wait for the fullscreen editor and its asynchronous field controls.
    for (let frame = 0; frame < 60 && expandedPreview.value; frame++) {
        await new Promise(requestAnimationFrame);
        const dialog = document.querySelector<HTMLElement>('.template-preview');
        if (!dialog) continue;
        const scope = section ? dialog.querySelector<HTMLElement>(`[data-edit-section="${CSS.escape(section.id)}"]`) : dialog;
        if (!scope) continue;
        const item = index === undefined ? scope : scope.querySelectorAll<HTMLElement>('[data-edit-item]')[index] ?? scope;
        const field = item.querySelector<HTMLElement>(selector);
        if (!field?.getClientRects().length) continue;
        await new Promise(requestAnimationFrame);
        field.scrollIntoView({ block: 'center' });
        field.focus({ preventScroll: true });
        return;
    }
    if (!expandedPreview.value) return;
    const sectionElement = section && document.querySelector<HTMLElement>(`.template-preview [data-edit-section="${CSS.escape(section.id)}"]`);
    if (sectionElement) {
        sectionElement.scrollIntoView({ block: 'center' });
        sectionElement.focus({ preventScroll: true });
    } else {
        document.querySelector<HTMLElement>('.template-preview [aria-label="Page title"]')?.focus();
    }
}
const checkedPage = computed(() => templatePageSchema.safeParse(withIncludedTemplateHighlights(page.value, includedKeys.value)));
const imageBudget = computed(() => ({ used: templateImageBytes(page.value), limit: templateImageBudgetBytes }));
const issueCount = computed(() => plural(publishIssues.value.length, 'thing') + ' to fix');
const publishIssues = computed(() => {
    const issues: Array<{ message: string; jump: () => void }> = [];
    if (!checkedPage.value.success) for (const issue of checkedPage.value.error.issues) {
        const path = issue.path;
        const section = path[0] === 'sections' ? page.value.sections[Number(path[1])] : undefined;
        const label = fieldLabel(path, section);
        const location = section ? ` in the ${sectionMeta[section.type].label} section` : '';
        let message = `Review ${label ? label.toLowerCase() : 'the page fields'}${location} in Edit page.`;
        if (path[0] === 'secondary') message = 'Choose a section with content and add a label for the second header button.';
        else if (label === 'Image' || label === 'Header image' || label === 'Change workspace icon' || label === 'Highlight icon')
            message = `Choose a valid ${label.toLowerCase().replace('change workspace ', 'workspace ')}${location}, or remove it.`;
        else if (issue.code === 'too_small' && label) message = `Add ${label === 'Page title' || label === 'Headline' ? 'a ' : 'the '}${label.toLowerCase()}${location}`;
        else if (issue.code === 'too_big' && issue.origin === 'string' && label)
            message = `Shorten ${label.toLowerCase()}${location} to ${issue.maximum} characters.`;
        else if (path[0] === 'sections' && issue.code === 'too_big')
            message = section ? `Remove extra items${location}.` : `Remove sections until there are at most ${issue.maximum}.`;
        else if (issue.code === 'custom' && (path[0] === 'intro' || path[2] === 'body'))
            message = `Clear or reapply the formatting in ${label?.toLowerCase() ?? 'this field'}${location}.`;
        issues.push({ message, jump: () => void revealInvalid(path) });
    }
    for (const category of unavailableCategories) {
        const ids = unavailable.value[category];
        if (!ids.length) continue;
        issues.push({
            message: `Remove unavailable ${labels[category].toLowerCase()} (${ids.map(id => unavailableName(category, id)).join(', ')}).`,
            jump: async () => {
                expandedPreview.value = false;
                picker.value = null;
                await nextTick();
                removeUnavailableButton.value?.$el.scrollIntoView({ block: 'center' });
                removeUnavailableButton.value?.$el.focus();
            },
        });
    }
    if (!slugValid.value)
        issues.push({
            message: slug.value.replace(/-$/, '').length > slugLimit.value
                ? `Shorten the link to ${slugLimit.value} characters${suffix.value ? ' before the fixed ending' : ''}.`
                : 'Enter a link with at least one letter or number.',
            jump: () => void focusLink(),
        });
    if (imageBudget.value.used > imageBudget.value.limit)
        issues.push({ message: templateImageBudgetMessage, jump: () => void revealInvalid(['cover']) });
    return issues;
});
function reviewPage() {
    const issue = publishIssues.value[0];
    if (issue) {
        issue.jump();
        return;
    }
    return checkedPage.value.data;
}
function requestPublish() {
    if (busy.value || uploads.value) return;
    error.value = '';
    if (!reviewPage()) return;
    if (publicationRevision.value === null) previewingPublish.value = true;
    else if (props.chatDraftId) confirmingPublish.value = true;
    else void publish();
}
function editFromPreview() {
    previewingPublish.value = false;
    previewMode.value = 'edit';
    expandedPreview.value = true;
}
async function publish() {
    if (!workspace.value || !draftState || busy.value || uploads.value) return;
    const workspaceId = workspace.value.id;
    const origin = draftState;
    const firstPublish = !publishedSlug.value;
    error.value = '';
    const reviewedPage = reviewPage();
    if (!reviewedPage) return;
    busy.value = true;
    try {
        const setup: TemplateSetup = {
            models: modelChoices.value,
            appearance: appearances.value[chosen.value.appearance[0]!]!,
            plugins: chosen.value.plugins,
            optionalPlugins: pluginDetails.value
                .filter((plugin) => plugin.canBeOptional && chosen.value.plugins.includes(plugin.id) && pluginOptions.value.optional.includes(plugin.id))
                .map((plugin) => plugin.id),
            pluginDescriptions: Object.fromEntries(Object.entries(pluginOptions.value.descriptions)
                .filter(([id, text]) => chosen.value.plugins.includes(id) && text.trim())),
            connectors: chosen.value.connectors,
            tools: catalogs.value.tools.map((t) => ({
                name: t.id,
                included: included.value.some((item) => item.key === 'tools/' + t.id),
            })),
            prompts: catalogs.value.prompts
                .filter((p) => chosen.value.prompts.includes(p.id))
                .map((p) => ({ id: p.id, title: p.label, text: p.description })),
        };
        const submittedPage = JSON.stringify(page.value);
        const submittedSettings = draftSettings();
        const body = { workspaceId, revision: publicationRevision.value, slug: finalSlug.value, page: reviewedPage, setup };
        if (new Blob([JSON.stringify(body)]).size > maxPublishBytes)
            throw new Error('The page and setup exceed the publishing limit. Remove images or include fewer system prompts.');
        flushDraft();
        await origin.queued;
        const current = await loadDraft(origin.key);
        if (disposed || draftState !== origin || workspace.value?.id !== workspaceId) return;
        if (draftRevision(current) !== origin.revision)
            throw new Error('Another tab saved a newer draft. Close and reopen this editor to load it.');
        const res = await $fetch<{ revision: string; slug: string }, '/api/workspace-templates/publish'>('/api/workspace-templates/publish', { method: 'POST', headers, body });
        if (!disposed && draftState === origin && workspace.value?.id === workspaceId) {
            publicationRevision.value = res.revision;
            publishedJson = JSON.stringify(body.page);
            restoredDraft.value = 0;
            publishedSlug.value = res.slug;
            const unchanged = JSON.stringify(page.value) === submittedPage
                && JSON.stringify(draftSettings()) === JSON.stringify(submittedSettings);
            slug.value = editableSlug(res.slug);
            savedSettings = JSON.stringify({ ...submittedSettings, slug: slug.value });
            if (unchanged) page.value = body.page;
            if (unchanged && !props.chatDraftId) {
                draftDirty = false;
                clearTimeout(draftTimer);
                draftTimer = undefined;
                enqueueDraft(undefined);
            } else {
                flushDraft(true);
            }
            livePage.value = { title: body.page.title, cover: !!body.page.cover };
            confirmingPublish.value = false;
            previewingPublish.value = false;
            if (firstPublish) openSharing('Template published');
            else toast.add({ title: 'Template page updated' });
        }
    } catch (e) {
        fail(e);
    } finally {
        busy.value = false;
    }
}
async function unpublish() {
    const workspaceId = workspace.value?.id;
    const revision = publicationRevision.value;
    const origin = draftState;
    const changeLink = unpublishAction.value === 'change-link';
    if (!workspaceId || !revision || !publishedSlug.value || busy.value) return;
    busy.value = true;
    error.value = '';
    try {
        const result = await $fetch<{ revision: string }, '/api/workspace-templates/unpublish'>('/api/workspace-templates/unpublish', {
            method: 'POST',
            headers,
            body: { workspaceId, revision },
        });
        if (disposed || draftState !== origin || workspace.value?.id !== workspaceId) return;
        publicationRevision.value = result.revision;
        publishedSlug.value = '';
        shareOpen.value = false;
        confirmingUnpublish.value = false;
        toast.add({ title: changeLink ? 'Enter a new link and publish it when ready' : 'Template link taken offline' });
        if (changeLink) {
            await nextTick();
            await focusLink();
        }
    } catch (e) {
        fail(e);
    } finally {
        busy.value = false;
    }
}
</script>
<template>
    <!-- Sticky action bars own the bottom edge, so it stays one height when scrolled to the end. -->
    <div
        :class="[
            chatDraftId ? 'flex flex-col gap-2' : 'dashboard-page-frame flex flex-col gap-6',
            { 'min-h-0 flex-1': picker === 'plugins' && !chatDraftId },
        ]"
        :style="ready && !chatDraftId ? { paddingBottom: 0 } : undefined"
    >
        <DefineLink>
            <!-- The address prefix and fixed ending frame the editable slug. -->
            <div
                class="template-link-field"
                :class="{
                    'template-link-field--invalid': !slugValid,
                    'template-link-field--disabled': !!publishedSlug,
                }"
                :title="linkPrefix + finalSlug"
            >
                <label class="flex min-w-0 flex-1 cursor-text items-center self-stretch">
                    <span class="template-link-prefix" aria-hidden="true">{{ compactLinkPrefix }}</span>
                    <input
                        ref="slugInput"
                        :value="publishedSlug || slug"
                        :disabled="!!publishedSlug || busy"
                        aria-label="Public link slug"
                        :aria-invalid="!slugValid"
                        :aria-describedby="slugValid ? undefined : 'template-link-hint'"
                        autocapitalize="off"
                        autocomplete="off"
                        spellcheck="false"
                        class="template-link-input"
                        @input="editSlug"
                        @blur="slug = slug.replace(/-$/, '')"
                    />
                    <span v-if="!publishedSlug && suffix" class="shrink-0 text-muted">
                        {{ slug.endsWith('-') ? suffix.slice(1) : suffix }}
                    </span>
                </label>
                <UButton
                    v-if="publishedSlug"
                    size="sm"
                    color="neutral"
                    variant="ghost"
                    icon="i-lucide-copy"
                    class="-me-2 shrink-0 text-muted hover:text-highlighted"
                    aria-label="Copy link"
                    title="Copy link"
                    @click="copyLink()"
                />
            </div>
            <p v-if="!slugValid" id="template-link-hint" class="mt-1.5 text-[13px] text-error">
                Use up to {{ slugLimit }} letters, numbers and single dashes{{ suffix ? ' before the fixed ending' : '' }}.
            </p>
        </DefineLink>
        <DefineWarning v-slot="{ message }">
            <UIcon name="i-lucide-triangle-alert" class="template-publisher-warning-icon size-4 shrink-0" aria-hidden="true" />
            <span class="min-w-0 flex-1 text-start wrap-anywhere">{{ message }}</span>
            <span class="flex shrink-0 items-center gap-1 font-medium" aria-hidden="true">
                Review <UIcon name="i-lucide-chevron-right" class="size-3.5" />
            </span>
        </DefineWarning>
        <DefineIssues v-slot="{ where }">
            <button
                v-if="where === 'page' && !chatDraftId && publishIssues.length === 1"
                type="button"
                class="template-notice template-publisher-warning"
                @click="publishIssues[0]?.jump()"
            >
                <WarningContent :message="publishIssues[0]!.message" />
            </button>
            <UPopover
                v-else-if="publishIssues.length"
                v-model:open="issuesOpen[where]"
                :content="{ align: 'end', side: where === 'page' ? 'top' : 'bottom', sideOffset: 8 }"
            >
                <button v-if="where === 'page' && !chatDraftId" type="button" class="template-notice template-publisher-warning">
                    <WarningContent :message="issueCount" />
                </button>
                <UButton
                    v-else
                    :size="where === 'editor' ? 'sm' : 'md'"
                    color="warning"
                    variant="soft"
                    icon="i-lucide-circle-alert"
                    :aria-label="issueCount"
                >
                    <span class="max-sm:hidden">{{ issueCount }}</span>
                    <span class="tabular-nums sm:hidden">{{ publishIssues.length }}</span>
                </UButton>
                <template #content>
                    <div class="w-80 max-w-[calc(100vw-2rem)] p-1.5" role="group" aria-label="Publishing issues">
                        <p class="px-2.5 pt-1.5 pb-1 text-xs font-medium text-muted" role="status">
                            {{ issueCount }} before publishing
                        </p>
                        <ul class="flex flex-col">
                            <li v-for="(issue, index) in publishIssues" :key="index">
                                <button
                                    type="button"
                                    class="template-issue"
                                    @click="issuesOpen[where] = false; issue.jump()"
                                >
                                    <UIcon name="i-lucide-circle-alert" class="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
                                    <span class="min-w-0 flex-1">{{ issue.message }}</span>
                                    <UIcon name="i-lucide-chevron-right" class="mt-0.5 size-4 shrink-0 text-dimmed" aria-hidden="true" />
                                </button>
                            </li>
                        </ul>
                    </div>
                </template>
            </UPopover>
        </DefineIssues>
        <DefineImageMeter>
            <span v-if="imageBudget.used" class="flex items-center gap-2 text-xs whitespace-nowrap text-muted">
                <span class="tabular-nums" :class="{ 'text-error': imageTone === 'error' }">
                    Images: {{ imageSize(imageBudget.used) }} of {{ megabytes(imageBudget.limit) }}
                </span>
                <span
                    class="h-1.5 w-12 overflow-hidden rounded-full bg-accented"
                    role="meter"
                    aria-label="Image space used"
                    :aria-valuenow="imageBudget.used"
                    aria-valuemin="0"
                    :aria-valuemax="imageBudget.limit"
                    :aria-valuetext="`${imageSize(imageBudget.used)} of ${megabytes(imageBudget.limit)}`"
                >
                    <span
                        class="block h-full rounded-full"
                        :class="{ primary: 'bg-primary', warning: 'bg-warning', error: 'bg-error' }[imageTone]"
                        :style="{ width: Math.min(100, (imageBudget.used / imageBudget.limit) * 100) + '%' }"
                    />
                </span>
            </span>
        </DefineImageMeter>
        <UAlert
            v-if="error"
            color="error"
            variant="subtle"
            icon="i-lucide-circle-alert"
            :title="error"
            :close="!chatDraftId"
            @update:open="error = ''"
        />
        <div
            v-if="session?.session?.role !== 'owner'"
            class="flex flex-col items-center gap-2 px-6 py-12 text-center"
        >
            <UIcon name="i-lucide-lock" class="size-6 text-muted" aria-hidden="true" />
            <p class="font-medium">Only workspace owners can share templates</p>
            <p class="text-sm text-muted">Switch to a workspace you own to publish it as a template.</p>
        </div>
        <template v-else-if="ready">
            <UAlert
                v-if="hasUnavailable && chatDraftId"
                color="warning"
                variant="subtle"
                icon="i-lucide-triangle-alert"
                title="Some items are no longer on this site"
                :description="unavailableSummary"
                role="group"
                aria-label="Unavailable items"
            >
                <template #actions>
                    <UButton ref="removeUnavailableButton" type="button" size="sm" color="warning" variant="outline" @click="removeUnavailable">
                        Remove unavailable items
                    </UButton>
                </template>
            </UAlert>
            <div v-if="chatDraftId" class="overflow-hidden rounded-lg border border-default bg-default">
                <div ref="thumb" class="template-thumb" aria-hidden="true" @click="expandedPreview = true">
                    <div class="template-thumb-page" inert :style="{ transform: `scale(${thumbWidth / 1280})` }">
                        <TemplateLanding :page="previewPage" :plugins="previewPlugins" preview />
                    </div>
                </div>
                <div class="flex flex-col gap-2 px-3 py-2.5">
                    <LinkField />
                    <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                        <p class="text-xs text-muted">Unpublished changes are saved in this browser only.</p>
                        <ImageMeter />
                    </div>
                </div>
                <div class="template-row">
                    <span class="min-w-0 truncate text-sm font-medium">{{ page.title || 'Untitled page' }}</span>
                    <div class="flex flex-wrap gap-2">
                        <PublishIssues where="page" />
                        <UButton color="neutral" variant="outline" icon="i-lucide-pen-line" @click="expandedPreview = true">Edit page</UButton>
                        <UButton :disabled="uploads > 0" :loading="busy" @click="requestPublish">
                            {{ publishedSlug ? 'Update page' : 'Publish' }}
                        </UButton>
                        <UButton v-if="publishedSlug" color="neutral" variant="ghost" icon="i-lucide-share-2" @click="openSharing()">
                            Share
                        </UButton>
                    </div>
                </div>
            </div>
            <WorkspaceModelPicker v-else-if="picker === 'models'" :initial="modelChoices" :hidden="hiddenModels" action="Done"
                @apply="modelChoices = $event; picker = null" />
            <TemplateToolPicker
                v-else-if="picker === 'plugins'"
                :catalogs="catalogs"
                :plugins="chosen.plugins"
                :tools="chosen.tools"
                :tool-owners="toolOwners"
                :unavailable="unavailablePlugins"
                :details="pluginDetails"
                v-model:options="pluginOptions"
                @change="updateSelection"
                @done="picker = null"
            />
            <TemplatePicker
                v-else-if="picker"
                :key="picker"
                :category="picker"
                :items="currentPickerItems"
                :selected="chosen[picker].filter((id) => currentPickerItems.some((item) => item.id === id))"
                :appearances="appearances"
                @change="updateSelection(picker as Category, $event)"
                @done="picker = null"
            />
            <div v-else class="template-publisher">
                <Teleport v-if="restoredDraft && templateHeader" :to="templateHeader">
                    <div class="flex flex-wrap items-center justify-end gap-x-2 text-xs text-muted">
                        <UIcon name="i-lucide-history" class="size-3.5 shrink-0" aria-hidden="true" />
                        <span :title="'Saved on this device ' + new Date(restoredDraft).toLocaleString()">Unpublished changes restored</span>
                        <UButton color="neutral" variant="ghost" size="xs" class="text-muted hover:text-highlighted" @click="discardDraft">Discard</UButton>
                    </div>
                </Teleport>
                <div class="template-publisher-grid">
                    <section class="template-publisher-page" aria-labelledby="template-page-heading">
                        <!-- Decorative: the Edit page button is the control. -->
                        <div class="template-preview-stage" aria-hidden="true" @click="expandedPreview = true">
                            <div ref="thumb" class="template-thumb" :style="{ '--template-preview-surface': previewSurface }">
                                <div
                                    class="template-thumb-page"
                                    inert
                                    :style="{ width: publisherPreviewWidth + 'px', transform: `scale(${thumbWidth / publisherPreviewWidth})` }"
                                >
                                    <TemplateLanding :page="previewPage" :plugins="previewPlugins" preview />
                                </div>
                            </div>
                        </div>
                        <div class="flex items-center justify-between gap-3">
                            <p id="template-page-heading" class="text-sm font-medium text-muted">Template preview</p>
                            <UButton
                                icon="i-lucide-pen-line"
                                color="neutral"
                                variant="outline"
                                class="template-edit-button shrink-0"
                                aria-label="Edit page"
                                :ui="{ leadingIcon: 'size-4!' }"
                                @click="expandedPreview = true"
                            >
                                <span class="template-edit-label">Edit page</span>
                            </UButton>
                        </div>
                    </section>
                    <div class="template-publisher-side">
                        <section aria-labelledby="template-includes-heading">
                            <h3 id="template-includes-heading" class="template-publisher-heading">What’s included</h3>
                            <ul class="template-setup">
                                <li v-for="row in setupSummary" :key="row.category">
                                    <button
                                        v-if="row.editable"
                                        type="button"
                                        class="template-setup-row"
                                        :title="summary(row.category)"
                                        @click="picker = row.category"
                                    >
                                        <span class="min-w-0 truncate">{{ row.label }}</span>
                                        <span
                                            class="template-setup-value"
                                            :class="{ 'template-setup-value--empty': row.muted }"
                                        >{{ row.value }}</span>
                                        <UIcon name="i-lucide-chevron-right" class="template-setup-chevron size-4 shrink-0" aria-hidden="true" />
                                    </button>
                                    <div v-else class="template-setup-row">
                                        <span class="min-w-0 truncate">{{ row.label }}</span>
                                        <span class="template-setup-value template-setup-value--empty">None</span>
                                    </div>
                                </li>
                            </ul>
                            <p
                                v-if="hasUnavailable"
                                class="template-notice"
                                role="group"
                                aria-label="Unavailable items"
                                :title="unavailableSummary"
                            >
                                <UIcon name="i-lucide-triangle-alert" class="size-4 shrink-0 text-warning" aria-hidden="true" />
                                <span class="min-w-0 flex-1">{{ unavailableCount }} not installed here</span>
                                <UButton
                                    ref="removeUnavailableButton"
                                    type="button"
                                    variant="link"
                                    color="neutral"
                                    class="template-notice-action p-0"
                                    @click="removeUnavailable"
                                >
                                    Remove
                                </UButton>
                            </p>
                            <p class="mt-4 flex items-start gap-2 text-xs leading-relaxed text-muted">
                                <UIcon name="i-lucide-lock" class="mt-px size-3.5 shrink-0" aria-hidden="true" />
                                <span>Chats, files, and credentials stay private.</span>
                            </p>
                        </section>
                        <section class="mt-2 scroll-mb-24" aria-labelledby="template-link-heading">
                            <div class="mb-3 flex items-center justify-between gap-2">
                                <h3 id="template-link-heading" class="template-publisher-heading">Public link</h3>
                                <UDropdownMenu
                                    v-if="publishedSlug"
                                    :items="[
                                        { label: 'Change link…', icon: 'i-lucide-link-2', disabled: busy, onSelect: () => { unpublishAction = 'change-link'; } },
                                        { label: 'Unpublish…', icon: 'i-lucide-globe-lock', color: 'error', disabled: busy, onSelect: () => { unpublishAction = 'unpublish'; } },
                                    ]"
                                    :content="{ align: 'end' }"
                                >
                                    <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-ellipsis" aria-label="Link options" />
                                </UDropdownMenu>
                                <span v-else class="text-xs text-muted">Not published</span>
                            </div>
                            <p v-if="publishedSlug" class="mb-2 flex items-center gap-2 text-[13px] text-muted" :title="funnelDetail">
                                <span class="size-2 shrink-0 rounded-full bg-success" aria-hidden="true" />
                                <span><span class="font-medium text-highlighted">Live</span> · {{ funnel }}</span>
                            </p>
                            <LinkField />
                            <div v-if="publishedSlug" class="mt-1.5 flex flex-wrap gap-1">
                                <UButton
                                    size="sm"
                                    color="neutral"
                                    variant="ghost"
                                    class="-ms-2.5"
                                    trailing-icon="i-lucide-external-link"
                                    :to="'/s/' + publishedSlug"
                                    target="_blank"
                                >
                                    Open page
                                </UButton>
                                <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-share-2" @click="openSharing()">
                                    Share
                                </UButton>
                            </div>
                        </section>
                        <div class="template-publisher-actions">
                            <PublishIssues where="page" />
                            <UButton
                                block
                                size="lg"
                                :color="publishIssues.length ? 'neutral' : 'primary'"
                                :variant="publishIssues.length ? 'soft' : 'solid'"
                                :class="publishIssues.length ? 'template-publish-blocked' : 'template-publish-ready'"
                                :loading="busy"
                                :disabled="uploads > 0 || publishIssues.length > 0"
                                @click="requestPublish"
                            >
                                {{ publishedSlug ? 'Update page' : 'Publish' }}
                            </UButton>
                        </div>
                    </div>
                </div>
            </div>
            <TemplatePreview
                v-model:open="expandedPreview"
                v-model:mode="previewMode"
                v-model:layout="layout"
                v-model:source="page"
                :page="previewPage"
                :available="unfeatured"
                :prompts="catalogs.prompts.filter(p => chosen.prompts.includes(p.id))"
                :plugins="previewPlugins"
                :busy="busy"
                :can-publish="uploads === 0"
                :item-to-reveal="itemToReveal"
                :published="!!publishedSlug"
                :hide-unpublish="!!chatDraftId"
                :theme-color="themeColor"
                :theme-name="themeName"
                :can-undo="history.canUndo.value"
                :can-redo="history.canRedo.value"
                @undo="history.undo()"
                @redo="history.redo()"
                @uploading="trackUpload"
                @publish="requestPublish"
                @unpublish="unpublishAction = 'unpublish'"
                @copy-link="copyLink()"
            >
                <template #publish-issues>
                    <PublishIssues where="editor" />
                </template>
                <template v-if="imageBudget.used" #status>
                    <ImageMeter />
                </template>
            </TemplatePreview>
            <UModal
                v-model:open="previewingPublish"
                fullscreen
                title="This is what people will see"
                :description="'Check the page, then publish it at ' + linkPrefix + finalSlug + '.'"
                :dismissible="!busy"
                :ui="{
                    content: 'rounded-none',
                    header: 'block min-h-0 p-0 sm:p-0',
                    body: 'flex min-h-0 flex-1 p-0 sm:p-0',
                }"
            >
                <template #header>
                    <div class="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3 sm:px-5">
                        <div class="min-w-0 flex-1 basis-64">
                            <DialogTitle class="text-base font-semibold text-highlighted">This is what people will see</DialogTitle>
                            <DialogDescription class="mt-0.5 text-sm text-muted">
                                Check the page, then publish it at
                                <span class="font-medium break-all text-toned">{{ linkPrefix + finalSlug }}</span>.
                            </DialogDescription>
                            <p v-if="chatDraftId" class="mt-1 text-xs text-muted">
                                Includes {{ includedRows.map(c => rowLabel(c) + ': ' + summary(c)).join(' · ') }}
                            </p>
                        </div>
                        <div class="flex shrink-0 gap-2 max-sm:w-full max-sm:*:flex-1 max-sm:*:justify-center">
                            <UButton color="neutral" variant="outline" icon="i-lucide-pen-line" :disabled="busy" @click="editFromPreview">
                                Edit page
                            </UButton>
                            <UButton icon="i-lucide-globe" :loading="busy" :disabled="uploads > 0" @click="publish">Publish</UButton>
                        </div>
                    </div>
                </template>
                <template #body>
                    <div class="min-h-0 flex-1 overflow-y-auto border-t border-default bg-muted p-0 sm:p-6">
                        <div class="mx-auto max-w-[1280px] overflow-hidden bg-default sm:rounded-xl sm:shadow-xl sm:ring-1 sm:ring-(--ui-border)">
                            <TemplateLanding :page="previewPage" :plugins="previewPlugins" preview />
                        </div>
                    </div>
                </template>
            </UModal>
            <UModal
                v-model:open="confirmingUnpublish"
                :title="unpublishAction === 'change-link' ? 'Change link?' : 'Unpublish template?'"
                :description="unpublishAction === 'change-link'
                    ? 'The current link will stop working for anyone who has it. Your page and setup are kept.'
                    : 'The public link will go offline. Your page and setup are saved for republishing.'"
                :dismissible="!busy"
                :close="!busy"
            >
                <template #footer>
                    <div class="flex w-full justify-end gap-2">
                        <UButton color="neutral" variant="outline" :disabled="busy" @click="confirmingUnpublish = false">
                            Cancel
                        </UButton>
                        <UButton color="error" :loading="busy" @click="unpublish">
                            {{ unpublishAction === 'change-link' ? 'Change link' : 'Unpublish' }}
                        </UButton>
                    </div>
                </template>
            </UModal>
        </template>
        <div v-else-if="!error" role="status" class="template-publisher or3-loading-delay">
            <span class="sr-only">Loading workspace…</span>
            <div :class="chatDraftId ? 'space-y-3' : 'template-publisher-grid'">
                <div class="template-publisher-page">
                    <USkeleton class="aspect-video w-full" />
                    <USkeleton class="h-10 w-full" />
                </div>
                <div v-if="!chatDraftId" class="template-publisher-side">
                    <USkeleton class="h-6 w-1/2" />
                    <USkeleton v-for="i in 4" :key="i" class="h-14" />
                </div>
            </div>
        </div>
        <UModal
            v-if="chatDraftId && ready"
            v-model:open="confirmingPublish"
            :title="publishedSlug ? 'Update published template?' : 'Publish template?'"
            :description="`“${page.title}” will be available to anyone with the link.`"
            :dismissible="!busy"
            :close="!busy"
        >
            <template #body>
                <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
                    <template v-for="category in includedRows" :key="category">
                        <dt class="text-muted">{{ rowLabel(category) }}</dt>
                        <dd>{{ summary(category) }}</dd>
                    </template>
                </dl>
            </template>
            <template #footer>
                <div class="flex w-full justify-end gap-2">
                    <UButton color="neutral" variant="outline" :disabled="busy" @click="confirmingPublish = false">Cancel</UButton>
                    <UButton :loading="busy" @click="publish">{{ publishedSlug ? 'Confirm update' : 'Confirm publish' }}</UButton>
                </div>
            </template>
        </UModal>
        <TemplateShareDialog
            v-if="share && url"
            v-model:open="shareOpen"
            :url="url"
            :title="share.title"
            :page-title="share.pageTitle"
            :cover="share.cover"
        />
    </div>
</template>

<style scoped>
/* One field: the fixed address reads as a muted prefix of the editable part. */
.template-link-field {
    display: flex;
    flex: 1;
    align-items: center;
    min-width: 0;
    min-height: var(--app-control-height-medium, 36px);
    padding-inline: 12px;
    font-size: 14px;
    background: var(--ui-bg);
    border: var(--md-border-width, 1px) solid var(--ui-border);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    box-shadow: var(--app-elevation-low, 0 1px 2px rgb(0 0 0 / 4%));
    cursor: text;
    transition:
        border-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, var(--ease-out)),
        box-shadow var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, var(--ease-out));
}

.template-link-field:focus-within {
    border-color: var(--ui-primary);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-primary) 20%, transparent);
}

.template-link-field--invalid,
.template-link-field--invalid:focus-within {
    border-color: var(--ui-error);
}

.template-link-field--invalid:focus-within {
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-error) 20%, transparent);
}

.template-link-field--disabled {
    background: var(--ui-bg-muted);
    box-shadow: none;
    cursor: default;
}

.template-link-field--disabled label {
    cursor: default;
}

.template-link-prefix {
    flex-shrink: 0;
    color: var(--ui-text-muted);
    white-space: nowrap;
    user-select: none;
}

.template-link-input {
    flex: 0 1 auto;
    field-sizing: content;
    min-width: 2ch;
    padding: 6px 0;
    color: var(--ui-text-highlighted);
    background: transparent;
    border: 0;
    outline: none;
    font: inherit;
    text-overflow: ellipsis;
    /* The field draws the focus ring. Themes add a layered !important ring to
       modal inputs; clipping hides it without a specificity fight. */
    clip-path: inset(0);
}

.template-link-input:focus {
    text-overflow: clip;
}

.template-link-input:disabled {
    flex: 1 1 auto;
    color: var(--ui-text-highlighted);
    cursor: default;
}

/* Keeps iOS from zooming into the field. */
@media (max-width: 767px) {
    .template-link-field {
        min-height: 40px;
        font-size: 16px;
    }
}

/*
 * The publisher: the real page preview beside what's included, the public link and
 * the one publishing action. It follows the dashboard's own width, not the window's.
 */
.dashboard-page-frame:has(> .template-publisher),
.dashboard-page-frame:has(> .model-picker) {
    min-height: 100%;
}

.template-publisher {
    display: flex;
    flex: 1;
    flex-direction: column;
    container-type: inline-size;
}

.template-publisher-grid {
    display: grid;
    flex: 1;
    width: 100%;
    gap: 24px;
}

.template-publisher-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
}

.template-publisher-side {
    display: flex;
    flex-direction: column;
    gap: 24px;
    min-width: 0;
}

.template-publisher-side .template-publisher-heading {
    color: var(--ui-text-muted);
    font-size: 13px;
    font-weight: 500;
    line-height: 18px;
}

.template-setup {
    margin-block-start: 8px;
    padding: 2px 6px;
    border: var(--md-border-width, 1px) solid var(--ui-border);
    border-radius: var(--md-border-radius-large, var(--md-border-radius));
    background: color-mix(in srgb, var(--ui-bg-muted) 44%, var(--ui-bg));
}

.template-setup > li + li {
    border-top: var(--md-border-width, 1px) solid var(--ui-border);
}

.template-setup-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    width: 100%;
    min-height: 37px;
    padding: 6px 8px;
    color: var(--ui-text-toned);
    font-size: 14px;
    font-weight: 400;
    text-align: start;
    border-radius: var(--md-border-radius-small, 6px);
    transition: background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

button.template-setup-row:hover {
    background: var(--md-surface-hover, var(--ui-bg-elevated));
}

.template-setup-row:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--ui-primary));
    outline-offset: -2px;
}

.template-setup-value {
    flex-shrink: 0;
    margin-inline-start: auto;
    max-width: 60%;
    overflow: hidden;
    color: var(--ui-text-highlighted);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.template-setup-value--empty,
.template-setup-chevron {
    color: var(--ui-text-muted);
}

.template-setup-value--empty {
    font-weight: inherit;
}

.template-setup-row:not(button)::after {
    flex: 0 0 16px;
    content: '';
}

.template-setup-chevron {
    transition: translate var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

@media (prefers-reduced-motion: no-preference) {
    .template-setup-row:hover .template-setup-chevron {
        translate: 2px;
    }

    .template-setup-row:hover .template-setup-chevron:dir(rtl) {
        translate: -2px;
    }
}

/* A quiet, specific warning or notice: icon, a few words, one action. */
.template-notice {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 32px;
    color: var(--ui-text);
    font-size: 13px;
}

.template-notice-action {
    flex-shrink: 0;
    color: var(--ui-text-highlighted);
    font-size: 13px;
    font-weight: 600;
}

button.template-notice:focus-visible,
.template-notice-action:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--ui-primary));
    outline-offset: 2px;
    border-radius: 2px;
}

.template-publisher-actions {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-block-start: auto;
}

.template-publisher-warning {
    width: 100%;
    padding: 8px 10px;
    border: var(--md-border-width, 1px) solid color-mix(in srgb, var(--color-amber-400) 35%, var(--ui-bg));
    border-radius: var(--md-border-radius, var(--ui-radius));
    background: color-mix(in srgb, var(--color-amber-400) 10%, var(--ui-bg));
}

.template-publisher-warning-icon {
    color: var(--color-amber-600);
}

.template-publish-blocked:disabled {
    background: var(--ui-bg-muted);
    color: var(--ui-text-dimmed);
    opacity: 1;
}

.template-preview-stage {
    position: relative;
    flex: 1;
    min-height: 250px;
    border-radius: var(--md-border-radius-large, var(--md-border-radius));
    background: var(--ui-bg-muted);
    box-shadow: inset 0 0 0 var(--md-border-width, 1px) var(--ui-border);
    cursor: pointer;
}

.template-preview-stage .template-thumb {
    position: absolute;
    inset: clamp(12px, 3cqi, 24px);
    aspect-ratio: auto;
    border: var(--md-border-width, 1px) solid var(--ui-border);
    border-radius: var(--md-border-radius, var(--ui-radius));
    background: var(--template-preview-surface, var(--ui-bg));
    box-shadow: var(--app-elevation-medium, 0 2px 8px rgb(0 0 0 / 12%));
}

.template-preview-stage .template-thumb::after {
    position: absolute;
    inset: auto 0 0;
    height: 32px;
    background: linear-gradient(to bottom, transparent, var(--template-preview-surface, var(--ui-bg)));
    pointer-events: none;
    content: '';
}

/* Phones and narrow dashboards: a shallow preview, an icon edit button and a pinned action. */
@container (max-width: 599px) {
    .template-preview-stage {
        min-height: 0;
        aspect-ratio: 4 / 3;
    }

    button.template-setup-row {
        min-height: 44px;
    }

    .template-edit-label {
        display: none;
    }

    /* Its sections join the grid so the action can stay pinned over the whole page. */
    .template-publisher-side {
        display: contents;
    }

    .template-publisher-actions {
        position: sticky;
        bottom: 0;
        z-index: 10;
        padding-block: 12px;
        background: var(--md-surface);
        border-top: var(--md-border-width, 1px) solid var(--md-border-color);
    }
}

@container (min-width: 600px) {
    .template-publisher-grid {
        grid-template-columns: minmax(0, 7fr) minmax(240px, 5fr);
        gap: clamp(24px, 4cqi, 44px);
        padding-bottom: 40px;
    }
}

.template-issue {
    display: flex;
    gap: 10px;
    width: 100%;
    padding: 8px 10px;
    font-size: 13px;
    line-height: 19px;
    text-align: start;
    color: var(--ui-text);
    border-radius: var(--md-border-radius-small, 6px);
}

.template-issue:hover,
.template-issue:focus-visible {
    background: var(--ui-bg-elevated);
    outline: none;
}

/* Action strip inside a .dashboard-list, below a body or image. */
.template-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    padding: 10px 18px;
    border-top: var(--md-border-width, 1px) solid var(--md-border-color);
}
.template-thumb {
    position: relative;
    aspect-ratio: 16 / 9;
    overflow: hidden;
    cursor: pointer;
}

/* Scaled to fit the card without changing the landing page's typography. */
.template-thumb-page {
    width: 1280px;
    transform-origin: top left;
    pointer-events: none;
}
</style>
