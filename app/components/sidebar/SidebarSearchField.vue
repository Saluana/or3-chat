<template>
    <UInput
        :id="inputId"
        ref="wrapper"
        v-model="model"
        v-bind="inputProps"
        :name="inputId"
        class="w-full"
        @keydown.escape.prevent.stop="onEscape"
    >
        <template #trailing>
            <UButton
                v-if="model.length > 0"
                v-bind="clearButtonProps"
                class="flex items-center justify-center p-0"
                aria-label="Clear input"
                @click="model = ''"
            />
            <button
                v-else-if="!isMobile"
                v-bind="shortcutButtonProps"
                type="button"
                :title="`Search everything (${shortcutLabel})`"
                aria-label="Open command palette"
                aria-keyshortcuts="Meta+K Control+K"
                @click="commandPalette.open()"
            >
                <span aria-hidden="true">{{ shortcutLabel }}</span>
            </button>
        </template>
    </UInput>
</template>

<script setup lang="ts">
/**
 * The sidebar's search field: one theme recipe (`input#sidebar.search`), clear
 * button and key hint shared by Home's title filter and the plugin library.
 * Typing filters locally. The hint opens the global command palette, which
 * owns Cmd/Ctrl+K; this field never handles that shortcut itself.
 */
import { computed, ref } from 'vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { mergeOverrideClasses } from '~/theme/_shared/merge-override-classes';
import { useIcon } from '~/composables/useIcon';
import { isMobile } from '~/state/global';
import { useCommandPalette } from '~/composables/search/useCommandPalette';
import { formatShortcut } from '~/utils/keyboard-shortcuts';

const props = defineProps<{
    inputId: string;
    placeholder: string;
}>();
const emit = defineEmits<{ escape: [] }>();
const commandPalette = useCommandPalette();
const shortcutLabel = computed(() => (import.meta.client ? formatShortcut('k') : '⌘K'));
const model = defineModel<string>({ required: true });

const iconSearch = useIcon('sidebar.search');
const iconClose = useIcon('ui.close');
const inputOverrides = useThemeOverrides({ component: 'input', context: 'sidebar', identifier: 'sidebar.search', isNuxtUI: true });
const clearOverrides = useThemeOverrides({ component: 'button', context: 'sidebar', identifier: 'sidebar.search-clear', isNuxtUI: true });
// The shortcut hint is a plain element so it stays compact inside the input's
// trailing slot. Themes restyle it through `button#sidebar.search-shortcut`.
const shortcutOverrides = useThemeOverrides({ component: 'button', context: 'sidebar', identifier: 'sidebar.search-shortcut', isNuxtUI: false });
const SHORTCUT_BUTTON_CLASS = 'inline-flex items-center justify-center h-5 px-1.5 rounded-[var(--md-border-radius-small,0.375rem)] border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] bg-[color:var(--md-surface-variant)] text-[10px] leading-none font-medium text-[color:var(--md-on-surface-variant)] select-none font-[system-ui,ui-sans-serif,sans-serif] transition-colors hover:border-[color:var(--md-primary)] hover:text-[color:var(--md-primary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--md-primary)]/40';
const shortcutButtonProps = computed(() => {
    const { class: overrideClass, ...rest } = (shortcutOverrides.value as Record<string, unknown>) || {};
    return { ...rest, class: mergeOverrideClasses(SHORTCUT_BUTTON_CLASS, overrideClass) };
});

const inputProps = computed(() => {
    const themeUi = (inputOverrides.value as any)?.ui || {};
    return {
        leadingIcon: iconSearch.value,
        size: 'md' as const,
        variant: 'outline' as const,
        ...(inputOverrides.value as any),
        // The slot provides trailing content; don't also enable empty trailing-icon chrome.
        trailingIcon: undefined,
        placeholder: props.placeholder,
        ui: {
            base: 'rounded-[var(--md-border-radius-small,var(--md-border-radius,0.75rem))] border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] bg-[color:var(--md-surface)] shadow-[0_1px_2px_rgba(15,23,42,0.04)] placeholder:text-[color:var(--md-on-surface-variant)]/70 focus:border-[color:var(--md-primary)]/35 focus:ring-2 focus:ring-[color:var(--md-primary)]/10',
            trailing: 'pr-1.5 gap-0',
            ...themeUi,
        },
    };
});

const clearButtonProps = computed(() => ({
    color: 'neutral' as const,
    variant: 'subtle' as const,
    size: 'xs' as const,
    icon: iconClose.value,
    ...(clearOverrides.value as any),
}));

function onEscape(): void {
    if (model.value) model.value = '';
    else emit('escape');
}

const wrapper = ref<any | null>(null);
/** Focuses and selects the field; false when it is not rendered. */
function focus(): boolean {
    const root = (wrapper.value?.$el || wrapper.value) as HTMLElement | null;
    const input = root?.querySelector('input');
    if (!input) return false;
    input.focus();
    input.select?.();
    return true;
}
defineExpose({ focus });
</script>
