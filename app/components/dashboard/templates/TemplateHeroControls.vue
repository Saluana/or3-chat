<script setup lang="ts">
import TemplateColorField from './TemplateColorField.vue';
import { templateSwatchesKey } from './template-inventory';
import { sectionMeta, type TemplatePage } from '~~/shared/workspace-templates/schema';
const page = defineModel<TemplatePage>({ required: true });
const swatches = inject(templateSwatchesKey, ref([]));
const targets = computed(() =>
    page.value.sections.map((s) => ({ value: s.id, label: s.heading || sectionMeta[s.type].label })),
);
function setTarget(value: string) {
    page.value.secondary = value
        ? { target: value, label: page.value.secondary?.label || 'See an example' }
        : undefined;
}
const heightOptions = [
    { label: 'Short', value: 'short' },
    { label: 'Standard', value: 'standard' },
    { label: 'Tall', value: 'tall' },
] satisfies Array<{ label: string; value: NonNullable<TemplatePage['heroHeight']> }>;
const backdropOptions = [
    { label: 'Gradient', value: 'gradient' },
    { label: 'Pattern', value: 'pattern' },
] satisfies Array<{ label: string; value: NonNullable<TemplatePage['backdrop']> }>;
</script>
<template>
    <UPopover :content="{ align: 'end' }">
        <UButton
            size="sm"
            color="neutral"
            icon="i-lucide-sliders-horizontal"
            square
            aria-label="Header settings"
            title="Header settings"
            class="shadow-md"
        />
        <template #content>
            <div class="grid max-h-[75vh] w-72 gap-3 overflow-auto p-4">
                <UFormField label="Text alignment">
                    <UTabs
                        :model-value="page.heroAlign ?? 'left'"
                        :items="[
                            { label: 'Left', value: 'left' },
                            { label: 'Centered', value: 'center' },
                        ]"
                        :content="false"
                        size="xs"
                        @update:model-value="page.heroAlign = $event === 'center' ? 'center' : 'left'"
                    />
                </UFormField>
                <UFormField label="Header height">
                    <USelect
                        :model-value="page.heroHeight ?? 'standard'"
                        :items="heightOptions"
                        class="w-full"
                        @update:model-value="page.heroHeight = $event"
                    />
                </UFormField>
                <UFormField
                    v-if="page.layout !== 'compact' && page.cover"
                    label="Darken image"
                    :hint="`${page.overlay ?? (page.layout === 'spotlight' ? 60 : 0)}%`"
                >
                    <USlider
                        :model-value="page.overlay ?? (page.layout === 'spotlight' ? 60 : 0)"
                        aria-label="Darken image"
                        :min="0"
                        :max="100"
                        :step="5"
                        @update:model-value="page.overlay = $event"
                    />
                </UFormField>
                <UFormField v-if="page.layout !== 'compact' && !page.cover" label="Background">
                    <USelect
                        :model-value="page.backdrop ?? 'gradient'"
                        :items="backdropOptions"
                        class="w-full"
                        @update:model-value="page.backdrop = $event"
                    />
                </UFormField>
                <UPopover v-if="page.layout !== 'compact' && !page.cover">
                    <UButton color="neutral" variant="outline" icon="i-lucide-pipette">Header colour</UButton>
                    <template #content>
                        <div class="w-72 p-4">
                            <TemplateColorField v-model="page.heroColor" label="Header background" :fallback="page.accent ?? swatches[0]?.color ?? '#4F46E5'" />
                        </div>
                    </template>
                </UPopover>
                <UFormField label="Second button">
                    <USelect
                        :model-value="page.secondary?.target ?? 'none'"
                        :items="[{ label: 'None', value: 'none' }, ...targets]"
                        class="w-full"
                        @update:model-value="setTarget($event === 'none' ? '' : $event)"
                    />
                </UFormField>
                <UFormField v-if="page.secondary" label="Button label">
                    <UInput v-model="page.secondary.label" :maxlength="40" class="w-full" />
                </UFormField>
            </div>
        </template>
    </UPopover>
</template>
