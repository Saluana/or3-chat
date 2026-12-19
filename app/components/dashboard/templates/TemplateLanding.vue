<script setup lang="ts">
import defaultLogo from '../../../../public/logos/logo-svg.svg?url';
import { createReusableTemplate, useMounted } from '@vueuse/core';
import { computed, defineAsyncComponent, nextTick, onScopeDispose, ref, watch } from 'vue';
import TemplateEditableText from './TemplateEditableText.vue';
import TemplateParagraph from './TemplateParagraph.vue';
import { contrastingTextColor } from '~/utils/theme-colors';
import { NEUTRAL_THEME } from '~/theme/_shared/neutral-theme';
import { COLOR_TOKEN_REGISTRY } from '~/theme/_shared/design-token-registry';
import TemplateIcon from './TemplateIcon.vue';
import TemplatePluginNeeds from './TemplatePluginNeeds.vue';
import type { TemplatePluginList } from '~~/shared/shop/view';
import { checkTemplateImageBudget, readScreenshot, readTemplateImage, screenshotTypes } from './template-image';
import { move, removeSection, sectionMenu } from './template-sections';
import {
    categoryIcons,
    highlightCategory,
    hasSectionContent,
    maxSections,
    sectionLimits,
    sectionLayouts,
    type TextFormatting,
    sectionMeta,
    type Choice,
    type PageSection,
    type PublicSection,
    type PublicTemplatePage,
    type TemplatePage,
} from '~~/shared/workspace-templates/schema';

// Editing pieces load only in the editor, never on the public page.
const TemplateHeroControls = defineAsyncComponent(() => import('./TemplateHeroControls.vue'));
const TemplateColorField = defineAsyncComponent(() => import('./TemplateColorField.vue'));
const TemplateIconPicker = defineAsyncComponent(() => import('./TemplateIconPicker.vue'));

const props = defineProps<{
    page: PublicTemplatePage;
    preview?: boolean;
    actionDisabled?: boolean;
    itemToReveal?: { section: string; index: number };
    prompts?: Choice[];
    /** The plugins in the setup with their current terms. */
    plugins?: TemplatePluginList['items'];
    pluginsPending?: boolean;
    /** Turns the page into a visual editor that writes to `source`. */
    editable?: boolean;
    /** Included items that are not highlighted yet. */
    available?: Array<Choice & { key: string }>;
}>();
// The raw page behind `page`; section and item indexes match one to one.
const source = defineModel<TemplatePage>('source');
const emit = defineEmits<{ use: []; signIn: []; uploading: [busy: boolean] }>();
const editing = computed(() => !!props.editable && !!source.value);

// The public projection may be rebuilt on every keystroke. Only the source
// objects survive reordering and editing, and no ID is written to the draft.
const itemKeys = new WeakMap<object, number>();
let nextItemKey = 0;
function itemKey(section: number, index: number) {
    if (!editing.value) return index;
    const block = source.value?.sections[section];
    const item = block && 'items' in block ? block.items[index] : undefined;
    if (!item) return index;
    if (!itemKeys.has(item)) itemKeys.set(item, ++nextItemKey);
    return itemKeys.get(item)!;
}

// Template uploads are GIF or WebP data URLs. Read only the header so SSR
// and first paint can reserve the true aspect ratio without decoding pixels.
function dimensions(url: string | null | undefined) {
    if (!url) return;
    const start = url.indexOf(',') + 1;
    if (!start || typeof atob !== 'function') return;
    try {
        const bytes = atob(url.slice(start, start + 40));
        const value = (offset: number) => bytes.charCodeAt(offset);
        const word = (offset: number) => value(offset) + 256 * value(offset + 1);
        const size = (offset: number) => 1 + word(offset) + 65536 * value(offset + 2);
        if (bytes.startsWith('GIF') && bytes.length >= 10) return { width: word(6), height: word(8) };
        if (bytes.length < 30 || bytes.slice(8, 12) !== 'WEBP') return;
        switch (bytes.slice(12, 16)) {
            case 'VP8X': return { width: size(24), height: size(27) };
            case 'VP8 ': return { width: word(26) & 0x3fff, height: word(28) & 0x3fff };
            case 'VP8L': return { width: 1 + (word(21) & 0x3fff), height: 1 + ((word(22) >> 6) | ((value(24) & 15) << 10)) };
        }
    } catch { /* Let the browser handle an invalid or incomplete upload. */ }
}

const spotlight = computed(() => props.page.layout === 'spotlight');
const compact = computed(() => props.page.layout === 'compact');
const initial = computed(() => props.page.title.trim().charAt(0).toUpperCase() || 'W');
const onAccent = computed(() => props.page.accent && contrastingTextColor(props.page.accent));
function fillStyle(color?: string) {
    return color ? { backgroundColor: color, color: contrastingTextColor(color) } : undefined;
}
const accentStyle = computed(() => fillStyle(props.page.accent));
const buttonStyle = computed(() => fillStyle(props.page.buttonColor));
const primaryButtonStyle = computed(() => buttonStyle.value ?? accentStyle.value);
const heroFill = computed(() => {
    if (props.page.cover) return { backgroundColor: props.page.accent };
    const backgroundColor = props.page.heroColor ?? props.page.accent ?? '#4F46E5';
    const color = contrastingTextColor(backgroundColor);
    return {
        backgroundColor,
        color,
        '--template-editable-color': 'currentColor',
        '--template-hero-pattern': color === '#ffffff' ? 'rgb(0 0 0 / .14)' : 'rgb(255 255 255 / .14)',
    };
});

// Resolve neutral surface tokens locally so a dark band can sit on a light page and vice versa.
function surfaceStyle(color?: string) {
    if (!color) return;
    const ink = contrastingTextColor(color);
    return {
        backgroundColor: color,
        color: ink,
        '--ui-bg': color,
        '--ui-text': ink,
        '--ui-text-highlighted': ink,
        '--ui-text-toned': `color-mix(in srgb, ${ink} 87%, ${color})`,
        '--ui-text-muted': `color-mix(in srgb, ${ink} 80%, ${color})`,
        '--ui-bg-elevated': `color-mix(in srgb, ${color} 94%, ${ink})`,
        '--ui-border': `color-mix(in srgb, ${color} 78%, ${ink})`,
    };
}
function modePalette(mode: 'light' | 'dark') {
    const colors = { ...NEUTRAL_THEME.colors, ...(mode === 'dark' ? NEUTRAL_THEME.colors.dark : {}) };
    return Object.fromEntries(Object.entries(COLOR_TOKEN_REGISTRY).map(([key, token]) => [
        token, colors[key as keyof typeof colors],
    ]).filter(([, color]) => typeof color === 'string')) as Record<string, string>;
}
const forcedLight = modePalette('light');
const forcedDark = modePalette('dark');
const pageStyle = computed(() => ({
    ...(props.page.theme === 'light' ? forcedLight : props.page.theme === 'dark' ? forcedDark : {}),
    ...surfaceStyle(props.page.pageColor),
    '--ui-primary': props.page.accent,
    '--template-heading': props.page.headingColor,
}));
const cardStyle = computed(() => surfaceStyle(props.page.cardColor));
// The editor shows empty sections too, so they can be filled in place.
const sections = computed(() =>
    props.page.sections.map((s, index) => ({ s, index })).filter(({ s }) => editing.value || hasSectionContent(s)),
);
const coverStyle = computed(() =>
    props.page.coverFocus ? { objectPosition: `${props.page.coverFocus.x}% ${props.page.coverFocus.y}%` } : undefined,
);
const defaultAction = 'Use this workspace';
const actionLabel = computed(() => props.page.action || defaultAction);
// Tinted and accent sections become full-width bands.
function band(s: PublicSection) {
    if (s.type !== 'cta' && s.backgroundColor) return 'template-band py-14 @3xl:py-16';
    const background = 'background' in s ? s.background : undefined;
    if (!background || background === 'plain') return '';
    return (background === 'tint' ? 'bg-elevated/60' : 'bg-primary/8') + ' template-band py-14 @3xl:py-16';
}
function columns(s: PublicSection) {
    const n = 'items' in s ? s.items.length : 0;
    return n === 3 ? '@2xl:grid-cols-3' : n > 1 ? '@2xl:grid-cols-2' : '';
}
const action = ref<HTMLElement>();
// Later calls to action reuse the hero's sign-up area so there is one place to finish.
function useFromSection() {
    if (props.preview) return;
    emit('use');
    action.value?.scrollIntoView({ block: 'center' });
}

// Visual editing writes straight into the source page.
const toast = useToast();
const siteName = useRuntimeConfig().public.branding?.appName ?? 'OR3';
function setHero(field: 'title' | 'byline' | 'headline' | 'intro', value: string) {
    if (source.value) source.value[field] = value;
}
function setAction(value: string) {
    if (source.value) source.value.action = value.trim() && value.trim() !== defaultAction ? value : undefined;
}
const focusPoint = computed(() => props.page.coverFocus ?? { x: 50, y: 50 });
function setFocus(x: number, y: number) {
    const clamp = (n: number) => Math.min(100, Math.max(0, Math.round(n)));
    if (source.value) source.value.coverFocus = { x: clamp(x), y: clamp(y) };
}
// Pressing places the point and dragging moves it; capture keeps the drag past the image edge.
function pickFocus(event: PointerEvent) {
    const target = event.currentTarget as HTMLElement;
    if (event.type === 'pointerdown') target.setPointerCapture(event.pointerId);
    else if (!target.hasPointerCapture(event.pointerId)) return;
    const rect = target.getBoundingClientRect();
    setFocus(((event.clientX - rect.left) / rect.width) * 100, ((event.clientY - rect.top) / rect.height) * 100);
}
function nudgeFocus(event: KeyboardEvent) {
    const by = { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, -5], ArrowDown: [0, 5] }[event.key];
    if (!by) return;
    event.preventDefault();
    setFocus(focusPoint.value.x + by[0]!, focusPoint.value.y + by[1]!);
}
function removeCover() {
    if (source.value) source.value.cover = null;
}
function validateIconUpload(image: string, replaced?: string) {
    if (source.value) checkTemplateImageBudget(source.value, image, replaced);
}
function setIcon(value?: string) {
    if (source.value) source.value.icon = value;
}
function sectionAt(index: number): PageSection | undefined {
    return source.value?.sections[index];
}
function setHeading(index: number, value: string) {
    const s = sectionAt(index);
    if (s) s.heading = value;
}
function setBody(index: number, value: string, formatting?: TextFormatting) {
    const s = sectionAt(index);
    if (s && 'body' in s) Object.assign(s, { body: value, formatting });
}
const backgrounds = [
    { label: 'Plain', value: 'plain' }, { label: 'Tinted', value: 'tint' },
    { label: 'Accent', value: 'accent' }, { label: 'Custom', value: 'custom' },
] as const;
function setBackground(index: number, value: typeof backgrounds[number]['value']) {
    const section = sectionAt(index);
    if (!section || section.type === 'cta') return;
    if (value === 'custom') section.backgroundColor = props.page.pageColor ?? '#EEF2F6';
    else {
        section.backgroundColor = undefined;
        section.background = value === 'plain' ? undefined : value;
    }
}
function setSectionColor(index: number, color?: string) {
    const section = sectionAt(index);
    if (section) section.backgroundColor = color;
}
const layoutLabels = {
    cards: 'Cards',
    list: 'Compact list',
    alternating: 'Alternating rows',
    columns: 'Numbered columns',
    timeline: 'Vertical timeline',
    grid: 'Stacked grid',
    'side-by-side': 'Side by side',
    spotlight: 'Large with caption',
    single: 'Single quote',
    left: 'Image left',
    right: 'Image right',
};
function layoutMenu(index: number, s: PublicSection) {
    if (!(s.type in sectionLayouts)) return [];
    const layouts = sectionLayouts[s.type as keyof typeof sectionLayouts];
    return Array.from<string>(layouts).map((value) => ({
        label: layoutLabels[value as keyof typeof layoutLabels],
        type: 'checkbox' as const,
        checked:
            ('layout' in s ? s.layout : undefined) === value ||
            (!('layout' in s && s.layout) && layouts[0] === value),
        onSelect: () => {
            const section = sectionAt(index);
            if (section?.type === s.type) Object.assign(section, { layout: value });
        },
    }));
}
function duplicate(index: number) {
    if (!source.value || !canInsert.value) return;
    const copy: PageSection = JSON.parse(JSON.stringify(source.value.sections[index]));
    copy.id = crypto.randomUUID();
    source.value.sections.splice(index + 1, 0, copy);
}
const mounted = useMounted();
const shown = ref<Record<string, number>>({});
watch(() => props.itemToReveal, (item) => {
    if (item) shown.value[item.section] = item.index;
}, { immediate: true });
function slide(s: Extract<PublicSection, { type: 'quotes' | 'gallery' }>) {
    return Math.min(shown.value[s.id] ?? 0, Math.max(0, s.items.length - 1));
}
const root = ref<HTMLElement>();
function jumpToSection(event: MouseEvent) {
    if (!props.preview) return;
    event.preventDefault();
    const id = props.page.secondary?.target;
    const target = id && root.value?.querySelector<HTMLElement>(`[data-section-id="${CSS.escape(id)}"]`);
    if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'start' });
    }
}
function updateIntro(value: string, formatting?: TextFormatting) {
    if (source.value) Object.assign(source.value, { intro: value, introFormatting: formatting });
}
function setSectionText(index: number, field: 'alt' | 'question' | 'answer', value: string) {
    const s = sectionAt(index);
    if (s && field in s) Object.assign(s, { [field]: value });
}
function setItem(index: number, i: number, field: string, value?: string) {
    const s = sectionAt(index);
    const item = s && 'items' in s ? s.items[i] : undefined;
    if (item) Object.assign(item, { [field]: value });
}
function removeItem(index: number, i: number) {
    const s = sectionAt(index);
    if (s && 'items' in s) s.items.splice(i, 1);
}
function canAdd(s: PublicSection) {
    return 'items' in s && s.items.length < sectionLimits[s.type as keyof typeof sectionLimits];
}
async function focusLastItem(id: string) {
    await nextTick();
    const fields = document.querySelectorAll<HTMLElement>(`[data-edit-section="${id}"] [data-item-title]`);
    fields[fields.length - 1]?.focus();
}
function addItem(index: number) {
    const s = sectionAt(index);
    if (s?.type === 'features') s.items.push({ key: 'custom/' + crypto.randomUUID(), title: '', description: '' });
    else if (s?.type === 'steps') s.items.push({ title: '', description: '' });
    else if (s?.type === 'faq') s.items.push({ question: '', answer: '' });
    else if (s?.type === 'quotes') {
        s.items.push({ quote: '', name: '', role: '' });
        if (s.layout === 'single') shown.value[s.id] = s.items.length - 1;
    }
    if (s) void focusLastItem(s.id);
}
function highlightMenu(index: number) {
    const included = (props.available ?? []).map((item) => ({
        label: item.label,
        icon: categoryIcons[highlightCategory(item.key)],
        onSelect: () => {
            const s = sectionAt(index);
            if (s?.type === 'features')
                s.items.push({
                    key: item.key,
                    title: item.label.slice(0, 90),
                    description: item.key.startsWith('prompts/') ? '' : item.description.slice(0, 220),
                });
        },
    }));
    return [[{ label: 'Write your own', icon: 'i-lucide-pen-line', onSelect: () => addItem(index) }], included].filter(
        (group) => group.length,
    );
}

const canInsert = computed(() => editing.value && source.value!.sections.length < maxSections);
// A new section takes focus once its menu closes, so typing fills its first field.
let added: string | undefined;
function insertMenu(at: number) {
    return sectionMenu(siteName, (section) => {
        source.value?.sections.splice(at, 0, section);
        added = section.id;
    });
}
const insertContent = {
    align: 'center' as const,
    onCloseAutoFocus: (event: Event) => {
        const el = added && document.querySelector(`[data-edit-section="${added}"]`);
        added = undefined;
        if (!el) return;
        event.preventDefault();
        el.querySelector<HTMLElement>('.template-editable')?.focus({ preventScroll: true });
        el.scrollIntoView({ block: 'nearest' });
    },
};
function shiftSection(index: number, by: -1 | 1) {
    if (source.value) move(source.value.sections, index, by);
}
function dropSection(index: number) {
    if (source.value) removeSection(source.value, index, toast);
}

// Sections and items reorder by dragging their grip; items stay within their section.
const dragType = 'application/x-or3-template-block';
const dragging = ref<{ section: number; item?: number }>();
const target = ref<{ section: number; item?: number; mark: string }>();
function startDrag(event: DragEvent, section: number, item?: number) {
    if (!event.dataTransfer) return;
    dragging.value = { section, item };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(dragType, '');
    const block = (event.target as HTMLElement).closest(item === undefined ? '[data-edit-section]' : '[data-edit-item]');
    if (block) event.dataTransfer.setDragImage(block, 24, 24);
}
function dragOver(event: DragEvent, section: number, item?: number) {
    const from = dragging.value;
    if (!from || (from.item === undefined) !== (item === undefined) || (item !== undefined && from.section !== section))
        return;
    event.preventDefault();
    const el = event.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    // Items in a row of a grid drop to their left or right; everything else above or below.
    const across =
        item !== undefined && getComputedStyle(el.parentElement!).gridTemplateColumns.split(' ').length > 1;
    const after = across ? event.clientX > rect.left + rect.width / 2 : event.clientY > rect.top + rect.height / 2;
    target.value = { section, item, mark: (after ? 'after' : 'before') + (across ? '-x' : '-y') };
}
function markFor(section: number, item?: number) {
    const t = target.value;
    return t && t.section === section && t.item === item ? t.mark : undefined;
}
function endDrag() {
    dragging.value = target.value = undefined;
}
function drop(event: DragEvent) {
    const from = dragging.value,
        to = target.value;
    if (!from || !to || !source.value) return;
    event.preventDefault();
    endDrag();
    const s = from.item === undefined ? undefined : sectionAt(from.section);
    const list: unknown[] = s ? ('items' in s ? s.items : []) : source.value.sections;
    const start = from.item ?? from.section;
    let end = (to.item ?? to.section) + (to.mark.startsWith('after') ? 1 : 0);
    if (start < end) end--;
    if (start !== end) list.splice(end, 0, ...list.splice(start, 1));
}
// With a grip focused, the arrow keys move its block one place and keep focus on it.
async function nudge(event: KeyboardEvent, section: number, item?: number) {
    const by = ({ ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 } as const)[
        event.key as 'ArrowUp' | 'ArrowLeft' | 'ArrowDown' | 'ArrowRight'
    ];
    if (!by || !source.value) return;
    event.preventDefault();
    const s = sectionAt(section);
    const list: unknown[] | undefined = item === undefined ? source.value.sections : s && 'items' in s ? s.items : undefined;
    const from = item ?? section;
    if (!s || !list || from + by < 0 || from + by >= list.length) return;
    move(list, from, by);
    if (item !== undefined && ((s.type === 'quotes' && s.layout === 'single') || (s.type === 'gallery' && s.layout === 'spotlight')))
        shown.value[s.id] = from + by;
    await nextTick();
    const moved = item === undefined ? (list[from + by] as PageSection).id : s.id;
    const scope = document.querySelector(`[data-edit-section="${moved}"]`);
    const grip =
        item === undefined
            ? scope?.querySelector<HTMLElement>('[data-section-grip]')
            : scope?.querySelectorAll<HTMLElement>('[data-item-grip]')[from + by];
    grip?.focus();
    grip?.scrollIntoView({ block: 'nearest' });
}

// One hidden file input serves the cover and every screenshot slot.
const imageInput = ref<HTMLInputElement>();
let imageTarget: { section?: string; item?: number } = {};
let active = true;
let uploading = 0;
function track(started: boolean) {
    if (!active) return;
    uploading += started ? 1 : -1;
    emit('uploading', started);
}
onScopeDispose(() => {
    for (; uploading > 0; uploading--) emit('uploading', false);
    active = false;
});
function chooseImage(target: { section?: string; item?: number }) {
    imageTarget = target;
    imageInput.value?.click();
}
async function readImage(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    const draft = source.value;
    const target = imageTarget;
    if (!file || !draft) return;
    const section = draft.sections.find(s => s.id === target.section);
    const shot = section?.type === 'gallery' && target.item !== undefined ? section.items[target.item] : undefined;
    track(true);
    try {
        const image = target.section ? await readScreenshot(file) : await readTemplateImage(file, 'cover');
        if (!active || source.value !== draft) return;
        if (!target.section) {
            checkTemplateImageBudget(draft, image, draft.cover);
            draft.cover = image;
            return;
        }
        if (!section || !draft.sections.includes(section)) return;
        if (section.type === 'media') {
            checkTemplateImageBudget(draft, image, section.image);
            section.image = image;
            return;
        }
        if (section.type !== 'gallery') return;
        const s = section;
        if (shot && s.items.includes(shot)) {
            checkTemplateImageBudget(draft, image, shot.image);
            shot.image = image;
        } else if (target.item === undefined && s.items.length < sectionLimits.gallery) {
            checkTemplateImageBudget(draft, image);
            s.items.push({ image, caption: '' });
            if (s.layout === 'spotlight') shown.value[s.id] = s.items.length - 1;
        }
    } catch (cause) {
        toast.add({
            title: cause instanceof Error ? cause.message : 'Could not read this image.',
            color: 'error',
            icon: 'i-lucide-image-off',
        });
    } finally {
        track(false);
    }
}

const [DefineBadge, Badge] = createReusableTemplate<{ box: string; glyph: string }>();
const [DefineCoverTools, CoverTools] = createReusableTemplate();
const [DefinePager, Pager] = createReusableTemplate<{ section: Extract<PublicSection, { type: 'gallery' | 'quotes' }> }>();
const imageAccept = screenshotTypes;
const [DefineItemTools, ItemTools] = createReusableTemplate<{ what: string; index: number; i: number }>();
</script>

<template>
    <DefinePager v-slot="{ section }">
        <div
            v-if="section.items.length > 1"
            class="mt-3 flex items-center justify-center gap-3 text-sm text-muted"
        >
            <UButton
                size="xs"
                color="neutral"
                variant="ghost"
                square
                icon="i-lucide-chevron-left"
                aria-label="Previous item"
                :disabled="!mounted || slide(section) === 0"
                @click="shown[section.id] = slide(section) - 1"
            />
            <span aria-live="polite">{{ slide(section) + 1 }} / {{ section.items.length }}</span>
            <UButton
                size="xs"
                color="neutral"
                variant="ghost"
                square
                icon="i-lucide-chevron-right"
                aria-label="Next item"
                :disabled="!mounted || slide(section) === section.items.length - 1"
                @click="shown[section.id] = slide(section) + 1"
            />
        </div>
    </DefinePager>
    <DefineBadge v-slot="{ box, glyph }">
        <TemplateIconPicker
            v-if="editing"
            :model-value="page.icon"
            label="Workspace icon"
            :initial="initial"
            :validate-upload="image => validateIconUpload(image, source?.icon)"
            @update:model-value="setIcon"
            @uploading="track"
        >
            <button
                type="button"
                class="group/badge relative flex shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-2xl bg-primary font-semibold text-inverted shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                :class="box"
                :style="accentStyle"
                aria-label="Change workspace icon"
            >
                <TemplateIcon :value="page.icon" :initial="initial" :class="glyph" />
                <span
                    class="absolute inset-0 flex items-center justify-center bg-black/45 text-white opacity-0 transition-opacity group-hover/badge:opacity-100 group-focus-visible/badge:opacity-100"
                >
                    <UIcon name="i-lucide-pen-line" class="size-5" />
                </span>
            </button>
        </TemplateIconPicker>
        <div
            v-else
            class="flex shrink-0 items-center justify-center overflow-hidden rounded-2xl bg-primary font-semibold text-inverted shadow-md"
            :class="box"
            :style="accentStyle"
            aria-hidden="true"
        >
            <TemplateIcon :value="page.icon" :initial="initial" :class="glyph" />
        </div>
    </DefineBadge>

    <DefineCoverTools>
        <div v-if="editing && source" class="absolute top-3 right-3 z-10 flex gap-2">
            <TemplateHeroControls v-model="source" />
            <UButton size="sm" color="neutral" icon="i-lucide-image-up" class="shadow-md" data-cover-upload @click="chooseImage({})">{{
                page.cover ? 'Change image' : 'Add header image'
            }}</UButton>
            <template v-if="page.cover">
                <UPopover :content="{ align: 'end' }">
                    <UButton
                        size="sm"
                        color="neutral"
                        icon="i-lucide-crosshair"
                        square
                        aria-label="Image position"
                        title="Image position"
                        class="shadow-md"
                    />
                    <template #content>
                        <div class="w-72 p-3">
                            <p class="text-sm font-semibold text-highlighted">Image position</p>
                            <p class="mt-0.5 text-xs text-muted">Drag or click to choose what stays visible.</p>
                            <button
                                type="button"
                                class="relative mt-2.5 block w-full cursor-crosshair touch-none overflow-hidden rounded-md select-none focus-visible:outline-2 focus-visible:outline-primary"
                                aria-label="Image position. Use the arrow keys to move it."
                                @pointerdown="pickFocus"
                                @pointermove="pickFocus"
                                @keydown="nudgeFocus"
                            >
                                <img v-bind="dimensions(page.cover)" :src="page.cover" alt="" class="pointer-events-none block w-full" draggable="false" />
                                <span
                                    class="absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-white/30 shadow-[0_0_0_1px_rgb(0_0_0/0.6),0_2px_6px_rgb(0_0_0/0.4)]"
                                    :style="{ left: focusPoint.x + '%', top: focusPoint.y + '%' }"
                                />
                            </button>
                        </div>
                    </template>
                </UPopover>
                <UButton
                    size="sm"
                    color="neutral"
                    icon="i-lucide-trash-2"
                    square
                    aria-label="Remove header image"
                    title="Remove header image"
                    class="shadow-md"
                    @click="removeCover"
                />
            </template>
        </div>
    </DefineCoverTools>

    <DefineItemTools v-slot="{ what, index, i }">
        <div
            v-if="editing"
            class="absolute top-1.5 right-1.5 flex template-touch-controls opacity-0 transition-opacity group-hover/item:opacity-100 group-focus-within/item:opacity-100 focus-within:opacity-100"
        >
            <UButton
                icon="i-lucide-grip-vertical"
                size="xs"
                color="neutral"
                variant="ghost"
                square
                draggable="true"
                class="cursor-grab"
                :aria-label="`Drag to reorder ${what}`"
                aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
                data-item-grip
                @keydown="nudge($event, index, i)"
                @dragstart="startDrag($event, index, i)"
                @dragend="endDrag"
            />
            <UButton
                icon="i-lucide-x"
                size="xs"
                color="neutral"
                variant="ghost"
                square
                :aria-label="`Remove ${what}`"
                @click="removeItem(index, i)"
            />
        </div>
    </DefineItemTools>

    <!-- The template's accent becomes the page's primary, so buttons, links and icons match it. -->
    <article
        ref="root" class="template-page @container w-full bg-default text-default"
        :data-font="page.font ?? 'modern'" :data-align="page.heroAlign" :data-hero-height="page.heroHeight"
        :data-page-theme="page.theme"
        :class="[page.theme === 'light' || page.theme === 'dark' ? page.theme : '', { 'template-landing-editing': editing }]"
        :style="pageStyle"
    >
        <input
            v-if="editing"
            ref="imageInput"
            type="file"
            :accept="imageAccept"
            class="hidden"
            aria-label="Choose image"
            @change="readImage"
        />
        <header class="hero-copy">
            <div
                v-if="spotlight"
                class="hero-spotlight relative isolate flex min-h-80 items-end overflow-hidden bg-primary text-white [--template-editable-color:#fff] @3xl:min-h-[30rem]"
                :style="heroFill"
                :data-has-cover="!!page.cover"
            >
                <img
                    v-if="page.cover"
                    v-bind="dimensions(page.cover)" :src="page.cover"
                    alt=""
                    class="absolute inset-0 -z-10 size-full object-cover"
                    :style="coverStyle"
                />
                <div v-if="!page.cover" class="absolute inset-0 -z-10" :class="page.backdrop === 'pattern' ? 'hero-pattern' : 'hero-fill-gradient'" />
                <div v-if="page.cover" class="absolute inset-0 -z-10" :class="page.overlay == null ? 'bg-linear-to-t from-black/75 via-black/20 to-transparent' : 'bg-black'" :style="page.overlay != null ? { opacity: page.overlay / 100 } : undefined" />
                <CoverTools />
                <div class="mx-auto w-full max-w-3xl px-5 py-8 @3xl:px-8 @3xl:py-14">
                    <Badge box="mb-4 size-14 text-xl" glyph="size-7" />
                    <p class="text-xs font-medium tracking-wide uppercase" :class="page.cover ? 'text-white/80' : undefined">Workspace template</p>
                    <TemplateEditableText
                        tag="h1"
                        class="mt-1 text-4xl font-semibold tracking-tight text-balance wrap-anywhere @3xl:text-5xl"
                        :value="page.title"
                        :editable="editing"
                        label="Page title"
                        placeholder="Workspace title"
                        :maxlength="100"
                        @update="setHero('title', $event)"
                    />
                    <p v-if="editing || page.byline" class="mt-2 text-sm wrap-anywhere" :class="page.cover ? 'text-white/85' : undefined">
                        Shared by
                        <TemplateEditableText
                            :value="page.byline"
                            :editable="editing"
                            label="Byline"
                            placeholder="your name"
                            :maxlength="100"
                            @update="setHero('byline', $event)"
                        />
                    </p>
                </div>
            </div>
            <template v-else>
                <div
                    v-if="!compact"
                    class="hero-cover relative h-36 overflow-hidden bg-primary @3xl:h-64"
                    :style="heroFill"
                >
                    <img
                        v-if="page.cover"
                        v-bind="dimensions(page.cover)" :src="page.cover"
                        alt=""
                        class="absolute inset-0 size-full object-cover"
                        :style="coverStyle"
                    />
                    <div v-if="page.cover && page.overlay" class="absolute inset-0 bg-black" :style="{ opacity: page.overlay / 100 }" />
                    <div v-if="!page.cover" class="absolute inset-0" :class="page.backdrop === 'pattern' ? 'hero-pattern' : 'bg-linear-to-br from-white/25 via-transparent to-black/25'" />
                    <CoverTools />
                </div>
                <div
                    class="hero-title relative mx-auto max-w-3xl px-5 @3xl:px-8"
                    :class="compact ? 'flex items-center gap-4 pt-10 @3xl:pt-16' : ''"
                >
                    <div v-if="editing && compact && source" class="absolute right-4 top-2"><TemplateHeroControls v-model="source" /></div>
                    <Badge
                        :box="compact ? 'size-14 text-xl' : '-mt-10 mb-5 size-20 text-3xl ring-4 ring-(--ui-bg)'"
                        :glyph="compact ? 'size-7' : 'size-10'"
                    />
                    <div class="min-w-0 flex-1">
                        <p v-if="!compact" class="text-xs font-medium tracking-wide text-muted uppercase">
                            Workspace template
                        </p>
                        <TemplateEditableText
                            tag="h1"
                            class="font-semibold tracking-tight text-balance text-highlighted wrap-anywhere"
                            :class="compact ? 'text-2xl @3xl:text-3xl' : 'mt-1 text-4xl @3xl:text-5xl'"
                            :value="page.title"
                            :editable="editing"
                            label="Page title"
                            placeholder="Workspace title"
                            :maxlength="100"
                            @update="setHero('title', $event)"
                        />
                        <p v-if="editing || page.byline" class="mt-1.5 text-sm text-muted wrap-anywhere">
                            Shared by
                            <TemplateEditableText
                                :value="page.byline"
                                :editable="editing"
                                label="Byline"
                                placeholder="your name"
                                :maxlength="100"
                                @update="setHero('byline', $event)"
                            />
                        </p>
                    </div>
                </div>
            </template>
        </header>

        <div class="hero-copy mx-auto max-w-3xl px-5 @3xl:px-8" :class="sections.length || editing || plugins?.length || pluginsPending ? '' : 'pb-16'">
            <TemplateEditableText
                v-if="editing || page.headline"
                tag="p"
                class="mt-6 text-xl leading-snug text-pretty text-toned @3xl:text-2xl"
                :value="page.headline"
                :editable="editing"
                label="Headline"
                placeholder="A one-line pitch for your workspace"
                :maxlength="180"
                @update="setHero('headline', $event)"
            />
            <TemplateParagraph
                v-if="editing || page.intro"
                :formatting="page.introFormatting"
                class="mt-3 leading-relaxed whitespace-pre-line text-muted"
                :value="page.intro"
                :editable="editing"
                label="Introduction"
                placeholder="Add an introduction (optional)"
                :maxlength="1200"
                @update="updateIntro"
            />
            <div ref="action" class="mt-8 flex max-w-sm flex-col gap-3">
                <!-- The preview looks live but does nothing; the editor lets the label be rewritten. -->
                <slot :button-style="primaryButtonStyle">
                    <UButton
                        block
                        size="xl"
                        :as="editing ? 'div' : undefined"
                        :class="{ 'cursor-text': editing }"
                        :style="[primaryButtonStyle, { '--template-editable-color': primaryButtonStyle?.color ?? onAccent ?? '#fff' }]"
                        @click="!preview && emit('use')"
                    >
                        <TemplateEditableText
                            :value="actionLabel"
                            :editable="editing"
                            label="Button text"
                            :placeholder="defaultAction"
                            :maxlength="40"
                            @update="setAction"
                        />
                    </UButton>
                    <p class="text-sm text-muted">
                        Already have an account?
                        <UButton color="neutral" variant="link" class="p-0 text-highlighted hover:underline" @click="!preview && emit('signIn')">Sign in</UButton>
                    </p>
                </slot>
                <UButton v-if="page.secondary && sections.some(({ s }) => s.id === page.secondary?.target)" as="a" :href="'#section-' + page.secondary.target" block size="xl" variant="outline" @click="jumpToSection">{{ page.secondary.label }}</UButton>
            </div>
        </div>

        <TemplatePluginNeeds v-if="plugins?.length" :items="plugins" :class="{ 'mb-16': !sections.length && !editing }" />
        <p
            v-else-if="pluginsPending"
            role="status"
            class="mx-auto mt-12 flex w-full max-w-3xl items-center gap-2 px-5 text-sm text-muted @3xl:px-8"
            :class="{ 'mb-16': !sections.length && !editing }"
        >
            <UIcon name="i-lucide-loader-circle" class="size-4 motion-safe:animate-spin" aria-hidden="true" />
            Loading plugin details…
        </p>

        <div v-if="sections.length || editing" class="flex flex-col gap-16 py-16 @3xl:gap-20 @3xl:py-20">
            <section
                v-for="{ s, index } in sections"
                :key="s.id"
                class="relative w-full"
                :style="s.type === 'cta' ? undefined : surfaceStyle(s.backgroundColor)"
                :class="[band(s), { 'group/section': editing, 'opacity-50': dragging && dragging.item === undefined && dragging.section === index }]"
                :id="preview ? undefined : 'section-' + s.id" tabindex="-1" :data-section-id="s.id" :data-layout="'layout' in s ? s.layout : undefined"
                :data-edit-section="editing ? s.id : undefined"
                :data-drop="markFor(index)"
                :aria-labelledby="s.heading ? 'template-section-' + s.id : undefined"
                @dragover="dragOver($event, index)"
                @drop="drop"
            >
                <div
                    v-if="editing && canInsert"
                    class="group/insert absolute inset-x-0 -top-8 z-10 flex h-10 -translate-y-1/2 items-center justify-center @3xl:-top-10"
                >
                    <UDropdownMenu :items="insertMenu(index)" :content="insertContent">
                        <UButton
                            size="xs"
                            color="neutral"
                            variant="outline"
                            icon="i-lucide-plus"
                            class="rounded-full bg-default template-touch-controls opacity-0 shadow-sm transition-opacity group-hover/insert:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                            :aria-label="`Add a section above ${sectionMeta[s.type].label}`"
                            >Add section</UButton
                        >
                    </UDropdownMenu>
                </div>
                <div class="relative mx-auto w-full max-w-3xl px-5 @3xl:px-8">
                    <template v-if="editing">
                        <!-- Hovering a section outlines it and shows its toolbar. -->
                        <div
                            class="pointer-events-none absolute -inset-y-4 inset-x-1 rounded-2xl border border-dashed border-transparent transition-colors group-focus-within/section:border-accented group-hover/section:border-accented"
                            aria-hidden="true"
                        />
                        <div
                            class="absolute top-0 right-4 z-20 flex -translate-y-[calc(50%+1rem)] items-center gap-0.5 rounded-lg border border-default bg-default p-0.5 text-default template-touch-controls opacity-0 shadow-sm transition-opacity group-focus-within/section:opacity-100 group-hover/section:opacity-100 @3xl:right-7"
                        >
                            <UButton
                                icon="i-lucide-grip-vertical"
                                size="xs"
                                color="neutral"
                                variant="ghost"
                                square
                                draggable="true"
                                class="cursor-grab"
                                :aria-label="`Drag to reorder ${sectionMeta[s.type].label} section`"
                                aria-keyshortcuts="ArrowUp ArrowDown"
                                data-section-grip
                                @keydown="nudge($event, index)"
                                @dragstart="startDrag($event, index)"
                                @dragend="endDrag"
                            />
                            <span class="flex items-center gap-1.5 pr-2 text-xs font-medium text-muted">
                                <UIcon :name="sectionMeta[s.type].icon" class="size-3.5" aria-hidden="true" />
                                {{ sectionMeta[s.type].label }}
                            </span>
                            <UDropdownMenu v-if="s.type in sectionLayouts" :items="layoutMenu(index, s)" :content="{ align: 'end' }">
                                <UButton size="xs" color="neutral" variant="ghost" square icon="i-lucide-layout-panel-left" :aria-label="sectionMeta[s.type].label + ' layout'" />
                            </UDropdownMenu>
                            <UPopover :content="{ align: 'end' }">
                                <UButton icon="i-lucide-paint-bucket" size="xs" color="neutral" variant="ghost" square
                                    :aria-label="sectionMeta[s.type].label + ' section background'" />
                                <template #content>
                                    <div class="grid w-60 gap-3 p-3">
                                        <USelect v-if="s.type !== 'cta'" :items="[...backgrounds]" aria-label="Background style"
                                            :model-value="s.backgroundColor ? 'custom' : s.background ?? 'plain'"
                                            @update:model-value="setBackground(index, $event)" />
                                        <TemplateColorField v-if="s.type === 'cta' || s.backgroundColor"
                                            label="Section background" :model-value="s.backgroundColor"
                                            :fallback="page.accent ?? '#4F46E5'" @update:model-value="setSectionColor(index, $event)" />
                                    </div>
                                </template>
                            </UPopover>
                            <UButton
                                icon="i-lucide-arrow-up"
                                size="xs"
                                color="neutral"
                                variant="ghost"
                                square
                                :disabled="index === 0"
                                :aria-label="`Move ${sectionMeta[s.type].label} section up`"
                                @click="shiftSection(index, -1)"
                            />
                            <UButton
                                icon="i-lucide-arrow-down"
                                size="xs"
                                color="neutral"
                                variant="ghost"
                                square
                                :disabled="index === page.sections.length - 1"
                                :aria-label="`Move ${sectionMeta[s.type].label} section down`"
                                @click="shiftSection(index, 1)"
                            />
                            <UButton size="xs" color="neutral" variant="ghost" square icon="i-lucide-copy" :disabled="!canInsert" :aria-label="'Duplicate ' + sectionMeta[s.type].label + ' section'" @click="duplicate(index)" />
                            <UButton
                                icon="i-lucide-trash-2"
                                size="xs"
                                color="neutral"
                                variant="ghost"
                                square
                                :aria-label="`Remove ${sectionMeta[s.type].label} section`"
                                @click="dropSection(index)"
                            />
                        </div>
                    </template>

                    <div
                        v-if="s.type === 'cta'"
                        class="rounded-2xl bg-primary px-6 py-10 text-center text-inverted @3xl:px-12 @3xl:py-14"
                        :style="[fillStyle(s.backgroundColor ?? page.accent), { '--template-editable-color': 'currentColor' }]"
                    >
                        <TemplateEditableText
                            :id="'template-section-' + s.id"
                            tag="h2"
                            class="text-2xl font-semibold tracking-tight text-balance @3xl:text-3xl"
                            :value="s.heading"
                            :editable="editing"
                            label="Call to action heading"
                            placeholder="Heading"
                            :maxlength="120"
                            @update="setHeading(index, $event)"
                        />
                        <TemplateParagraph
                            v-if="editing || s.body"
                            :formatting="s.formatting"
                            class="mx-auto mt-2 max-w-lg text-pretty opacity-85"
                            :value="s.body"
                            :editable="editing"
                            label="Call to action text"
                            placeholder="Add supporting text"
                            :maxlength="300"
                            @update="(value, marks) => setBody(index, value, marks)"
                        />
                        <component
                            :is="editing ? 'div' : 'button'"
                            :type="editing ? undefined : 'button'"
                            :disabled="editing ? undefined : actionDisabled"
                            class="mt-6 inline-flex h-11 items-center rounded-(--ui-radius,8px) bg-white px-6 text-base font-medium text-neutral-900 shadow-sm transition [--template-editable-color:#171717] hover:bg-white/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-60"
                            :style="buttonStyle"
                            @click="useFromSection"
                        >
                            <TemplateEditableText
                                :value="actionLabel"
                                :editable="editing"
                                label="Button text"
                                :placeholder="defaultAction"
                                :maxlength="40"
                                @update="setAction"
                            />
                        </component>
                    </div>
                    <template v-else>
                        <TemplateEditableText
                            v-if="s.type !== 'media' && (editing || s.heading)"
                            :id="'template-section-' + s.id"
                            tag="h2"
                            class="text-2xl font-semibold tracking-tight text-balance text-highlighted"
                            :value="s.heading"
                            :editable="editing"
                            label="Section heading"
                            placeholder="Add a heading (optional)"
                            :maxlength="90"
                            @update="setHeading(index, $event)"
                        />

                        <ul v-if="s.type === 'features'" class="feature-list mt-6 grid gap-3" :class="{ '@xl:grid-cols-2': !s.layout || s.layout === 'cards' }">
                            <li
                                v-for="(feature, i) in s.items"
                                :key="itemKey(index, i)"
                                :style="!s.layout || s.layout === 'cards' ? cardStyle : undefined"
                                class="template-card group/item relative flex gap-3 rounded-xl border border-default p-4"
                                data-edit-item
                                :data-drop="markFor(index, i)"
                                @dragover="dragOver($event, index, i)"
                            >
                                <TemplateIconPicker
                                    v-if="editing"
                                    :model-value="feature.icon"
                                    :fallback="categoryIcons[feature.category]"
                                    label="Highlight icon"
                                    :validate-upload="image => validateIconUpload(image, feature.icon)"
                                    @update:model-value="setItem(index, i, 'icon', $event)"
                                    @uploading="track"
                                >
                                    <button
                                        type="button"
                                        class="flex size-10 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-lg bg-primary/10 text-primary transition hover:bg-primary/20 focus-visible:outline-2 focus-visible:outline-primary"
                                        :aria-label="`Change icon for ${feature.title || 'this highlight'}`"
                                    >
                                        <TemplateIcon
                                            :value="feature.icon"
                                            :fallback="categoryIcons[feature.category]"
                                            class="size-5"
                                        />
                                    </button>
                                </TemplateIconPicker>
                                <span
                                    v-else
                                    class="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-primary/10 text-primary"
                                    aria-hidden="true"
                                >
                                    <TemplateIcon
                                        :value="feature.icon"
                                        :fallback="categoryIcons[feature.category]"
                                        class="size-5"
                                    />
                                </span>
                                <span class="min-w-0 flex-1" :class="{ 'pr-12': editing }">
                                    <TemplateEditableText
                                        class="template-feature-title block font-medium text-highlighted wrap-anywhere"
                                        data-item-title
                                        :value="feature.title"
                                        :editable="editing"
                                        label="Feature title"
                                        placeholder="Feature title"
                                        :maxlength="90"
                                        @update="setItem(index, i, 'title', $event)"
                                    />
                                    <TemplateEditableText
                                        v-if="editing || feature.description"
                                        class="mt-0.5 block text-sm leading-snug text-muted wrap-anywhere"
                                        :value="feature.description"
                                        :editable="editing"
                                        label="Feature description"
                                        placeholder="Add a description"
                                        :maxlength="220"
                                        @update="setItem(index, i, 'description', $event)"
                                    />
                                </span>
                                <ItemTools what="highlight" :index="index" :i="i" />
                            </li>
                            <li v-if="editing && canAdd(s)" class="flex">
                                <UDropdownMenu :items="highlightMenu(index)" :content="{ align: 'start' }">
                                    <UButton
                                        block
                                        color="neutral"
                                        variant="outline"
                                        icon="i-lucide-plus"
                                        class="min-h-18 rounded-xl border-dashed"
                                        >Add highlight</UButton
                                    >
                                </UDropdownMenu>
                            </li>
                        </ul>

                        <div
                            v-else-if="s.type === 'gallery'"
                            class="mt-6 grid gap-3"
                            :class="{ '@xl:grid-cols-2': (!s.layout || s.layout === 'side-by-side') && s.items.length + (editing && canAdd(s) ? 1 : 0) > 1 }"
                        >
                            <!-- Framed like the feature cards; with an odd count the first shot leads at full width. -->
                            <figure
                                v-for="(shot, i) in s.items"
                                v-show="s.layout !== 'spotlight' || i === slide(s)"
                                :key="itemKey(index, i)"
                                :style="cardStyle"
                                class="template-card group/item relative flex flex-col overflow-hidden rounded-xl border border-default"
                                :class="{
                                    '@xl:col-span-2': !s.layout && i === 0 && s.items.length % 2 === 1 && !(editing && canAdd(s)),
                                }"
                                data-edit-item
                                :data-drop="markFor(index, i)"
                                @dragover="dragOver($event, index, i)"
                            >
                                <div class="relative min-w-0 bg-primary/5 px-3 pt-3 @xl:px-4 @xl:pt-4">
                                    <img
                                        v-bind="dimensions(shot.image)" :src="shot.image"
                                        :alt="shot.caption || `Screenshot ${i + 1}`"
                                        class="block w-full rounded-t-lg shadow-[0_0_0_1px_var(--ui-border),0_8px_24px_-12px_rgb(0_0_0/0.25)]"
                                    />
                                    <div
                                        v-if="editing"
                                        class="absolute top-5 right-5 flex gap-1.5 template-touch-controls opacity-0 transition-opacity group-hover/item:opacity-100 group-focus-within/item:opacity-100"
                                    >
                                        <UButton
                                            size="xs"
                                            color="neutral"
                                            icon="i-lucide-grip-vertical"
                                            square
                                            draggable="true"
                                            class="cursor-grab shadow-md"
                                            :aria-label="`Drag to reorder screenshot ${i + 1}`"
                                            aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
                                            data-item-grip
                                            @keydown="nudge($event, index, i)"
                                            @dragstart="startDrag($event, index, i)"
                                            @dragend="endDrag"
                                        />
                                        <UButton
                                            size="xs"
                                            color="neutral"
                                            icon="i-lucide-image-up"
                                            class="shadow-md"
                                            data-screenshot-upload
                                            @click="chooseImage({ section: s.id, item: i })"
                                            >Replace</UButton
                                        >
                                        <UButton
                                            size="xs"
                                            color="neutral"
                                            icon="i-lucide-trash-2"
                                            square
                                            class="shadow-md"
                                            :aria-label="`Remove screenshot ${i + 1}`"
                                            @click="removeItem(index, i)"
                                        />
                                    </div>
                                </div>
                                <TemplateEditableText
                                    v-if="editing || shot.caption"
                                    tag="figcaption"
                                    class="border-t border-default px-4 py-3 text-sm leading-snug text-toned"
                                    :value="shot.caption"
                                    :editable="editing"
                                    label="Screenshot caption"
                                    placeholder="Add a caption"
                                    :maxlength="140"
                                    @update="setItem(index, i, 'caption', $event)"
                                />
                            </figure>
                            <Pager v-if="s.layout === 'spotlight'" :section="s" />
                            <button
                                v-if="editing && canAdd(s)"
                                type="button"
                                class="flex min-h-40 cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-accented text-sm font-medium text-muted transition hover:bg-elevated/60 hover:text-default focus-visible:outline-2 focus-visible:outline-primary"
                                @click="chooseImage({ section: s.id })"
                            >
                                <UIcon name="i-lucide-image-plus" class="mb-1 size-6" aria-hidden="true" />
                                Add screenshot
                                <span class="text-xs font-normal">Images, or an animated GIF up to 1 MB</span>
                            </button>
                        </div>

                        <ol v-else-if="s.type === 'steps'" class="mt-6 grid gap-6" :class="s.layout === 'timeline' ? 'step-timeline' : columns(s)">
                            <li
                                v-for="(item, i) in s.items"
                                :key="itemKey(index, i)"
                                class="group/item relative"
                                :class="{ 'pr-12': editing }"
                                data-edit-item
                                :data-drop="markFor(index, i)"
                                @dragover="dragOver($event, index, i)"
                            >
                                <span
                                    class="flex size-8 items-center justify-center rounded-full bg-primary text-sm font-semibold text-inverted"
                                    :style="accentStyle"
                                    aria-hidden="true"
                                    >{{ i + 1 }}</span
                                >
                                <TemplateEditableText
                                    tag="h3"
                                    class="mt-3 font-medium text-highlighted wrap-anywhere"
                                    data-item-title
                                    :value="item.title"
                                    :editable="editing"
                                    label="Step title"
                                    placeholder="Step title"
                                    :maxlength="90"
                                    @update="setItem(index, i, 'title', $event)"
                                />
                                <TemplateEditableText
                                    v-if="editing || item.description"
                                    tag="p"
                                    class="mt-1 text-sm leading-relaxed text-muted wrap-anywhere"
                                    :value="item.description"
                                    :editable="editing"
                                    label="Step description"
                                    placeholder="Add a description"
                                    :maxlength="220"
                                    @update="setItem(index, i, 'description', $event)"
                                />
                                <ItemTools what="step" :index="index" :i="i" />
                            </li>
                            <li v-if="editing && canAdd(s)">
                                <UButton
                                    color="neutral"
                                    variant="outline"
                                    icon="i-lucide-plus"
                                    class="border-dashed"
                                    @click="addItem(index)"
                                    >Add step</UButton
                                >
                            </li>
                        </ol>

                        <div v-else-if="s.type === 'quotes'" class="mt-6 grid gap-4" :class="s.layout === 'single' ? 'single-quote' : columns(s)">
                            <figure
                                v-show="s.layout !== 'single' || i === slide(s)"
                                v-for="(item, i) in s.items"
                                :key="itemKey(index, i)"
                                :style="cardStyle"
                                class="template-card group/item relative flex flex-col rounded-xl border border-default p-5"
                                data-edit-item
                                :data-drop="markFor(index, i)"
                                @dragover="dragOver($event, index, i)"
                            >
                                <UIcon name="i-lucide-quote" class="size-5 text-primary" aria-hidden="true" />
                                <blockquote class="mt-3 flex-1 leading-relaxed text-pretty text-highlighted">
                                    <TemplateEditableText
                                        tag="p"
                                        class="wrap-anywhere"
                                        data-item-title
                                        :value="item.quote"
                                        :editable="editing"
                                        label="Testimonial"
                                        placeholder="What they said about it"
                                        :maxlength="400"
                                        multiline
                                        @update="setItem(index, i, 'quote', $event)"
                                    />
                                </blockquote>
                                <figcaption class="mt-4 text-sm">
                                    <TemplateEditableText
                                        class="block font-medium text-highlighted wrap-anywhere"
                                        :value="item.name"
                                        :editable="editing"
                                        label="Name"
                                        placeholder="Name"
                                        :maxlength="80"
                                        @update="setItem(index, i, 'name', $event)"
                                    />
                                    <TemplateEditableText
                                        v-if="editing || item.role"
                                        class="block text-muted wrap-anywhere"
                                        :value="item.role"
                                        :editable="editing"
                                        label="Role"
                                        placeholder="Role (optional)"
                                        :maxlength="80"
                                        @update="setItem(index, i, 'role', $event)"
                                    />
                                </figcaption>
                                <ItemTools what="testimonial" :index="index" :i="i" />
                            </figure>
                            <button
                                v-if="editing && canAdd(s)"
                                type="button"
                                class="flex min-h-32 cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-accented text-sm font-medium text-muted transition hover:bg-elevated/60 hover:text-default focus-visible:outline-2 focus-visible:outline-primary"
                                @click="addItem(index)"
                            >
                                <UIcon name="i-lucide-plus" class="size-4" aria-hidden="true" />
                                Add testimonial
                            </button>
                            <Pager v-if="s.layout === 'single'" :section="s" />
                        </div>

                        <div v-else-if="s.type === 'media'" class="grid items-center gap-6 @2xl:grid-cols-2">
                            <figure class="relative min-w-0" :class="{ '@2xl:order-last': s.layout === 'right' }">
                                <img v-if="s.image" v-bind="dimensions(s.image)" :src="s.image" :alt="s.alt" loading="lazy" class="w-full rounded-xl" />
                                <UButton
                                    v-if="editing"
                                    data-media-upload
                                    color="neutral"
                                    :variant="s.image ? 'solid' : 'outline'"
                                    icon="i-lucide-image-up"
                                    :class="s.image ? 'absolute top-2 right-2' : 'min-h-36 w-full justify-center border-dashed'"
                                    @click="chooseImage({ section: s.id })"
                                    >{{ s.image ? 'Replace image' : 'Add image or GIF' }}</UButton
                                >
                                <UInput
                                    v-if="editing && s.image"
                                    :model-value="s.alt"
                                    placeholder="Image description"
                                    aria-label="Image description"
                                    :maxlength="180"
                                    class="mt-2 w-full"
                                    @update:model-value="setSectionText(index, 'alt', $event)"
                                />
                            </figure>
                            <div class="min-w-0">
                                <TemplateEditableText
                                    v-if="editing || s.heading"
                                    :id="'template-section-' + s.id"
                                    tag="h2"
                                    class="text-2xl font-semibold tracking-tight text-highlighted"
                                    :value="s.heading"
                                    :editable="editing"
                                    label="Section heading"
                                    placeholder="Add a heading"
                                    :maxlength="90"
                                    @update="setHeading(index, $event)"
                                />
                                <TemplateParagraph
                                    v-if="editing || s.body"
                                    class="mt-3 leading-relaxed text-muted"
                                    :value="s.body"
                                    :formatting="s.formatting"
                                    :editable="editing"
                                    label="Section text"
                                    placeholder="Write a paragraph"
                                    :maxlength="2000"
                                    @update="(value, marks) => setBody(index, value, marks)"
                                />
                            </div>
                        </div>
                        <div
                            v-else-if="s.type === 'chat'"
                            :style="cardStyle"
                            class="mt-6 flex flex-col items-start gap-5 rounded-xl border border-default bg-default p-5 @xl:p-7"
                        >
                            <UDropdownMenu
                                v-if="editing && prompts?.length"
                                :items="
                                    prompts.map((p) => ({
                                        label: p.label,
                                        onSelect: () => setSectionText(index, 'question', p.description.slice(0, 2000)),
                                    }))
                                "
                            >
                                <UButton size="xs" variant="ghost" color="neutral" icon="i-lucide-message-square-plus"
                                    >Use saved prompt</UButton
                                >
                            </UDropdownMenu>
                            <div class="cm-user max-w-[85%] self-end rounded-2xl bg-elevated px-4 py-2.5">
                                <span class="sr-only">User</span>
                                <TemplateEditableText
                                    class="block whitespace-pre-wrap wrap-anywhere"
                                    :editable="editing"
                                    :value="s.question"
                                    label="Example question"
                                    placeholder="Ask a question"
                                    :maxlength="2000"
                                    multiline
                                    @update="setSectionText(index, 'question', $event)"
                                />
                            </div>
                            <div class="cm-assistant flex w-full items-start gap-3">
                                <UIcon name="i-lucide-sparkles" class="mt-1 size-4 shrink-0 text-primary" aria-hidden="true" />
                                <span class="sr-only">Assistant</span>
                                <TemplateEditableText
                                    class="block min-w-0 whitespace-pre-wrap wrap-anywhere"
                                    :editable="editing"
                                    :value="s.answer"
                                    label="Example answer"
                                    placeholder="Write a sample answer"
                                    :maxlength="3000"
                                    multiline
                                    @update="setSectionText(index, 'answer', $event)"
                                />
                            </div>
                        </div>
                        <TemplateParagraph
                            v-else-if="s.type === 'text'"
                            :formatting="s.formatting"
                            class="mt-3 leading-relaxed whitespace-pre-line text-muted"
                            :value="s.body"
                            :editable="editing"
                            label="Section text"
                            placeholder="Write a paragraph"
                            :maxlength="2000"
                            @update="(value, marks) => setBody(index, value, marks)"
                        />

                        <template v-else-if="s.type === 'faq'">
                            <!-- Questions stay open while editing so answers can be written in place. -->
                            <div v-if="editing" class="mt-4 divide-y divide-default border-y border-default">
                                <div
                                    v-for="(item, i) in s.items"
                                    :key="itemKey(index, i)"
                                    class="group/item relative py-4 pr-14"
                                    data-edit-item
                                    :data-drop="markFor(index, i)"
                                    @dragover="dragOver($event, index, i)"
                                >
                                    <TemplateEditableText
                                        tag="p"
                                        class="font-medium text-highlighted wrap-anywhere"
                                        data-item-title
                                        :value="item.question"
                                        editable
                                        label="Question"
                                        placeholder="Question"
                                        :maxlength="160"
                                        @update="setItem(index, i, 'question', $event)"
                                    />
                                    <TemplateEditableText
                                        tag="p"
                                        class="mt-2 text-sm leading-relaxed whitespace-pre-line text-muted wrap-anywhere"
                                        :value="item.answer"
                                        editable
                                        label="Answer"
                                        placeholder="Answer"
                                        :maxlength="600"
                                        multiline
                                        @update="setItem(index, i, 'answer', $event)"
                                    />
                                    <ItemTools what="question" :index="index" :i="i" />
                                </div>
                            </div>
                            <div v-else class="mt-4 divide-y divide-default border-y border-default">
                                <details v-for="(item, i) in s.items" :key="i" class="or3-details group">
                                    <summary
                                        class="flex cursor-pointer list-none items-center justify-between gap-4 py-4 font-medium text-highlighted [&::-webkit-details-marker]:hidden"
                                    >
                                        <span class="wrap-anywhere">{{ item.question }}</span>
                                        <UIcon
                                            name="i-lucide-chevron-down"
                                            class="size-4 shrink-0 text-muted transition-transform duration-200 group-open:rotate-180"
                                            aria-hidden="true"
                                        />
                                    </summary>
                                    <p class="pb-4 text-sm leading-relaxed whitespace-pre-line text-muted wrap-anywhere">
                                        {{ item.answer }}
                                    </p>
                                </details>
                            </div>
                            <UButton
                                v-if="editing && canAdd(s)"
                                color="neutral"
                                variant="outline"
                                icon="i-lucide-plus"
                                class="mt-4 border-dashed"
                                @click="addItem(index)"
                                >Add question</UButton
                            >
                        </template>
                    </template>
                </div>
            </section>

            <div v-if="editing" class="mx-auto w-full max-w-3xl px-5 @3xl:px-8">
                <UDropdownMenu v-if="canInsert" :items="insertMenu(page.sections.length)" :content="insertContent">
                    <UButton
                        block
                        size="lg"
                        color="neutral"
                        variant="outline"
                        icon="i-lucide-plus"
                        class="border-dashed"
                        >Add a section</UButton
                    >
                </UDropdownMenu>
                <p v-else class="text-center text-sm text-muted">All {{ maxSections }} sections are in use.</p>
            </div>
        </div>

        <footer class="flex items-center justify-center gap-2 border-t border-default px-5 py-4 text-xs text-muted">
            Made with
            <img :src="defaultLogo" alt="or3.chat" class="h-4 w-auto" />
        </footer>
    </article>
</template>

<style scoped>
/* Inherit the hero foreground until the publisher chooses a heading colour. */
.hero-title h1, section h2.text-highlighted, section h3.text-highlighted, .template-feature-title {
    color: var(--template-heading, var(--ui-text-highlighted));
}
.hero-spotlight h1 { color: var(--template-heading, inherit); }
.hero-spotlight[data-has-cover="false"] h1 { color: inherit; }
/* Page typefaces are served from bundled application assets. */
@font-face {
    font-family: 'Template Editorial';
    src: url('katex/dist/fonts/KaTeX_Main-Bold.woff2') format('woff2');
    font-weight: 600 800;
    font-display: swap;
}
.template-page[data-font] {
    --app-font-sans-current: 'IBM Plex Sans', sans-serif;
    --app-font-heading-current: var(--app-font-sans-current);
    font-family: var(--app-font-sans-current);
}
.template-page[data-font="editorial"] { --app-font-heading-current: 'Template Editorial', serif; }
.template-page[data-font="friendly"] { --app-font-heading-current: 'OR3 Lock Hand', 'IBM Plex Sans', sans-serif; }
.single-quote blockquote { font-family: var(--app-font-heading-current); }
[data-page-theme="dark"] { color-scheme: dark; }
[data-page-theme="light"] { color-scheme: light; }
[data-page-theme="dark"], [data-page-theme="light"] {
    --ui-text-highlighted: var(--md-on-surface);
    --ui-text-toned: color-mix(in oklab, var(--md-on-surface), transparent 20%);
}
@media (hover: none) {
    .template-touch-controls { opacity: 1; }
}
[data-align="center"] .hero-copy { text-align: center; }
[data-align="center"] .hero-copy :is(.rounded-2xl.bg-primary, .max-w-sm) { margin-inline: auto; }
[data-align="center"] .hero-title.flex { flex-direction: column; }
[data-hero-height="short"] .hero-cover { height: clamp(6rem, 16cqw, 10rem); }
[data-hero-height="tall"] .hero-cover { height: clamp(16rem, 40cqw, 32rem); }
[data-hero-height="short"] .hero-spotlight { min-height: clamp(14rem, 28cqw, 22rem); }
[data-hero-height="tall"] .hero-spotlight { min-height: clamp(26rem, 60cqw, 46rem); }
[data-hero-height="short"] .hero-title.flex { padding-block-start: 2rem; }
[data-hero-height="tall"] .hero-title.flex { padding-block-start: 7rem; }
.hero-fill-gradient { background-image: linear-gradient(to top, var(--template-hero-pattern), transparent); }
.hero-pattern { background-image: repeating-linear-gradient(135deg, transparent 0 14px, var(--template-hero-pattern, rgb(255 255 255 / .14)) 14px 16px); }
[data-layout="list"] .feature-list { gap: 0; }
[data-layout="list"] .template-card, [data-layout="alternating"] .template-card {
    background: transparent; border: 0; border-bottom: 1px solid var(--ui-border); border-radius: 0; align-items: center;
}
[data-layout="list"] .template-card { padding: .65rem 0; }
[data-layout="alternating"] .template-card { padding: 1.5rem .5rem; gap: 1.5rem; }
[data-layout="alternating"] .template-card > :first-child { width: 3.75rem; height: 3.75rem; }
.step-timeline li[data-edit-item] { padding-inline-start: 3rem; }
.step-timeline li[data-edit-item] > span:first-child { position: absolute; inset: 0 auto auto 0; }
.step-timeline li[data-edit-item]::before { content: ''; position: absolute; inset: 2.25rem auto -1.25rem 1rem; border-left: 1px solid var(--ui-border); }
.step-timeline li[data-edit-item]:not(:has(~ li[data-edit-item]))::before { display: none; }
.step-timeline h3 { margin-top: 0; }
.single-quote blockquote { font-size: clamp(1.4rem, 3cqw, 2.1rem); }
.single-quote figure { padding: clamp(1.5rem, 4cqw, 3rem); }
@container (min-width: 38rem) {
    [data-layout="alternating"] .template-card:nth-child(even) { flex-direction: row-reverse; text-align: end; }
    [data-layout="spotlight"] figure { flex-direction: row; align-items: center; }
    [data-layout="spotlight"] figure > div { flex: 2; padding: .75rem; }
    [data-layout="spotlight"] figcaption { flex: 1; border: 0; }
}

/* Cards are lightly shaded on the page and white on tinted or accent bands. */
.template-card {
    background: color-mix(in oklab, var(--ui-bg-elevated) 40%, transparent);
}
.template-band .template-card {
    background: var(--ui-bg);
}
/* Where a dragged section or item will land. */
[data-drop]::after {
    position: absolute;
    z-index: 30;
    border-radius: 2px;
    background: var(--ui-primary);
    content: '';
    pointer-events: none;
}
section[data-drop]::after {
    left: 50%;
    width: min(46rem, calc(100% - 2.5rem));
    height: 3px;
    transform: translateX(-50%);
}
section[data-drop^='before']::after {
    top: -2rem;
}
section[data-drop^='after']::after {
    bottom: -2rem;
}
[data-edit-item][data-drop$='-y']::after {
    inset-inline: 0;
    height: 3px;
}
[data-edit-item][data-drop$='-x']::after {
    inset-block: 0;
    width: 3px;
}
[data-edit-item][data-drop='before-y']::after {
    top: -7px;
}
[data-edit-item][data-drop='after-y']::after {
    bottom: -7px;
}
[data-edit-item][data-drop='before-x']::after {
    left: -8px;
}
[data-edit-item][data-drop='after-x']::after {
    right: -8px;
}
</style>
