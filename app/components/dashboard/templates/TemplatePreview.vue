<script setup lang="ts">
import { useResizeObserver } from '@vueuse/core';
import { DialogTitle } from 'reka-ui';
import type { TemplatePluginList } from '~~/shared/shop/view';
import type { Choice, PublicTemplatePage, TemplatePage } from '~~/shared/workspace-templates/schema';
import TemplateAccentPicker from './TemplateAccentPicker.vue';
import TemplateLanding from './TemplateLanding.vue';

defineProps<{
    page: PublicTemplatePage;
    available: Array<Choice & { key: string }>;
    prompts: Choice[];
    plugins: TemplatePluginList['items'];
    busy: boolean;
    canPublish: boolean;
    itemToReveal?: { section: string; index: number };
    published: boolean;
    hideUnpublish?: boolean;
    themeColor?: string;
    themeName?: string;
    canUndo: boolean;
    canRedo: boolean;
}>();
const emit = defineEmits<{ publish: []; unpublish: []; copyLink: []; uploading: [busy: boolean]; undo: []; redo: [] }>();
const open = defineModel<boolean>('open', { required: true });
const layout = defineModel<'classic' | 'spotlight' | 'compact'>('layout', { required: true });
const source = defineModel<TemplatePage>('source', { required: true });
const mode = defineModel<'edit' | 'preview'>('mode', { required: true });

const widths = { desktop: 1280, mobile: 390 };
const zoomSteps = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5];
// Phones start on the mobile layout; a scaled-down desktop page is too small to edit there.
const device = ref<keyof typeof widths>(
    import.meta.client && window.matchMedia('(max-width: 767px)').matches ? 'mobile' : 'desktop',
);
// Width keeps the page readable for editing; page shows all of it at once.
const fit = ref<'width' | 'page' | 'none'>('width');
const zoom = ref(1);
const viewport = ref<HTMLElement>();
const frame = ref<HTMLElement>();
const view = ref({ width: 0, height: 0 });
const contentHeight = ref(0);
useResizeObserver(viewport, ([entry]) => {
    view.value = { width: entry!.contentRect.width, height: entry!.contentRect.height };
    // Zoom is hidden on phones, so a narrow window always fits the page to its width.
    if (view.value.width < 640) fit.value = 'width';
});
useResizeObserver(frame, () => {
    contentHeight.value = frame.value?.offsetHeight ?? 0;
});

const gutter = computed(() => (view.value.width < 600 ? 24 : 48));
// Fitting never enlarges past 100%.
const widthScale = computed(() =>
    view.value.width ? Math.min(1, (view.value.width - gutter.value) / widths[device.value]) : 1,
);
const pageScale = computed(() =>
    contentHeight.value ? Math.min(widthScale.value, (view.value.height - gutter.value) / contentHeight.value) : 1,
);
const scale = computed(() =>
    fit.value === 'width' ? widthScale.value : fit.value === 'page' ? pageScale.value : zoom.value,
);
function step(by: -1 | 1) {
    const current = scale.value;
    const next =
        by > 0 ? zoomSteps.find((z) => z > current + 0.001) : [...zoomSteps].reverse().find((z) => z < current - 0.001);
    if (next === undefined) return;
    zoom.value = next;
    fit.value = 'none';
}
function onKey(event: KeyboardEvent) {
    if (!(event.metaKey || event.ctrlKey)) return;
    const typing = event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]');
    // Inside a field the browser undoes typing; elsewhere undo covers the whole page.
    if (event.key.toLowerCase() === 'z' && !typing) {
        if (event.shiftKey) emit('redo');
        else emit('undo');
    }
    else if (event.key === '=' || event.key === '+') step(1);
    else if (event.key === '-') step(-1);
    else if (event.key === '0') fit.value = 'width';
    else return;
    event.preventDefault();
}
const percent = computed(() => Math.round(scale.value * 100));
const zoomItems = computed(() => [
    [
        {
            label: 'Zoom in',
            icon: 'i-lucide-zoom-in',
            kbds: ['meta', '='],
            disabled: scale.value >= zoomSteps.at(-1)! - 0.001,
            // The menu stays open so zooming can be repeated.
            onSelect: (event: Event) => {
                event.preventDefault();
                step(1);
            },
        },
        {
            label: 'Zoom out',
            icon: 'i-lucide-zoom-out',
            kbds: ['meta', '-'],
            disabled: scale.value <= zoomSteps[0]! + 0.001,
            onSelect: (event: Event) => {
                event.preventDefault();
                step(-1);
            },
        },
    ],
    [
        {
            label: 'Fit to width',
            type: 'checkbox' as const,
            kbds: ['meta', '0'],
            checked: fit.value === 'width',
            onUpdateChecked: () => {
                fit.value = 'width';
            },
        },
        {
            label: 'Fit whole page',
            type: 'checkbox' as const,
            checked: fit.value === 'page',
            onUpdateChecked: () => {
                fit.value = 'page';
            },
        },
        {
            label: 'Actual size',
            type: 'checkbox' as const,
            checked: fit.value === 'none' && zoom.value === 1,
            onUpdateChecked: () => {
                zoom.value = 1;
                fit.value = 'none';
            },
        },
    ],
]);
const layoutOptions = [
    { label: 'Banner', value: 'classic', description: 'Image strip with your icon below' },
    { label: 'Full image', value: 'spotlight', description: 'Title over a large image' },
    { label: 'Simple', value: 'compact', description: 'Icon and title, no image' },
] satisfies Array<{ label: string; value: typeof layout.value; description: string }>;
const themeOptions = [{label:'Follow visitor',value:'auto'},{label:'Light',value:'light'},{label:'Dark',value:'dark'}] satisfies Array<{ label: string; value: NonNullable<TemplatePage['theme']> }>;
const fontOptions = [{label:'Modern',value:'modern'},{label:'Editorial',value:'editorial'},{label:'Friendly',value:'friendly'}] satisfies Array<{ label: string; value: NonNullable<TemplatePage['font']> }>;
</script>

<template>
    <UModal
        v-model:open="open"
        fullscreen
        title="Edit page"
        :ui="{
            content: 'template-preview rounded-none',
            header: 'block min-h-0 p-0 sm:p-0',
            body: 'flex min-h-0 flex-1 p-0 sm:p-0',
        }"
        @keydown="onKey"
    >
        <!-- One bar from 1024px; below that, page settings drop to a second row. -->
        <template #header>
            <div class="flex flex-wrap items-center gap-x-1.5 gap-y-2 px-3 pt-2 pb-2 sm:gap-x-2 sm:px-4 lg:flex-nowrap">
                <UButton
                    size="sm"
                    color="neutral"
                    variant="ghost"
                    square
                    icon="i-lucide-x"
                    aria-label="Close editor"
                    class="order-1"
                    @click="open = false"
                />
                <DialogTitle class="order-2 sr-only text-base font-semibold text-highlighted sm:not-sr-only sm:me-1">
                    Edit page
                </DialogTitle>
                <UTabs
                    v-model="mode"
                    :content="false"
                    size="xs"
                    :items="[
                        { label: 'Edit', value: 'edit', icon: 'i-lucide-pen-line' },
                        { label: 'Preview', value: 'preview', icon: 'i-lucide-eye' },
                    ]"
                    :ui="{ leadingIcon: 'hidden sm:inline-flex' }"
                    aria-label="Editor mode"
                    class="order-3 w-auto"
                />
                <div
                    class="order-5 -mx-3 flex min-w-0 basis-[calc(100%+1.5rem)] items-center gap-1 border-t border-default px-3 pt-2 sm:-mx-4 sm:basis-[calc(100%+2rem)] sm:px-4 lg:order-4 lg:mx-0 lg:basis-auto lg:flex-1 lg:justify-center lg:border-0 lg:px-0 lg:pt-0"
                    role="toolbar"
                    aria-label="Page settings"
                >
                    <USelect
                        v-model="layout"
                        :items="layoutOptions"
                        size="xs"
                        variant="ghost"
                        icon="i-lucide-panels-top-left"
                        aria-label="Header style"
                        class="w-auto border-transparent hover:border-transparent dark:border-transparent dark:hover:border-transparent"
                        :content="{ align: 'start' }"
                        :ui="{ content: 'min-w-64' }"
                    >
                        <!-- Phones drop the word "header"; the icon and menu still say what it is. -->
                        <template #default="{ item }">
                            <span class="truncate">
                                {{ item?.label }}<span class="hidden sm:inline"> header</span>
                            </span>
                        </template>
                        <!-- A tiny sketch of each header, so the names need no explaining. -->
                        <template #item-leading="{ item }">
                            <svg viewBox="0 0 32 22" class="h-[22px] w-8 shrink-0 rounded-[3px] text-primary ring-1 ring-(--ui-border-accented)" aria-hidden="true" fill="currentColor">
                                <template v-if="item.value === 'classic'">
                                    <rect width="32" height="9" opacity=".3" />
                                    <circle cx="7" cy="9" r="3.5" />
                                    <rect x="4" y="15" width="18" height="2" rx="1" opacity=".8" />
                                    <rect x="4" y="18.5" width="12" height="1.5" rx=".75" opacity=".4" />
                                </template>
                                <template v-else-if="item.value === 'spotlight'">
                                    <rect width="32" height="22" opacity=".3" />
                                    <rect x="3" y="12" width="18" height="2.5" rx="1" />
                                    <rect x="3" y="16.5" width="12" height="1.5" rx=".75" opacity=".6" />
                                </template>
                                <template v-else>
                                    <rect x="3" y="4" width="7" height="7" rx="2" />
                                    <rect x="13" y="5" width="15" height="2" rx="1" opacity=".8" />
                                    <rect x="13" y="8.5" width="10" height="1.5" rx=".75" opacity=".4" />
                                    <rect x="3" y="15" width="22" height="1.5" rx=".75" opacity=".4" />
                                    <rect x="3" y="18" width="16" height="1.5" rx=".75" opacity=".4" />
                                </template>
                            </svg>
                        </template>
                    </USelect>
                    <USeparator orientation="vertical" class="mx-1 hidden h-4 sm:block" />
                    <div class="flex" role="group" aria-label="Preview device">
                        <UButton
                            v-for="option in ([
                                ['desktop', 'Desktop', 'i-lucide-monitor'],
                                ['mobile', 'Mobile', 'i-lucide-smartphone'],
                            ] as const)"
                            :key="option[0]"
                            size="xs"
                            color="neutral"
                            :variant="device === option[0] ? 'soft' : 'ghost'"
                            square
                            :icon="option[2]"
                            :aria-label="option[1]"
                            :title="option[1]"
                            :aria-pressed="device === option[0]"
                            @click="device = option[0]"
                        />
                    </div>
                    <USeparator orientation="vertical" class="mx-1 hidden h-4 sm:block" />
                    <TemplateAccentPicker v-model="source" :theme-color="themeColor" :theme-name="themeName" />
                    <UPopover :content="{ align: 'center' }">
                        <UButton
                            size="xs"
                            color="neutral"
                            variant="ghost"
                            icon="i-lucide-type"
                            aria-label="Page style"
                            title="Page style"
                        />
                        <template #content>
                            <div class="grid w-56 gap-3 p-4">
                                <UFormField label="Page theme">
                                    <USelect
                                        :model-value="source.theme ?? 'auto'"
                                        :items="themeOptions"
                                        class="w-full"
                                        @update:model-value="source.theme = $event"
                                    />
                                </UFormField>
                                <UFormField label="Font preset">
                                    <USelect
                                        :model-value="source.font ?? 'modern'"
                                        :items="fontOptions"
                                        class="w-full"
                                        @update:model-value="source.font = $event"
                                    />
                                </UFormField>
                            </div>
                        </template>
                    </UPopover>
                    <USeparator orientation="vertical" class="mx-1 hidden h-4 lg:block" />
                    <!-- Phones always fit the page to their width. -->
                    <UDropdownMenu :items="zoomItems" :content="{ align: 'end' }">
                        <UButton
                            size="xs"
                            color="neutral"
                            variant="ghost"
                            trailing-icon="i-lucide-chevron-down"
                            :aria-label="`Zoom, ${percent}%`"
                            class="ms-auto hidden tabular-nums sm:inline-flex lg:ms-0"
                            >{{ percent }}%</UButton
                        >
                    </UDropdownMenu>
                </div>
                <div class="order-4 ms-auto flex shrink-0 items-center gap-0.5 lg:order-5 lg:ms-0">
                    <slot name="publish-issues" />
                    <UButton
                        size="sm"
                        color="neutral"
                        variant="ghost"
                        square
                        icon="i-lucide-undo-2"
                        aria-label="Undo"
                        title="Undo"
                        :disabled="!canUndo"
                        @click="emit('undo')"
                    />
                    <UButton
                        size="sm"
                        color="neutral"
                        variant="ghost"
                        square
                        icon="i-lucide-redo-2"
                        aria-label="Redo"
                        title="Redo"
                        class="max-[379px]:hidden"
                        :disabled="!canRedo"
                        @click="emit('redo')"
                    />
                    <UButton
                        v-if="published"
                        size="sm"
                        color="neutral"
                        variant="ghost"
                        icon="i-lucide-copy"
                        aria-label="Copy link"
                        title="Copy link"
                        @click="emit('copyLink')"
                    >
                        <span class="hidden md:inline">Copy link</span>
                    </UButton>
                    <UButton
                        v-if="published && !hideUnpublish"
                        size="sm"
                        color="error"
                        variant="ghost"
                        icon="i-lucide-link-2-off"
                        aria-label="Unpublish"
                        title="Unpublish"
                        :disabled="busy"
                        @click="emit('unpublish')"
                    >
                        <span class="hidden md:inline">Unpublish</span>
                    </UButton>
                    <UButton
                        size="sm"
                        class="ms-1.5"
                        :loading="busy"
                        :disabled="!canPublish"
                        @click="emit('publish')"
                    >
                        <template v-if="published">Update<span class="hidden sm:inline"> page</span></template>
                        <template v-else>Publish</template>
                    </UButton>
                </div>
            </div>
        </template>
        <template #body>
            <div class="relative flex min-h-0 min-w-0 flex-1">
                <div ref="viewport" class="min-h-0 flex-1 overflow-auto scroll-smooth bg-muted">
                    <div class="flex min-h-full min-w-full p-3 sm:p-6">
                        <div
                            class="m-auto shrink-0"
                            :style="{
                                width: widths[device] * scale + 'px',
                                height: contentHeight * scale + 'px',
                            }"
                        >
                            <div
                                ref="frame"
                                class="origin-top-left overflow-hidden rounded-xl shadow-xl ring-1 ring-(--ui-border)"
                                :style="{ width: widths[device] + 'px', transform: `scale(${scale})` }"
                            >
                                <TemplateLanding
                                    v-model:source="source"
                                    :page="page"
                                    :available="available"
                                    :prompts="prompts"
                                    :plugins="plugins"
                                    :item-to-reveal="itemToReveal"
                                    :editable="mode === 'edit'"
                                    preview
                                    @uploading="emit('uploading', $event)"
                                />
                            </div>
                        </div>
                    </div>
                </div>
                <div v-if="$slots.status" class="pointer-events-none absolute bottom-3 left-3 sm:bottom-4 sm:left-4">
                    <div class="pointer-events-auto rounded-lg border border-default bg-default/95 px-2.5 py-1.5 shadow-sm backdrop-blur">
                        <slot name="status" />
                    </div>
                </div>
            </div>
        </template>
    </UModal>
</template>
