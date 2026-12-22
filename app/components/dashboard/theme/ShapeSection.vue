<template>
    <section
        id="dashboard-theme-shape-section"
        class="section-card space-y-4"
        role="group"
        aria-labelledby="theme-section-shape"
    >
        <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
                <h2 id="theme-section-shape" class="dashboard-section-title">
                    Shape & borders
                </h2>
                <p class="supporting-text mt-1">
                    Adjust border and corner tiers for dividers, components,
                    emphasis, controls, and surfaces.
                </p>
            </div>
            <label class="shape-toggle">
                <input
                    type="checkbox"
                    aria-describedby="theme-shape-overrides-help"
                    :checked="overrides.shape?.enabled ?? false"
                    @change="toggleShapeOverrides"
                />
                <span>Enable overrides</span>
            </label>
        </div>

        <p id="theme-shape-overrides-help" class="supporting-text text-xs">
            {{ descriptions.enabled }}
        </p>

        <div class="shape-controls">
            <div v-for="control in controls" :key="control.key" class="shape-control">
                <div class="shape-control-heading">
                    <label :for="control.id">{{ control.label }}</label>
                    <span>{{ control.value }}px</span>
                </div>
                <input
                    :id="control.id"
                    :aria-describedby="`${control.id}-help`"
                    v-model.number="control.value"
                    type="range"
                    min="0"
                    :max="control.max"
                    :step="control.step"
                    :disabled="!shapeOverridesEnabled"
                    @input="control.commit(control.value)"
                />
                <p :id="`${control.id}-help`" class="supporting-text">
                    {{ descriptions[control.key] }}
                </p>
            </div>
        </div>

    </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, watch } from 'vue';
import { APPEARANCE_SETTING_DESCRIPTIONS } from '~/core/theme/appearance-setting-descriptions';
import { useThemeEditTimers, useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import type { UserThemeOverrides } from '~/core/theme/user-overrides-types';
import { isBrowser } from '~/utils/env';

const themeApi = useUserThemeOverrides();
const overrides = themeApi.overrides;
const set = themeApi.set;
const edits = useThemeEditTimers();
const descriptions = APPEARANCE_SETTING_DESCRIPTIONS.shape;

type Shape = NonNullable<UserThemeOverrides['shape']>;
type ShapeKey = Exclude<keyof Shape, 'enabled'>;

function shapeControl(key: ShapeKey, token: string, label: string, kind: 'width' | 'radius') {
    const width = kind === 'width';
    return reactive({
        key, label, kind,
        id: `theme-${token}`,
        cssVariable: `--md-${token}`,
        max: width ? 6 : 32,
        step: width ? 0.5 : 1,
        value: overrides.value.shape?.[key] ?? (width ? 1 : 8),
        // Each control owns a timer so dragging another slider preserves the previous edit.
        commit: (value: number) => edits.schedule(key, { shape: { [key]: value } }, 50),
    });
}

const controls = [
    shapeControl('borderWidthSubtlePx', 'border-width-subtle', 'Divider thickness', 'width'),
    shapeControl('borderWidthPx', 'border-width', 'Component thickness', 'width'),
    shapeControl('borderWidthStrongPx', 'border-width-strong', 'Emphasis thickness', 'width'),
    shapeControl('borderRadiusSmallPx', 'border-radius-small', 'Control radius', 'radius'),
    shapeControl('borderRadiusPx', 'border-radius', 'Surface radius', 'radius'),
    shapeControl('borderRadiusLargePx', 'border-radius-large', 'Large-surface radius', 'radius'),
];
const shapeOverridesEnabled = computed(() => overrides.value.shape?.enabled ?? false);

function currentPixels(variable: string, fallback: number): number {
    if (!isBrowser()) return fallback;
    const value = Number.parseFloat(
        getComputedStyle(document.documentElement)
            .getPropertyValue(variable)
            .trim()
    );
    return Number.isFinite(value) ? value : fallback;
}

function syncCurrentThemeValues() {
    const fallbacks = {
        width: currentPixels('--md-border-width', 1),
        radius: currentPixels('--md-border-radius', 8),
    };
    for (const control of controls) {
        control.value = overrides.value.shape?.[control.key]
            ?? currentPixels(control.cssVariable, fallbacks[control.kind]);
    }
}

function toggleShapeOverrides() {
    if (shapeOverridesEnabled.value) {
        set({ shape: { enabled: false } });
        return;
    }
    syncCurrentThemeValues();
    const shape: Shape = { enabled: true };
    for (const control of controls) shape[control.key] = control.value;
    set({ shape });
}

// A color mode can have partial or legacy settings. Read missing tiers from its CSS.
watch(() => overrides.value.shape, syncCurrentThemeValues, { deep: true });
onMounted(syncCurrentThemeValues);
</script>

<style scoped>
.shape-toggle {
    display: flex;
    min-height: 2.25rem;
    align-items: center;
    gap: 0.5rem;
    padding: 0.45rem 0.7rem;
    color: var(--md-on-surface);
    background: var(--md-surface-container-low);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    cursor: pointer;
    font-size: 0.72rem;
    user-select: none;
}
.shape-toggle input {
    accent-color: var(--md-primary);
}
.shape-controls {
    display: grid;
    gap: 0.75rem;
}
.shape-control {
    display: grid;
    gap: 0.65rem;
    padding: 0.85rem;
    background: var(--md-surface-container-low);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
}
.shape-control-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    font-size: 0.78rem;
    font-weight: 600;
}
.shape-control-heading span {
    min-width: 3rem;
    text-align: right;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-variant-numeric: tabular-nums;
}
.shape-control input[type='range'] {
    width: 100%;
    accent-color: var(--md-primary);
}
.shape-control input:disabled {
    cursor: not-allowed;
    opacity: 0.45;
}
@media (min-width: 760px) {
    .shape-controls {
        grid-template-columns: repeat(3, minmax(0, 1fr));
    }
}
</style>
