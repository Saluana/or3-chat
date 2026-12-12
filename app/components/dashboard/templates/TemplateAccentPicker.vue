<script setup lang="ts">
import type { TemplatePage } from '~~/shared/workspace-templates/schema';
import { NEUTRAL_SURFACES } from '~/theme/_shared/neutral-theme';
import { contrastRatio, contrastingTextColor } from '~/utils/theme-colors';
import { hasSectionContent } from '~~/shared/workspace-templates/schema';
import TemplateColorField from './TemplateColorField.vue';
const props = defineProps<{ themeColor?: string; themeName?: string }>();
const source = defineModel<TemplatePage>({ required: true });
const mode = useColorMode();
const colorOptions = [
    { label: 'Accent', value: 'accent' },
    { label: 'Page background', value: 'pageColor' },
    { label: 'Card background', value: 'cardColor' },
    { label: 'Headings', value: 'headingColor' },
    { label: 'Primary buttons', value: 'buttonColor' },
] as const;
const colorTarget = ref<(typeof colorOptions)[number]['value']>('accent');
const colorLabel = computed(() => colorOptions.find((option) => option.value === colorTarget.value)!.label);
const fallback = computed(() => {
    if (colorTarget.value === 'accent') return props.themeColor ?? '#4F46E5';
    if (colorTarget.value === 'buttonColor')
        return source.value.accent ?? props.themeColor ?? '#4F46E5';
    const dark =
        (source.value.theme === 'auto' || !source.value.theme ? mode.value : source.value.theme) === 'dark';
    if (colorTarget.value === 'headingColor') return dark ? '#FFFFFF' : '#171717';
    return dark ? '#171717' : '#FFFFFF';
});
const headingSurfaces = computed(() => {
    const page = source.value;
    const pageBackgrounds = page.pageColor ? [page.pageColor] : [
        ...(page.theme !== 'dark' ? [NEUTRAL_SURFACES.light] : []),
        ...(page.theme !== 'light' ? [NEUTRAL_SURFACES.dark] : []),
    ];
    const surfaces = pageBackgrounds.map(color => ({ color, minimum: 3 }));
    for (const section of page.sections) {
        if (!hasSectionContent(section) || section.type === 'cta') continue;
        if (section.backgroundColor && section.heading.trim())
            surfaces.push({ color: section.backgroundColor, minimum: 3 });
        if (section.type === 'features') {
            const card = (!section.layout || section.layout === 'cards') && page.cardColor;
            const backgrounds = card ? [card] : section.backgroundColor ? [section.backgroundColor] : pageBackgrounds;
            surfaces.push(...backgrounds.map(color => ({ color, minimum: 4.5 })));
        }
        if (section.type === 'steps') {
            const backgrounds = section.backgroundColor ? [section.backgroundColor] : pageBackgrounds;
            surfaces.push(...backgrounds.map(color => ({ color, minimum: 4.5 })));
        }
    }
    return surfaces;
});
const headingContrastProblems = computed(() => {
    const heading = source.value.headingColor;
    return heading ? headingSurfaces.value.filter(({ color, minimum }) => contrastRatio(heading, color) < minimum) : [];
});
function fixHeadingContrast() {
    const background = headingContrastProblems.value[0]?.color;
    if (!background) return;
    const color = contrastingTextColor(background);
    // Mixed light and dark surfaces can use their own readable heading colours.
    source.value.headingColor = headingSurfaces.value.every(surface => contrastRatio(color, surface.color) >= surface.minimum)
        ? color : undefined;
}
</script>
<template>
    <UPopover :content="{ align: 'end' }">
        <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-palette"
            aria-label="Page colours"
            title="Page colours"
        />
        <template #content>
            <div class="grid w-72 gap-3 p-4">
                <div>
                    <p class="text-sm font-semibold text-highlighted">Page colours</p>
                    <p class="mt-0.5 text-xs text-muted">
                        Only changes this page. New workspaces use the {{ themeName ?? 'workspace' }} theme.
                    </p>
                </div>
                <USelect v-model="colorTarget" :items="[...colorOptions]" aria-label="Element colour" />
                <TemplateColorField v-model="source[colorTarget]" :label="colorLabel" :fallback="fallback" />
                <div
                    v-if="headingContrastProblems.length"
                    class="flex items-center gap-2 text-[13px]"
                    role="status"
                    title="Headings are hard to read on this background."
                >
                    <UIcon name="i-lucide-triangle-alert" class="size-4 shrink-0 text-warning" aria-hidden="true" />
                    <p class="min-w-0 flex-1 text-default">Low contrast</p>
                    <button
                        type="button"
                        class="shrink-0 font-semibold text-highlighted underline underline-offset-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                        @click="fixHeadingContrast"
                    >
                        Fix contrast
                    </button>
                </div>
            </div>
        </template>
    </UPopover>
</template>
