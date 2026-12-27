<script setup lang="ts">
import { computed } from 'vue';
import { useSelectMenuSearchFocus } from '~/composables/ui/useSelectMenuSearchFocus';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';

const props = defineProps<{
    items: { label: string; value: string; description?: string; slug?: string }[];
    modelValue?: string;
    disabled?: boolean;
    placeholder?: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const selected = computed(() => props.items.find(item => item.value === props.modelValue));
function choose(value: unknown) {
    if (typeof value === 'string' && props.items.some(item => item.value === value)) {
        emit('update:modelValue', value);
    }
}

// Theme overrides for select menu
const searchIcon = useIcon('ui.search');
const selectMenuSearch = useSelectMenuSearchFocus();
const selectMenuPropsOverrides = useThemeOverrides({
    component: 'selectmenu',
    context: 'chat',
    identifier: 'chat.model-select',
    isNuxtUI: true,
});
const selectMenuProps = computed(() => {
    const overrideValue: Record<string, unknown> = selectMenuPropsOverrides.value || {};
    const {
        searchInput,
        class: themeClass,
        ...restOverrides
    } = overrideValue;

    const baseClass =
        'h-[var(--app-control-height-small,32px)] text-[14px] px-2 w-full min-w-[100px] max-w-full truncate whitespace-nowrap';
    const mergedClass = [
        baseClass,
        typeof themeClass === 'string' ? themeClass : '',
    ]
        .filter(Boolean)
        .join(' ');

    interface SelectSearchInput {
        icon?: string;
        autofocus?: boolean;
        ui?: Record<string, unknown>;
        [key: string]: unknown;
    }

    const defaultSearchInput = {
        icon: searchIcon.value,
        ui: {},
    };

    const themeSearchInput =
        searchInput && typeof searchInput === 'object'
            ? (searchInput as SelectSearchInput)
            : undefined;

    const mergedSearchInput = themeSearchInput
        ? {
              ...defaultSearchInput,
              ...themeSearchInput,
              ui: {
                  ...defaultSearchInput.ui,
                  ...(themeSearchInput.ui || {}),
              },
          }
        : defaultSearchInput;

    return {
        class: mergedClass,
        searchInput: selectMenuSearch.searchInput(mergedSearchInput),
        ...restOverrides,
    };
});
</script>

<template>
    <USelectMenu
        :aria-label="`Current model: ${selected?.label || modelValue || placeholder || 'Choose model'}`"
        :model-value="modelValue"
        :items="items"
        :placeholder="placeholder"
        :filter-fields="['label', 'description', 'value']"
        value-key="value"
        :disabled="disabled"
        v-bind="selectMenuProps"
        @update:model-value="choose"
    >
        <template v-if="$slots.leading" #leading><slot name="leading" /></template>
        <template v-if="$slots['item-leading']" #item-leading="{ item }">
            <slot name="item-leading" :item="item" />
        </template>
    </USelectMenu>
</template>
