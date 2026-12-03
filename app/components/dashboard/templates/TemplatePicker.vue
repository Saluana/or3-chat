<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Category, Choice, Appearance } from '~~/shared/workspace-templates/schema';
import { categoryIcons, labels } from '~~/shared/workspace-templates/schema';
import { COLOR_TOKEN_REGISTRY, type RegisteredColorToken } from '~/theme/_shared/design-token-registry';
import type { ThemePlugin } from '~/theme/_shared/types';
import ColorPalettePreview from '../theme/ColorPalettePreview.vue';

const props = defineProps<{
    category: Category;
    items: Choice[];
    selected: string[];
    appearances: Record<string, Appearance>;
}>();
const emit = defineEmits<{ done: [ids: string[]] }>();
const draft = ref([...props.selected]),
    search = ref(''),
    order = ref('az'),
    filter = ref('all'),
    expanded = ref('');
const mode = ref<'light' | 'dark'>('light');
const orders = [
    { label: 'A–Z', value: 'az' },
    { label: 'Z–A', value: 'za' },
    { label: 'Selected first', value: 'selected' },
];
const visible = computed(() => {
    const needle = search.value.trim().toLowerCase();
    return props.items
        .filter(
            (item) =>
                (filter.value === 'all' || draft.value.includes(item.id)) &&
                (item.label + ' ' + item.description).toLowerCase().includes(needle),
        )
        .sort((a, b) => {
            const priority =
                order.value === 'selected'
                    ? Number(draft.value.includes(b.id)) - Number(draft.value.includes(a.id))
                    : 0;
            return priority || (order.value === 'za' ? -1 : 1) * a.label.localeCompare(b.label);
        });
});
const single = computed({
    get: () => draft.value[0],
    set: (id: string | undefined) => {
        draft.value = id ? [id] : [];
    },
});
const previewStyle = ref<Record<string, string>>({});
const theme = useNuxtApp().$theme as ThemePlugin;
watch(
    [single, mode],
    async ([id, m], _, onCleanup) => {
        const palette = id && props.appearances[id];
        if (!palette) return;
        let current = true;
        onCleanup(() => {
            current = false;
        });
        const compiled = await theme.loadTheme(palette.base);
        if (!current) return;
        const style: Record<string, string> = {};
        for (const block of (compiled?.cssVariables ?? '').split('}')) {
            const [selector = '', body = ''] = block.split('{');
            if (selector.includes('.dark') && m !== 'dark') continue;
            for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
                style[match[1]!] = match[2]!.trim();
        }
        for (const [key, color] of Object.entries(palette[m]))
            style[COLOR_TOKEN_REGISTRY[key as RegisteredColorToken]] = color;
        previewStyle.value = style;
    },
    { immediate: true },
);
function toggle(id: string, value: boolean | 'indeterminate') {
    draft.value =
        value === true ? [...new Set([...draft.value, id])] : draft.value.filter((key) => key !== id);
}
</script>
<template>
    <div class="space-y-4">
        <div
            v-if="category === 'appearance'"
            class="grid gap-4 sm:grid-cols-[minmax(10rem,1fr)_minmax(0,2fr)]"
        >
            <URadioGroup
                v-model="single"
                :items="items.map((i) => ({ label: i.label, description: i.description, value: i.id }))"
                variant="card"
                aria-label="Template appearance"
            />
            <div class="space-y-2">
                <div class="flex justify-end">
                    <USelect
                        v-model="mode"
                        :items="[
                            { label: 'Light', value: 'light' },
                            { label: 'Dark', value: 'dark' },
                        ]"
                        aria-label="Preview color mode"
                    />
                </div>
                <div :class="mode" :style="previewStyle"><ColorPalettePreview /></div>
            </div>
        </div>
        <template v-else>
            <div class="flex gap-2">
                <UInput
                    v-model="search"
                    class="min-w-0 flex-1"
                    icon="i-lucide-search"
                    :placeholder="'Search ' + labels[category].toLowerCase()"
                    :aria-label="'Search ' + labels[category].toLowerCase()"
                />
                <USelect
                    v-model="order"
                    :items="orders"
                    icon="i-lucide-arrow-up-down"
                    aria-label="Sort items"
                />
            </div>
            <UTabs
                v-model="filter"
                :content="false"
                :items="[
                    { label: 'All', value: 'all' },
                    { label: 'Selected', value: 'selected' },
                ]"
                class="w-fit"
                aria-label="Filter items"
            />
            <div class="section-card divide-y divide-default">
                <div v-for="item in visible" :key="item.id" class="py-3">
                    <div class="flex items-center gap-2">
                        <UIcon :name="categoryIcons[category]" class="size-5 shrink-0 text-muted" />
                        <UCheckbox
                            indicator="end"
                            :ui="{ wrapper: 'flex-1' }"
                            class="flex-1"
                            :label="item.label"
                            :description="category === 'prompts' ? undefined : item.description"
                            :model-value="draft.includes(item.id)"
                            @update:model-value="toggle(item.id, $event)"
                        />
                        <UButton
                            v-if="category === 'prompts'"
                            color="neutral"
                            variant="ghost"
                            icon="i-lucide-chevron-down"
                            :aria-label="'Preview ' + item.label"
                            :aria-expanded="expanded === item.id"
                            @click="expanded = expanded === item.id ? '' : item.id"
                        />
                    </div>
                    <p
                        v-if="category === 'prompts' && expanded === item.id"
                        class="supporting-text mt-2 whitespace-pre-wrap"
                    >
                        {{ item.description }}
                    </p>
                </div>
                <p v-if="!visible.length" class="supporting-text py-3">
                    {{
                        search
                            ? 'No matching items.'
                            : filter === 'selected'
                              ? 'Nothing selected.'
                              : 'No available items in this workspace.'
                    }}
                </p>
            </div>
        </template>
        <footer class="flex items-center justify-between border-t border-default pt-4">
            <span class="supporting-text" aria-live="polite">{{
                category === 'appearance' ? '' : draft.length + ' selected'
            }}</span>
            <UButton @click="emit('done', draft)">Done</UButton>
        </footer>
    </div>
</template>
