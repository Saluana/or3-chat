<template>
    <section
        id="dashboard-theme-backgrounds-section"
        class="section-card background-studio"
        role="group"
        aria-labelledby="theme-section-backgrounds"
    >
        <header class="background-studio-header">
            <div>
                <h2
                    id="theme-section-backgrounds"
                    class="dashboard-section-title"
                >
                    App backgrounds
                </h2>
                <p class="supporting-text mt-1">
                    Add subtle patterns or images behind the workspace and
                    sidebar. Changes apply to this color mode only.
                </p>
            </div>
            <label class="background-toggle">
                <span>Custom backgrounds</span>
                <input
                    type="checkbox"
                    :checked="bgEnabled"
                    @change="toggleBackgrounds"
                />
                <span class="background-toggle-track" aria-hidden="true">
                    <span class="background-toggle-thumb" />
                </span>
            </label>
        </header>

        <div class="background-workspace">
            <nav class="background-layer-list" aria-label="Background areas">
                <p class="background-list-label">Background areas</p>
                <button
                    v-for="layer in layerEditors"
                    :key="layer.key"
                    type="button"
                    class="background-layer-item"
                    :class="{ active: activeLayerKey === layer.key }"
                    :aria-pressed="activeLayerKey === layer.key"
                    @click="activeLayerKey = layer.key"
                >
                    <span class="background-layer-thumb">
                        <span
                            :style="{
                                ...layer.previewStyle,
                                opacity: String(layer.opacity),
                            }"
                        />
                    </span>
                    <span class="background-layer-copy">
                        <strong>{{ layer.title }}</strong>
                        <small>{{ layer.sourceLabel }}</small>
                    </span>
                    <UIcon
                        :name="chevronIcon"
                        class="h-4 w-4 shrink-0"
                        aria-hidden="true"
                    />
                </button>
            </nav>

            <DashboardBackgroundLayerEditor
                :key="activeLayer.key"
                :title="activeLayer.title"
                :description="activeLayer.description"
                :section-id="activeLayer.sectionId"
                :url="activeLayer.url"
                :opacity="activeLayer.opacity"
                :size-px="activeLayer.sizePx"
                :repeat="activeLayer.repeat"
                :fit="activeLayer.fit"
                :color="activeLayer.color"
                :preview-style="activeLayer.previewStyle"
                :presets="activeLayer.presets"
                :bg-enabled="bgEnabled"
                :empty-label="activeLayer.emptyLabel"
                :copy-button-props="copyButtonProps"
                @update:opacity="(value: number) => updateSlider(activeLayer.key, 'opacity', value)"
                @update:size-px="(value: number) => updateSlider(activeLayer.key, 'sizePx', value)"
                @update:repeat="(repeat: 'repeat' | 'no-repeat') => setLayer(activeLayer.key, { repeat })"
                @update:fit="(fit: boolean) => setLayer(activeLayer.key, { fit })"
                @update:color="(color: string) => setLayer(activeLayer.key, { color })"
                @upload="(file: File) => handleLayerUpload(file, activeLayer.key)"
                @choose="pickerOpen = true"
                @remove="setLayer(activeLayer.key, { url: null, opacity: 0 })"
                @apply-preset="setLayer(activeLayer.key, themePatternLayer())"
            />
        </div>

        <section
            class="message-button-settings"
            aria-labelledby="theme-section-message-buttons"
        >
            <div>
                <h3 id="theme-section-message-buttons" class="message-button-title">
                    Message buttons
                </h3>
                <p class="supporting-text">
                    Keep copy, retry, and edit buttons inside messages so a
                    background image never sits behind them.
                </p>
            </div>
            <label
                v-for="option in messageButtonOptions"
                :key="option.key"
                class="background-toggle message-button-toggle"
            >
                <span class="message-button-copy">
                    <span>{{ option.label }}</span>
                    <small>{{ option.help }}</small>
                </span>
                <input
                    type="checkbox"
                    :checked="overrides.chat?.[option.key] ?? false"
                    @change="set({ chat: { [option.key]: ($event.currentTarget as HTMLInputElement).checked } })"
                />
                <span class="background-toggle-track" aria-hidden="true">
                    <span class="background-toggle-thumb" />
                </span>
            </label>
        </section>

        <ThemeImagePicker
            v-model:open="pickerOpen"
            :area-label="activeLayer.title"
            :current-hash="hashFromBackgroundUrl(activeLayer.url)"
            @select="(hash: string) => applyChosenImage(activeLayer.key, hash)"
            @upload="(file: File) => handleLayerUpload(file, activeLayer.key)"
        />
    </section>
</template>

<script setup lang="ts">
import { presentError } from '~~/shared/errors';
import { onBeforeUnmount, reactive, computed, ref, watch } from 'vue';
import { useToast } from '#imports';
import { useThemeEditTimers, useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { captureImageOwner } from '~/utils/files/image-originals';
import { createOrRefFile } from '~/db/files';
import { useResolvedThemeAsset } from '~/core/theme/useResolvedThemeAsset';
import {
    backgroundImageValidationMessage,
    MAX_BACKGROUND_IMAGE_BYTES,
    validateBackgroundImageFile,
} from './types';
import type { UserBackgroundLayer } from '~/core/theme/user-overrides-types';
import ThemeImagePicker from './ThemeImagePicker.vue';
import { APPEARANCE_SETTING_DESCRIPTIONS } from '~/core/theme/appearance-setting-descriptions';
import {
    BACKGROUND_AREAS,
    BACKGROUND_AREA_LABELS,
    themePatternLayer,
    readBackgroundArea,
    backgroundAreaPatch,
    chosenImageLayer,
    getBackgroundImageMeta,
    hashFromBackgroundUrl,
    type BackgroundArea,
} from '~/core/theme/background-image-library';

const themeApi = useUserThemeOverrides();
const overrides = themeApi.overrides;
const set = themeApi.set;
const toast = useToast();

// Computed helpers for cleaner bindings
const bgEnabled = computed(() => overrides.value.backgrounds?.enabled ?? false);
const activeLayerKey = ref<BackgroundArea>('content');
const pickerOpen = ref(false);
const messageButtonOptions = [
    {
        key: 'userActionsInside',
        label: 'Inside your messages',
        help: APPEARANCE_SETTING_DESCRIPTIONS.chat.userActionsInside,
    },
    {
        key: 'assistantActionsInside',
        label: 'Inside assistant replies',
        help: APPEARANCE_SETTING_DESCRIPTIONS.chat.assistantActionsInside,
    },
] as const;
const chevronIcon = useIcon('ui.chevron.right');
const copyButtonOverride = useThemeOverrides({
    component: 'button', context: 'dashboard', identifier: 'dashboard.theme.copy-color', isNuxtUI: true,
});
const copyIcon = useIcon('ui.copy');
const copyButtonProps = computed(() => {
    return {
        size: 'sm' as const,
        variant: 'ghost' as const,
        icon: copyIcon.value,
        square: true,
        ...(copyButtonOverride.value as any),
    };
});

const edits = useThemeEditTimers();
const revisions = { content: 0, overlay: 0, sidebar: 0 };
function invalidateSelections() {
    pickerOpen.value = false;
    for (const area of BACKGROUND_AREAS) revisions[area]++;
}
watch([themeApi.activeMode, themeApi.scope], invalidateSelections, { flush: 'sync' });
onBeforeUnmount(invalidateSelections);

function beginSelection(area: BackgroundArea) {
    const owner = captureImageOwner();
    const targetMode = themeApi.activeMode.value;
    const revision = ++revisions[area];
    const current = () => owner.current() && revision === revisions[area]
        && targetMode === themeApi.activeMode.value;
    return {
        current,
        assertCurrent() {
            if (!current()) throw new Error('Background selection expired');
        },
        apply(hash: string) {
            if (!current()) return;
            const layer = chosenImageLayer(hash, local[area].opacity);
            themeApi.setForMode(targetMode, backgroundAreaPatch(area, layer));
            toast.add({
                title: 'Background image applied',
                description: 'Saved for this color mode.',
                color: 'success',
            });
        },
    };
}

function setLayer(area: BackgroundArea, change: Partial<UserBackgroundLayer>) {
    if ('url' in change) {
        revisions[area]++;
        edits.cancel(`${area}:opacity`);
        edits.cancel(`${area}:sizePx`);
    }
    set(backgroundAreaPatch(area, change));
}

function sliderValues(area: BackgroundArea) {
    const layer = readBackgroundArea(overrides.value, area);
    return { opacity: layer?.opacity || 0, sizePx: layer?.sizePx ?? 150 };
}

const local = reactive({
    content: sliderValues('content'),
    overlay: sliderValues('overlay'),
    sidebar: sliderValues('sidebar'),
});
watch(
    () => BACKGROUND_AREAS.map(sliderValues),
    (values) => BACKGROUND_AREAS.forEach((area, index) => Object.assign(local[area], values[index]))
);

function updateSlider(area: BackgroundArea, key: 'opacity' | 'sizePx', value: number) {
    local[area][key] = value;
    edits.schedule(`${area}:${key}`, backgroundAreaPatch(area, { [key]: value }), 70);
}

const presentation = {
    content: {
        description: 'The main workspace background.', sectionId: 'content-layer1',
        cssVariable: '--app-content-bg-1', emptyLabel: 'Theme pattern',
    },
    overlay: {
        description: 'A second layer for subtle texture or depth.', sectionId: 'content-layer2',
        cssVariable: '--app-content-bg-2', emptyLabel: 'Optional overlay',
    },
    sidebar: {
        description: 'The navigation and project sidebar background.', sectionId: 'sidebar',
        cssVariable: '--app-sidebar-bg-1', emptyLabel: 'Theme pattern',
    },
};

const editors = BACKGROUND_AREAS.map((area) => {
    const details = presentation[area];
    const layer = computed(() => readBackgroundArea(overrides.value, area));
    const url = computed(() => layer.value?.url || null);
    const resolved = useResolvedThemeAsset(url);
    const presets = [{ label: 'Default', src: '', opacity: 0 }];
    const previewStyle = computed(() => {
        const fit = layer.value?.fit;
        const variable = details.cssVariable;
        return {
            backgroundImage: resolved.value ? `url("${resolved.value}")` : `var(${variable})`,
            backgroundRepeat: layer.value?.repeat ?? `var(${variable}-repeat)`,
            backgroundSize: fit ? 'cover' : fit === false || layer.value?.sizePx !== undefined
                ? `${local[area].sizePx}px` : `var(${variable}-size)`,
            backgroundPosition: 'center',
        } as const;
    });

    return computed(() => ({
        key: area,
        title: BACKGROUND_AREA_LABELS[area],
        ...details,
        ...local[area],
        url: url.value,
        repeat: layer.value?.repeat || 'repeat',
        fit: layer.value?.fit ?? false,
        color: layer.value?.color || '',
        previewStyle: previewStyle.value,
        presets,
        sourceLabel: layer.value?.url === null ? 'No image' : url.value ? 'Custom image' : details.emptyLabel,
    }));
});
const layerEditors = computed(() => editors.map((editor) => editor.value));

const activeLayer = computed(
    () =>
        layerEditors.value.find((layer) => layer.key === activeLayerKey.value) ??
        layerEditors.value[0]!
);

function toggleBackgrounds() {
    set({ backgrounds: { enabled: !bgEnabled.value } });
}

function showUploadError(description: string) {
    toast.add({
        title: 'Background image not applied',
        description,
        color: 'error',
    });
}

async function applyChosenImage(which: BackgroundArea, hash: string) {
    const selection = beginSelection(which);
    try {
        const meta = await getBackgroundImageMeta(hash);
        if (!selection.current()) return;
        if (!meta) return showUploadError('That image is no longer in this workspace.');
        selection.apply(hash);
    } catch {
        if (selection.current()) showUploadError('Could not read that image.');
    }
}

// File upload handler with security validation
async function handleLayerUpload(file: File, which: BackgroundArea) {
    const selection = beginSelection(which);
    try {
        const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
        if (!selection.current()) return;
        const validation = validateBackgroundImageFile({
            type: file.type,
            size: file.size,
            header,
        });
        if (!validation.ok) {
            showUploadError(backgroundImageValidationMessage(validation.reason));
            if (import.meta.dev) {
                console.error('[BackgroundLayersSection] Upload rejected:', {
                    reason: validation.reason,
                    type: file.type || '(empty)',
                    size: file.size,
                    maxBytes: MAX_BACKGROUND_IMAGE_BYTES,
                });
            }
            return;
        }

        // Normalize MIME when Finder/macOS leaves File.type empty or wrong.
        const uploadFile =
            file.type === validation.mime
                ? file
                : new File([file], file.name || 'upload', {
                      type: validation.mime,
                      lastModified: file.lastModified,
                  });

        const meta = await createOrRefFile(
            uploadFile,
            uploadFile.name || 'upload',
            { assertCurrent: selection.assertCurrent }
        );
        if (!selection.current()) return;
        selection.apply(meta.hash);

        if (import.meta.dev) {
            console.log(
                '[BackgroundLayersSection] Image saved:',
                meta.hash.slice(0, 8)
            );
        }
    } catch (e: unknown) {
        if (!selection.current()) return;
        const message = presentError(e, { fallbackMessage: 'Please try again.' }).message;
        showUploadError(message);
        console.error('[BackgroundLayersSection] Upload failed:', message);
    }
}

</script>

<style scoped>
.background-studio {
    width: 100%;
    max-width: 74rem;
    margin-inline: auto;
    --background-editor-accent: var(--md-primary);
    --background-editor-on-accent: var(--md-on-primary);
    --background-editor-accent-container: var(--md-primary-container);
    --background-editor-on-accent-container: var(--md-on-primary-container);
    --background-editor-subtle: var(
        --md-surface-container-low,
        var(--md-surface)
    );
    --background-editor-border: var(
        --md-outline-variant,
        var(--md-border-color)
    );
}
.background-studio-header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem 1.5rem;
}
.background-studio-header .dashboard-section-title {
    font-size: 1.25rem;
    font-weight: 650;
}
.background-studio-header .supporting-text {
    max-width: 68ch;
    font-size: 0.8125rem;
}
.background-toggle {
    position: relative;
    display: flex;
    min-height: 2.25rem;
    align-items: center;
    gap: 0.5rem;
    padding: 0.25rem 0;
    color: var(--md-on-surface);
    cursor: pointer;
    font-size: 0.8rem;
    font-weight: 600;
    user-select: none;
}
.background-toggle input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
}
.background-toggle-track {
    position: relative;
    display: block;
    width: 2.4rem;
    height: 1.35rem;
    background: var(--background-editor-border);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: 999px;
    transition: background-color var(--app-motion-duration-fast, 120ms)
        var(--app-motion-easing-standard, ease);
}
.background-toggle-thumb {
    position: absolute;
    top: 50%;
    left: 0.16rem;
    width: 0.9rem;
    height: 0.9rem;
    background: var(--md-on-primary);
    border-radius: 50%;
    transform: translateY(-50%);
    transition: translate var(--app-motion-duration-fast, 100ms)
        var(--app-motion-easing-standard, cubic-bezier(0, 0, 0.2, 1));
}
.background-toggle input:checked + .background-toggle-track {
    background: var(--background-editor-accent);
}
.background-toggle input:checked + .background-toggle-track .background-toggle-thumb {
    translate: 1.02rem 0;
}
.background-toggle input:focus-visible + .background-toggle-track {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--background-editor-accent));
    outline-offset: var(--app-focus-ring-offset, 2px);
}
.message-button-settings {
    display: grid;
    min-width: 0;
    gap: 0.5rem;
    margin-top: 1.25rem;
    padding-top: 1rem;
    border-top: var(--md-border-width) solid var(--background-editor-border);
}
.message-button-title {
    font-size: 1.0625rem;
    font-weight: 650;
}
.message-button-settings .supporting-text {
    max-width: 68ch;
    font-size: 0.8125rem;
}
.message-button-toggle {
    justify-content: space-between;
    gap: 1rem;
}
.message-button-copy {
    display: flex;
    min-width: 0;
    flex-direction: column;
}
.message-button-copy small {
    max-width: 60ch;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 0.75rem;
    font-weight: 400;
}
.background-workspace {
    display: grid;
    min-width: 0;
    gap: 1.25rem;
    margin-top: 1rem;
    padding-top: 0.8rem;
    border-top: var(--md-border-width) solid var(--background-editor-border);
}
.background-layer-list {
    min-width: 0;
}
.background-list-label {
    margin-bottom: 0.35rem;
    padding: 0.35rem 0.65rem;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 0.7rem;
    font-weight: 700;
    letter-spacing: 0.1em;
    text-transform: uppercase;
}
.background-layer-item {
    display: grid;
    width: 100%;
    min-height: 4.25rem;
    grid-template-columns: 4.5rem minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.75rem;
    padding: 0.55rem 0.65rem;
    color: var(--md-on-surface);
    text-align: left;
    background: transparent;
    border: 0;
    border-radius: var(--md-border-radius-small);
    cursor: pointer;
}
.background-layer-item:hover {
    background: var(--background-editor-subtle);
}
.background-layer-item.active {
    color: var(--background-editor-on-accent-container);
    background: var(--background-editor-accent-container);
    box-shadow: inset var(--md-border-width-strong) 0 0
        var(--background-editor-accent);
}
.background-layer-item:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--background-editor-accent));
    outline-offset: calc(-1 * var(--app-focus-ring-width, 2px));
}
.background-layer-thumb {
    position: relative;
    display: block;
    width: 4.5rem;
    height: 3rem;
    overflow: hidden;
    background: var(--background-editor-subtle);
    border: var(--md-border-width) solid var(--background-editor-border);
    border-radius: var(--md-border-radius-small);
}
.background-layer-thumb > span {
    position: absolute;
    inset: 0;
}
.background-layer-copy {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 0.15rem;
}
.background-layer-copy strong {
    overflow: hidden;
    font-size: 0.85rem;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.background-layer-copy small {
    overflow: hidden;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 0.68rem;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.background-layer-item.active .background-layer-copy small {
    color: inherit;
    opacity: 0.78;
}
@media (max-width: 520px) {
    .background-layer-item {
        grid-template-columns: 3.5rem minmax(0, 1fr) auto;
    }
    .background-layer-thumb {
        width: 3.5rem;
        height: 2.5rem;
    }
}
@media (min-width: 920px) {
    .background-workspace {
        grid-template-columns: minmax(16rem, 0.72fr) minmax(24rem, 1.28fr);
        align-items: start;
    }
    .background-inspector {
        padding-left: 1.25rem;
        border-left: var(--md-border-width) solid var(--background-editor-border);
    }
}
</style>
