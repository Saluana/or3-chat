<template>
    <div
        id="dashboard-theme-page-container"
        class="dashboard-page-frame text-sm"
    >
        <p class="dashboard-page-description">Changes save automatically.</p>

        <nav
            class="theme-studio-tabs"
            role="tablist"
            aria-label="Theme settings sections"
        >
            <button
                v-for="section in sections"
                :id="`theme-studio-tab-${section.id}`"
                :key="section.id"
                type="button"
                role="tab"
                class="theme-studio-tab"
                :class="{ active: activeSection === section.id }"
                :aria-controls="`theme-studio-panel-${section.id}`"
                :aria-selected="activeSection === section.id"
                :tabindex="activeSection === section.id ? 0 : -1"
                @click="activeSection = section.id"
                @keydown="handleTabKeydown($event, section.id)"
            >
                <UIcon :name="section.icon" class="h-4 w-4" />
                <span>{{ section.label }}</span>
            </button>
        </nav>

        <div class="or3-view-stack">
        <Transition name="or3-reveal" @before-leave="makeLeavingInert">
        <div
            :key="activeSection"
            :id="`theme-studio-panel-${activeSection}`"
            class="theme-studio-panel"
            role="tabpanel"
            :aria-labelledby="`theme-studio-tab-${activeSection}`"
            tabindex="0"
        >
            <template v-if="activeSection === 'theme'">
                <div class="flex min-w-0 flex-col gap-4">
                    <DashboardThemeModeToggle />
                    <DashboardThemeSavedThemes />
                    <DashboardThemeSelector />
                </div>
            </template>

            <DashboardThemeColorPaletteSection
                v-else-if="activeSection === 'colors'"
            />

            <DashboardThemeTypographySection
                v-else-if="activeSection === 'typography'"
            />

            <template v-else-if="activeSection === 'shape'">
                <DashboardThemeShapeSection />
                <DashboardThemeAppearanceSection />
            </template>

            <template v-else-if="activeSection === 'backgrounds'">
                <DashboardThemeBackgroundLayersSection />
            </template>

            <template v-else>
                <div class="grid gap-4 lg:grid-cols-2">
                    <DashboardThemeAccessibilitySection />
                    <DashboardThemeResetSection />
                </div>
            </template>
        </div>
        </Transition>
        </div>
    </div>
</template>

<script setup lang="ts">
import { makeLeavingInert } from '~/utils/motion';
import { nextTick, reactive, ref } from 'vue';
import { useIcon } from '#imports';

type ThemeSectionId =
    | 'theme'
    | 'colors'
    | 'typography'
    | 'shape'
    | 'backgrounds'
    | 'advanced';

const sections: ReadonlyArray<{
    id: ThemeSectionId;
    label: string;
    icon: string;
}> = reactive([
    {
        id: 'theme',
        label: 'Theme',
        icon: useIcon('ui.sparkles'),
    },
    { id: 'colors', label: 'Colors', icon: useIcon('ui.view') },
    {
        id: 'typography',
        label: 'Typography',
        icon: useIcon('editor.insert.text'),
    },
    {
        id: 'shape',
        label: 'Shape',
        icon: useIcon('ui.settings'),
    },
    {
        id: 'backgrounds',
        label: 'Backgrounds',
        icon: useIcon('dashboard.images'),
    },
    {
        id: 'advanced',
        label: 'Advanced',
        icon: useIcon('chat.tool.wrench'),
    },
] as const);

const activeSection = ref<ThemeSectionId>('theme');

async function handleTabKeydown(
    event: KeyboardEvent,
    sectionId: ThemeSectionId,
) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        return;
    }

    event.preventDefault();
    const currentIndex = sections.findIndex(({ id }) => id === sectionId);
    let nextIndex = currentIndex;

    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = sections.length - 1;
    if (event.key === 'ArrowLeft') {
        nextIndex = (currentIndex - 1 + sections.length) % sections.length;
    }
    if (event.key === 'ArrowRight') {
        nextIndex = (currentIndex + 1) % sections.length;
    }

    const nextSection = sections[nextIndex];
    if (!nextSection) return;

    activeSection.value = nextSection.id;
    await nextTick();
    document.getElementById(`theme-studio-tab-${nextSection.id}`)?.focus();
}
</script>

<style>
/* Scoped to this page: unscoped rules here leaked into other dashboard pages once loaded. */
#dashboard-theme-page-container .supporting-text {
    font-size: 0.75rem;
    line-height: 1.45;
    max-width: min(64ch, 100%);
    overflow-wrap: break-word;
}
.theme-studio-tabs {
    display: flex;
    gap: 0.25rem;
    padding: 0.3rem;
    min-width: 0;
    max-width: 100%;
    overflow-x: auto;
    overscroll-behavior-x: contain;
    color: var(--md-on-surface);
    background: var(--md-surface);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    -webkit-overflow-scrolling: touch;
    scrollbar-width: thin;
}
.theme-studio-tab {
    display: inline-flex;
    min-width: max-content;
    flex: 1 0 auto;
    align-items: center;
    justify-content: center;
    gap: 0.45rem;
    min-height: 2.65rem;
    padding: 0.55rem 0.8rem;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 0.78rem;
    font-weight: 600;
    background: transparent;
    border: var(--md-border-width) solid transparent;
    border-radius: var(--md-border-radius);
    cursor: pointer;
    transition:
        color var(--app-motion-duration-fast, 150ms)
            var(--app-motion-easing-standard, ease),
        background-color var(--app-motion-duration-fast, 150ms)
            var(--app-motion-easing-standard, ease),
        border-color var(--app-motion-duration-fast, 150ms)
            var(--app-motion-easing-standard, ease);
}
.theme-studio-tab:hover {
    color: var(--md-on-surface);
    background: var(
        --md-surface-hover,
        var(--md-surface-container-high, var(--md-surface))
    );
}
.theme-studio-tab.active {
    color: var(--md-on-primary);
    background: var(--md-primary);
    border-color: var(--md-primary);
    box-shadow: inset 0 calc(-1 * var(--md-border-width-strong)) 0
        color-mix(in srgb, var(--md-on-primary) 40%, transparent);
}
.theme-studio-tab.active:hover {
    color: var(--md-on-primary);
    background: var(--md-primary-hover, var(--md-primary));
    border-color: var(--md-primary);
}
.theme-studio-tab:focus-visible,
.theme-studio-panel:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--md-primary));
    outline-offset: var(--app-focus-ring-offset, 2px);
}
.theme-studio-panel {
    display: flex;
    flex-direction: column;
    gap: var(--app-space-section, 1rem);
    min-width: 0;
    max-width: 100%;
}
#dashboard-theme-page-container .dashboard-page-description,
#dashboard-theme-page-container .supporting-text {
    color: color-mix(
        in srgb,
        var(--md-on-surface) 88%,
        var(--md-surface)
    );
    opacity: 1;
}
@media (max-width: 759px) {
    .theme-studio-tabs {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        overflow: visible;
    }
    .theme-studio-tab {
        min-width: 0;
        padding-inline: 0.5rem;
        white-space: nowrap;
    }
    .theme-studio-tab > span {
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
    }
}
@media (min-width: 760px) {
    .theme-studio-tab {
        flex-basis: 0;
    }
}
</style>
