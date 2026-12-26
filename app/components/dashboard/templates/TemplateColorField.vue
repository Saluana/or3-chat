<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue';
import { contrastingTextColor } from '~/utils/theme-colors';
import { neutralSwatches, templateSwatchesKey } from './template-swatches';

// A blank override inherits the theme or background preset.
const props = defineProps<{ label: string; fallback: string }>();
const color = defineModel<string>();
const themeSwatches = inject(templateSwatchesKey, ref([]));
function rgb(hex: string) {
    return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}
// Neutrals that look the same as a theme colour are left out.
const swatches = computed(() => {
    const kept: Array<{ label: string; color: string }> = [];
    for (const swatch of [...themeSwatches.value, ...neutralSwatches]) {
        const [r, g, b] = rgb(swatch.color);
        if (kept.every((other) => {
            const [r2, g2, b2] = rgb(other.color);
            return Math.hypot(r! - r2!, g! - g2!, b! - b2!) > 24;
        })) kept.push(swatch);
    }
    return kept;
});
const selected = computed(() => color.value?.toLowerCase());
const custom = ref(!!color.value && !swatches.value.some((swatch) => swatch.color.toLowerCase() === selected.value));
watch(color, (value) => {
    if (value && !swatches.value.some((swatch) => swatch.color.toLowerCase() === value.toLowerCase())) custom.value = true;
});
const hex = ref('');
const pickerStart = ref(props.fallback);
const pickerKey = ref(0);
let picked: string | undefined;
// Nuxt UI rounds through HSL. Seed a fresh picker for external edits so typing an
// exact hex value never round-trips through the wheel or interrupts a drag.
watch(
    [color, () => props.label, () => props.fallback],
    ([value, label, fallback], [, previousLabel, previousFallback]) => {
        hex.value = value ?? '';
        if (!value || value !== picked || label !== previousLabel || fallback !== previousFallback) {
            pickerStart.value = value ?? fallback;
            pickerKey.value++;
        }
        picked = undefined;
    },
    { immediate: true },
);
function pick(value?: string) {
    if (value) {
        picked = value;
        color.value = value;
    }
}
function edit(value: string) {
    hex.value = value;
    const digits = value.trim().replace(/^#/, '');
    if (/^[a-f\d]{6}$/i.test(digits)) color.value = '#' + digits;
}
const invalid = computed(() => !!hex.value && !/^#?[a-f\d]{6}$/i.test(hex.value.trim()));
// The format hint waits until the field is left, so it never interrupts typing.
const blurred = ref(false);
function leave() {
    blurred.value = true;
    if (!hex.value.trim()) color.value = undefined;
}
function cancelInvalid(event: KeyboardEvent) {
    if (invalid.value) {
        event.stopPropagation();
        hex.value = color.value ?? '';
    }
}
</script>
<template>
    <div class="grid gap-2.5">
        <div class="flex items-center justify-between gap-2">
            <button type="button" class="template-color-pill" :aria-pressed="!color" @click="color = undefined">
                <span class="size-4 shrink-0 rounded-full ring-1 ring-black/10 ring-inset" :style="{ backgroundColor: fallback }" />
                Theme default
            </button>
            <button type="button" class="template-color-pill" :aria-expanded="custom" @click="custom = !custom">
                <span class="template-swatch-custom size-4 shrink-0 rounded-full" />
                Custom
            </button>
        </div>
        <div class="flex flex-wrap gap-1.5" role="group" :aria-label="label + ' swatches'">
            <button
                v-for="swatch in swatches"
                :key="swatch.color"
                type="button"
                class="template-swatch"
                :style="{ backgroundColor: swatch.color, color: contrastingTextColor(swatch.color) }"
                :aria-label="swatch.label"
                :title="swatch.label + ' ' + swatch.color.toUpperCase()"
                :aria-pressed="selected === swatch.color.toLowerCase()"
                @click="color = swatch.color.toUpperCase()"
            >
                <UIcon v-if="selected === swatch.color.toLowerCase()" name="i-lucide-check" class="size-3.5" aria-hidden="true" />
            </button>
        </div>
        <template v-if="custom">
            <UColorPicker
                :key="pickerKey"
                :aria-label="label"
                :default-value="pickerStart"
                format="hex"
                @update:model-value="pick"
            />
            <UInput
                :model-value="hex"
                :aria-label="label + ' hex'"
                placeholder="Theme default"
                :aria-invalid="invalid && blurred"
                :color="invalid && blurred ? 'error' : undefined"
                @update:model-value="edit"
                @focus="blurred = false"
                @blur="leave"
                @keydown.esc="cancelInvalid"
            />
            <p v-if="invalid && blurred" class="text-xs text-error">Enter a six-digit hex colour, like #2F6B4F.</p>
        </template>
    </div>
</template>

<style scoped>
.template-swatch,
.template-color-pill {
    border-radius: 999px;
    outline-offset: 2px;
    transition:
        box-shadow var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease),
        background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

.template-swatch {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.12);
}

.template-swatch:hover {
    box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.12), 0 0 0 2px var(--ui-bg), 0 0 0 3px var(--ui-border-accented);
}

.template-swatch[aria-pressed='true'] {
    box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.12), 0 0 0 2px var(--ui-bg), 0 0 0 4px var(--ui-primary);
}

.template-swatch:focus-visible,
.template-color-pill:focus-visible {
    outline: 2px solid var(--ui-primary);
}

.template-swatch-custom {
    background: conic-gradient(#f43f5e, #f59e0b, #84cc16, #06b6d4, #6366f1, #d946ef, #f43f5e);
}

/* "No override" and "Custom" read as choices too, so the field is never a blank box. */
.template-color-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding-inline: 6px 10px;
    font-size: 12px;
    font-weight: 500;
    color: var(--ui-text-toned);
    box-shadow: inset 0 0 0 1px var(--ui-border);
}

.template-color-pill:hover {
    background: var(--ui-bg-elevated);
}

.template-color-pill[aria-pressed='true'],
.template-color-pill[aria-expanded='true'] {
    color: var(--ui-text-highlighted);
    background: var(--ui-bg-elevated);
    box-shadow: inset 0 0 0 1.5px var(--ui-primary);
}
</style>
