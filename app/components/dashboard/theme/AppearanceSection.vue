<template>
    <section
        id="dashboard-theme-appearance-section"
        class="section-card space-y-5"
        role="group"
        aria-labelledby="theme-section-appearance"
    >
        <div>
            <h2 id="theme-section-appearance" class="dashboard-section-title">
                Density & elevation
            </h2>
            <p class="supporting-text mt-1">
                These appearance choices apply only to this color mode. Theme
                default restores the active theme's authored values.
            </p>
        </div>

        <div v-for="control in controls" :key="control.key" class="appearance-control">
            <div class="appearance-control-heading">
                <div>
                    <label :for="`theme-${control.key}-preset`">{{ control.label }}</label>
                    <p class="supporting-text">
                        {{ control.description }}
                    </p>
                </div>
                <label class="appearance-toggle">
                    <input
                        type="checkbox"
                        :checked="overrides[control.key]?.enabled ?? false"
                        @change="setEnabled(control.key, $event)"
                    />
                    <span>Enable</span>
                </label>
            </div>
            <select
                :id="`theme-${control.key}-preset`"
                :value="overrides[control.key]?.preset ?? 'theme'"
                :disabled="!overrides[control.key]?.enabled"
                @change="setPreset(control.key, $event)"
            >
                <option v-for="option in control.options" :key="option.value" :value="option.value">
                    {{ option.label }}
                </option>
            </select>
        </div>
    </section>
</template>

<script setup lang="ts">
import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import type {
    DensityPreset,
    ElevationPreset,
} from '~/core/theme/user-overrides-types';

const { overrides, set } = useUserThemeOverrides();

const densityOptions: Array<{ value: DensityPreset; label: string }> = [
    { value: 'theme', label: 'Theme default' },
    { value: 'compact', label: 'Compact' },
    { value: 'comfortable', label: 'Comfortable' },
    { value: 'spacious', label: 'Spacious' },
];

const elevationOptions: Array<{ value: ElevationPreset; label: string }> = [
    { value: 'theme', label: 'Theme default' },
    { value: 'flat', label: 'Flat' },
    { value: 'subtle', label: 'Subtle' },
    { value: 'expressive', label: 'Expressive' },
];

const controls = [
    {
        key: 'density',
        label: 'Interface density',
        description: 'Adjust shared control heights and layout gaps.',
        options: densityOptions,
    },
    {
        key: 'elevation',
        label: 'Elevation',
        description: 'Flat keeps component borders while removing migrated shadows.',
        options: elevationOptions,
    },
] as const;
type Setting = (typeof controls)[number]['key'];

function setEnabled(key: Setting, event: Event) {
    const enabled = (event.target as HTMLInputElement).checked;
    set({ [key]: { enabled, preset: overrides.value[key]?.preset ?? 'theme' } });
}

function setPreset(key: Setting, event: Event) {
    const preset = (event.target as HTMLSelectElement).value;
    set({ [key]: { preset } });
}
</script>

<style scoped>
.appearance-control {
    display: grid;
    gap: 0.55rem;
    padding-top: 0.85rem;
    border-top: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid
        var(--md-outline-variant, var(--md-border-color));
}

.appearance-control-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: start;
    justify-content: space-between;
    gap: var(--app-space-control, 0.75rem);
}

select,
.appearance-toggle {
    min-height: var(--app-control-height-medium, 36px);
    color: var(--md-on-surface);
    background: var(--md-surface-container-low, var(--md-surface));
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
}

select {
    width: min(100%, 18rem);
    padding-inline: 0.7rem;
}

.appearance-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding-inline: 0.65rem;
    font-size: 0.78rem;
    cursor: pointer;
}

input {
    accent-color: var(--md-primary);
}

select:focus-visible,
.appearance-toggle:focus-within {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--md-primary));
    outline-offset: var(--app-focus-ring-offset, 2px);
}
</style>
