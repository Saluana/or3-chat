<template>
    <UModal
        v-theme="'shell.tab-switcher'"
        v-bind="modalBind"
        v-model:open="open"
        fullscreen
        title="Open tabs"
        description="Switch, close, or open another workspace tab."
        :content="dialogContent"
        data-testid="workspace-tab-switcher"
        @after:leave="releaseClosingList"
    >
        <template #title>
            <span class="workspace-tab-switcher-heading">
                <span class="workspace-tab-switcher-title">Open tabs</span>
                <UBadge color="neutral" variant="soft" size="sm" class="workspace-tab-switcher-count" aria-hidden="true">
                    {{ tabs.length }}
                </UBadge>
            </span>
        </template>
        <template #close>
            <UButton
                v-theme="'shell.tab-close'"
                v-bind="closeHeaderButtonProps"
                class="theme-btn"
                square
                :icon="closeIcon"
                aria-label="Close"
                title="Close"
            />
        </template>

        <template #body>
            <div class="workspace-tab-switcher-search">
                <UInput
                    v-model="query"
                    v-theme="'shell.tab-switcher-search'"
                    v-bind="searchInputProps"
                    :icon="searchIcon"
                    placeholder="Search open tabs"
                    aria-label="Search open tabs"
                    autocomplete="off"
                    :autofocus="!isMobile"
                />
            </div>
            <div class="workspace-tab-switcher-sort-row">
                <USelectMenu
                    v-model="sortId"
                    v-theme="'shell.tab-switcher-sort'"
                    v-bind="sortSelectProps"
                    :items="sortOptions"
                    value-key="id"
                    label-key="label"
                    :icon="sortIcon"
                    :search-input="false"
                    aria-label="Sort open tabs"
                    class="workspace-tab-switcher-sort"
                />
            </div>

            <button
                v-if="canReopenClosed"
                type="button"
                class="workspace-tab-switcher-reopen"
                @click="emit('reopen-closed')"
            >
                Reopen closed tab
            </button>

            <div
                class="workspace-tab-switcher-list"
                role="listbox"
                aria-label="Open workspace tabs"
            >
                <div
                    v-for="tab in displayedTabs"
                    :key="tab.id"
                    class="workspace-tab-switcher-card"
                    :class="{ 'is-active': tab.id === displayedActiveTabId }"
                >
                    <button
                        v-theme="
                            tab.id === displayedActiveTabId
                                ? 'shell.tab-active'
                                : 'shell.tab'
                        "
                        type="button"
                        role="option"
                        class="workspace-tab-switcher-option"
                        :aria-selected="tab.id === displayedActiveTabId"
                        @touchstart.passive="selectTabTouch.onTouchstart"
                        @touchmove.passive="selectTabTouch.onTouchmove"
                        @touchcancel="selectTabTouch.onTouchcancel"
                        @touchend="selectTabTouch.onTouchend($event, tab.id)"
                        @click="activate(tab.id)"
                    >
                        <span class="workspace-tab-switcher-icon-wrap">
                            <AppIcon
                                :image="props.imageByTabId?.get(tab.id)"
                                :icon="iconFor(tab)"
                                class="workspace-tab-switcher-icon"
                            />
                        </span>
                        <span class="workspace-tab-switcher-option-text">
                            <span class="workspace-tab-switcher-option-title">
                                {{ tabTitlesById.get(tab.id) }}
                            </span>
                            <span class="workspace-tab-switcher-option-kind">
                                {{ workspaceTabKindLabel(tab) }}
                                <template v-if="statusLabel(tab.id)">
                                    · {{ statusLabel(tab.id) }}
                                </template>
                            </span>
                            <span class="workspace-tab-switcher-option-opened">
                                {{
                                    workspaceTabOpenedLabel(tab.lastActivatedAt)
                                }}
                            </span>
                        </span>
                    </button>
                    <UButton
                        v-bind="closeRowButtonProps"
                        square
                        :icon="closeIcon"
                        :aria-label="`Close ${tabTitlesById.get(tab.id)}`"
                        :title="`Close ${tabTitlesById.get(tab.id)}`"
                        @click.stop="emit('close', tab.id)"
                    />
                </div>

                <p
                    v-if="displayedTabs.length === 0"
                    class="workspace-tab-switcher-empty"
                >
                    No open tabs match “{{ query.trim() }}”.
                </p>
            </div>
        </template>

        <template #footer>
            <div class="workspace-tab-switcher-actions">
                <UButton
                    v-theme="'shell.tab-switcher-new'"
                    v-bind="newTabButtonProps"
                    :icon="newTabIcon"
                    class="workspace-tab-switcher-action workspace-tab-switcher-action--new theme-btn"
                    block
                    @click="onNewTab"
                >
                    New tab
                </UButton>
                <UButton
                    v-theme="'shell.tab-switcher-done'"
                    v-bind="doneButtonProps"
                    class="workspace-tab-switcher-action workspace-tab-switcher-action--done theme-btn"
                    block
                    @click="open = false"
                >
                    Done
                </UButton>
            </div>
        </template>
    </UModal>
</template>

<script setup lang="ts">
import { useTouchActivation } from '~/composables/ui/useTouchActivation';
import { useDialogFocus } from '~/composables/ui/useDialogFocus';
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { isMobile } from '~/state/global';
import type { ButtonProps } from '@nuxt/ui';
import type { WorkspaceTab, WorkspaceTabStatus } from '~/core/workspace-tabs/types';
import {
    WORKSPACE_TAB_SORT_OPTIONS,
    sortWorkspaceTabs,
    workspaceTabKindLabel,
    workspaceTabOpenedLabel,
    workspaceTabStatusDescription,
    workspaceTabTitles,
    type WorkspaceTabSortId,
} from '~/core/workspace-tabs/display';
import { useIcon } from '~/composables/useIcon';
import { useWorkspaceTabIcon } from '~/composables/core/useWorkspaceTabIcon';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import AppIcon from '~/components/ui/AppIcon.vue';

const props = withDefaults(
    defineProps<{
        tabs: readonly WorkspaceTab[];
        activeTabId: string;
        statusByTabId?: ReadonlyMap<string, WorkspaceTabStatus>;
        iconByTabId?: ReadonlyMap<string, string | undefined>;
        imageByTabId?: ReadonlyMap<string, string | undefined>;
        canReopenClosed?: boolean;
    }>(),
    {
        statusByTabId: undefined,
        iconByTabId: undefined,
        imageByTabId: undefined,
        canReopenClosed: false,
    }
);

const emit = defineEmits<{
    activate: [tabId: string];
    close: [tabId: string];
    'new-tab': [];
    'reopen-closed': [];
}>();

const open = defineModel<boolean>('open', { required: true });
const query = ref('');
const sortId = ref<WorkspaceTabSortId>('recent');
const sortOptions = [...WORKSPACE_TAB_SORT_OPTIONS];

const tabTitlesById = computed(() => workspaceTabTitles(props.tabs));
const tabIcon = useWorkspaceTabIcon();
const closeIcon = useIcon('shell.pane.close');
const newTabIcon = useIcon('shell.tab.new');
const searchIcon = useIcon('shell.tabs.search');
const sortIcon = useIcon('ui.sort');

function shellOverrides(component: string, identifier: string) {
    return useThemeOverrides({ component, context: 'shell', identifier, isNuxtUI: true });
}

const modalProps = shellOverrides('modal', 'shell.tab-switcher');
const dialogContent = useDialogFocus(undefined, () => 'fullscreen', { keepPhoneHeight: true });

/** Keep surface chrome even when a theme paints default modal headers primary. */
const switcherModalUi = {
    content:
        'workspace-tab-switcher !bg-[var(--md-surface)] !text-[var(--md-on-surface)] !divide-[color:var(--md-border-color)]',
    header:
        'workspace-tab-switcher-header-slot relative flex shrink-0 w-full items-center justify-between gap-2 !border-b !border-[color:var(--md-border-color)] !bg-[var(--md-surface)] !text-[var(--md-on-surface)] px-4 sm:px-5 pt-[max(0.55rem,env(safe-area-inset-top))] min-h-[2.75rem]',
    title: '!text-[var(--md-on-surface)]',
    description: 'sr-only!',
    wrapper: 'min-w-0 flex-1',
    body: 'workspace-tab-switcher-body min-h-0 !bg-[var(--md-surface)] !text-[var(--md-on-surface)] px-4 sm:px-5',
    footer:
        'workspace-tab-switcher-footer shrink-0 !border-t !border-[color:var(--md-border-color)] !bg-[var(--md-surface)] px-4 sm:px-5 pt-2.5 pb-[max(0.7rem,var(--dialog-safe-area-bottom,env(safe-area-inset-bottom)))]',
    close: '!text-[var(--md-on-surface)]',
};

const modalBind = computed(() => {
    const overrides = (modalProps.value || {}) as Record<string, unknown>;
    const { ui: _ignoredUi, ...rest } = overrides;
    // Intentionally replace theme modal chrome (e.g. retro primary headers)
    // with surface tokens so this shell stays readable in every theme.
    return {
        ...rest,
        ui: switcherModalUi,
    };
});

const closeOverrides = shellOverrides('button', 'shell.tab-close');
function mergeThemeButton(
    base: Record<string, unknown>,
    overrides: Record<string, unknown> | null | undefined
) {
    const next = (overrides || {}) as {
        class?: string;
        ui?: { base?: string } & Record<string, unknown>;
    };
    return {
        ...base,
        ...next,
        class: [base.class, next.class].filter(Boolean).join(' '),
        ui: {
            ...((base.ui as Record<string, unknown>) || {}),
            ...(next.ui || {}),
            base: ['theme-btn', (base.ui as { base?: string } | undefined)?.base, next.ui?.base]
                .filter(Boolean)
                .join(' '),
        },
    };
}

function chromeButton(overrides: ReturnType<typeof shellOverrides>, defaults: Pick<ButtonProps, 'color' | 'variant' | 'size'>) {
    return computed(() => mergeThemeButton(
        { ...defaults, class: 'theme-btn', ui: { base: 'theme-btn' } },
        overrides.value
    ));
}

const closeHeaderButtonProps = chromeButton(closeOverrides, { color: 'neutral', variant: 'ghost', size: 'sm' });
/**
 * Row close stays a quiet secondary action — no theme-btn chrome (border/shadow),
 * and size forced past shell.tab-close defaults.
 */
const closeRowButtonProps = computed(() => {
    const merged = mergeThemeButton(
        {
            color: 'neutral' as const,
            variant: 'ghost' as const,
            size: 'xs' as const,
            class: 'workspace-tab-switcher-close',
            ui: {
                base: 'workspace-tab-switcher-close',
                leadingIcon: 'h-3! w-3!',
            },
        },
        closeOverrides.value
    );
    const mergedUi = (merged.ui || {}) as Record<string, unknown>;
    return {
        ...merged,
        size: 'xs' as const,
        square: true,
        // Drop theme-btn / outline classes inherited from shell.tab-close.
        class: 'workspace-tab-switcher-close',
        ui: {
            ...mergedUi,
            base: [
                'workspace-tab-switcher-close',
                'h-6!',
                'w-6!',
                'min-h-6!',
                'min-w-6!',
                'max-h-6!',
                'max-w-6!',
                'p-0!',
                'border-0!',
                'shadow-none!',
                'bg-transparent!',
                '[--tw-shadow:none]!',
                'ring-0!',
            ].join(' '),
            leadingIcon: 'h-3! w-3!',
        },
    };
});

const searchInputOverrides = shellOverrides('input', 'shell.tab-switcher-search');
const searchInputProps = computed(() => {
    const overrides = (searchInputOverrides.value || {}) as Record<
        string,
        unknown
    >;
    const overrideUi = (overrides.ui || {}) as Record<string, unknown>;
    return {
        ...overrides,
        color: 'neutral' as const,
        variant: 'soft' as const,
        size: 'lg' as const,
        class: ['w-full', overrides.class].filter(Boolean).join(' '),
        ui: {
            ...overrideUi,
            root: ['w-full', overrideUi.root].filter(Boolean).join(' '),
            base: [
                'workspace-tab-switcher-search-input',
                'w-full',
                overrideUi.base,
            ]
                .filter(Boolean)
                .join(' '),
        },
    };
});

const sortSelectOverrides = shellOverrides('selectmenu', 'shell.tab-switcher-sort');
const sortSelectProps = computed(() => ({
    ...sortSelectOverrides.value,
    color: 'neutral' as const,
    variant: 'soft' as const,
    size: 'md' as const,
}));

const newTabButtonProps = chromeButton(
    shellOverrides('button', 'shell.tab-switcher-new'),
    { color: 'neutral', variant: 'outline', size: 'lg' }
);
const doneButtonProps = chromeButton(
    shellOverrides('button', 'shell.tab-switcher-done'),
    { color: 'primary', variant: 'solid', size: 'lg' }
);

const sortedTabs = computed(() =>
    sortWorkspaceTabs(props.tabs, sortId.value)
);

const filteredTabs = computed(() => {
    const needle = query.value.trim().toLowerCase();
    if (!needle) return sortedTabs.value;
    return sortedTabs.value.filter((tab) => {
        const haystack = [
            tabTitlesById.value.get(tab.id),
            workspaceTabKindLabel(tab),
            tab.resource.kind,
        ]
            .join(' ')
            .toLowerCase();
        return haystack.includes(needle);
    });
});

// While the dialog animates closed, keep showing the list it closed with:
// activating a tab re-sorts "recent" and clearing the search would refill the
// list underneath the leave animation. The query resets after the dialog has
// left, or just before it opens again.
const closingList = shallowRef<{ tabs: readonly WorkspaceTab[]; activeTabId: string }>();
const shownClosingList = computed(() => open.value ? undefined : closingList.value);
const displayedTabs = computed(() => shownClosingList.value?.tabs ?? filteredTabs.value);
const displayedActiveTabId = computed(() => shownClosingList.value?.activeTabId ?? props.activeTabId);
function freezeClosingList(): void {
    const frozen = { tabs: filteredTabs.value, activeTabId: props.activeTabId };
    closingList.value = frozen;
    // A host that kept the dialog open must not leave a stale list behind.
    void nextTick(() => {
        if (open.value && closingList.value === frozen) closingList.value = undefined;
    });
}
function releaseClosingList(): void {
    if (open.value) return;
    closingList.value = undefined;
    query.value = '';
}

watch(open, (isOpen) => {
    if (isOpen) {
        closingList.value = undefined;
        query.value = '';
    } else if (!closingList.value) {
        // Escape, Done or the overlay; activate() and onNewTab() froze already.
        freezeClosingList();
    }
}, { flush: 'sync' });

function iconFor(tab: WorkspaceTab): string {
    return tabIcon(tab, props.iconByTabId?.get(tab.id));
}

function statusFor(tabId: string): WorkspaceTabStatus {
    return props.statusByTabId?.get(tabId) ?? 'idle';
}

function statusLabel(tabId: string): string {
    return workspaceTabStatusDescription(statusFor(tabId));
}

const selectTabTouch = useTouchActivation((id: string) => activate(id));

function activate(tabId: string): void {
    // Snapshot before the host re-sorts the tabs in response.
    freezeClosingList();
    emit('activate', tabId);
    open.value = false;
}

function onNewTab(): void {
    freezeClosingList();
    emit('new-tab');
    open.value = false;
}
</script>

<style scoped>
:deep(.workspace-tab-switcher-header-slot) {
    background: var(--md-surface) !important;
    color: var(--md-on-surface) !important;
    border-bottom: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid var(--md-border-color) !important;
}
:deep(.workspace-tab-switcher-body),
:deep(.workspace-tab-switcher-footer) {
    background: var(--md-surface) !important;
    color: var(--md-on-surface) !important;
}
.workspace-tab-switcher-heading {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    min-width: 0;
}
.workspace-tab-switcher-title {
    margin: 0;
    font-size: 1.35rem;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: -0.02em;
    color: var(--md-on-surface);
}
.workspace-tab-switcher-count {
    border-radius: var(--app-radius-pill, 999px);
}
.workspace-tab-switcher-search {
    width: 100%;
    min-width: 0;
    margin: 0 0 0.5rem;
}
.workspace-tab-switcher-search :deep([data-slot='root']),
.workspace-tab-switcher-search :deep(.workspace-tab-switcher-search-input) {
    width: 100%;
}
.workspace-tab-switcher-search :deep(.workspace-tab-switcher-search-input) {
    border-radius: var(--md-border-radius-small, var(--md-border-radius, 0.75rem));
    border: var(--md-border-width, 1px) solid var(--md-border-color);
    background: var(--md-surface-variant);
    color: var(--md-on-surface);
    box-shadow: none;
}
.workspace-tab-switcher-sort-row {
    width: 100%;
    margin: 0 0 0.65rem;
}
.workspace-tab-switcher-sort {
    width: 100%;
}
.workspace-tab-switcher-sort :deep([data-slot='base']) {
    width: 100%;
    justify-content: flex-start;
    border: var(--md-border-width, 1px) solid var(--md-border-color);
    border-radius: var(--md-border-radius-small, var(--md-border-radius, 0.75rem));
    background: var(--md-surface-variant);
    color: var(--md-on-surface);
    box-shadow: none;
}
.workspace-tab-switcher-sort :deep([data-slot='value']) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.8125rem;
    color: var(--md-on-surface);
}
.workspace-tab-switcher-reopen {
    margin: -0.15rem 0.15rem 0.55rem;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--md-primary);
    font-size: 0.8125rem;
    font-weight: 600;
    text-align: left;
}
.workspace-tab-switcher-list {
    display: grid;
    gap: 0.55rem;
    min-height: 0;
    align-content: start;
}
/* List-row anatomy: icon | text | close — not a floating card panel. */
.workspace-tab-switcher-card {
    display: flex;
    align-items: center;
    gap: 0.15rem;
    min-width: 0;
    border-radius: var(--md-border-radius, 0.85rem);
    border: var(--md-border-width, 1px) solid var(--md-border-color);
    background: var(--md-surface);
    color: var(--md-on-surface);
}
.workspace-tab-switcher-card.is-active {
    border-width: var(--md-border-width-strong, var(--md-border-width, 1px));
    border-color: var(--md-primary);
    background: color-mix(in srgb, var(--md-primary) 10%, var(--md-surface));
}
.workspace-tab-switcher-option {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
    flex: 1 1 auto;
    min-height: 3.75rem;
    padding: 0.55rem 0.35rem 0.55rem 0.9rem;
    text-align: left;
    border: 0;
    border-radius: inherit;
    background: transparent;
    color: inherit;
    cursor: pointer;
}
.workspace-tab-switcher-icon-wrap {
    display: grid;
    place-items: center;
    flex: none;
    width: 1.35rem;
    height: 1.35rem;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--md-on-surface-variant);
}
.workspace-tab-switcher-card.is-active .workspace-tab-switcher-icon-wrap {
    color: var(--md-primary);
}
.workspace-tab-switcher-icon {
    width: 1.2rem;
    height: 1.2rem;
}
.workspace-tab-switcher-option-text {
    display: grid;
    gap: 0.1rem;
    min-width: 0;
    flex: 1;
    align-content: center;
}
.workspace-tab-switcher-option-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.95rem;
    font-weight: 650;
    line-height: 1.2;
    color: var(--md-on-surface);
}
.workspace-tab-switcher-option-kind,
.workspace-tab-switcher-option-opened {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.72rem;
    line-height: 1.25;
    color: var(--md-on-surface-variant);
}
.workspace-tab-switcher-close {
    /* Contain Material's absolutely positioned press layer within this button. */
    position: relative;
    inset: auto;
    isolation: isolate;
    flex: none;
    margin: 0 0.45rem 0 0;
    transform: none;
    color: var(--md-on-surface-variant);
}
.workspace-tab-switcher-empty {
    margin: 1.75rem 0.5rem;
    text-align: center;
    font-size: 0.875rem;
    color: var(--md-on-surface-variant);
}
.workspace-tab-switcher-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.65rem;
    width: 100%;
}
.workspace-tab-switcher-action {
    width: 100%;
    justify-content: center;
    border-radius: var(--md-border-radius-small, var(--md-border-radius, 0.75rem));
}
.workspace-tab-switcher-action--new {
    color: var(--md-on-surface);
    background: var(--md-surface);
    border: var(--md-border-width, 1px) solid var(--md-border-color);
}
.workspace-tab-switcher-action--done {
    color: var(--md-on-primary);
    background: var(--md-primary);
    border: var(--md-border-width, 1px) solid var(--md-primary);
}
</style>
<style>
@layer utilities {
@media (max-width: 767px), (pointer: coarse) {
    .workspace-tab-switcher[role=dialog] button { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; }
    .workspace-tab-switcher[role=dialog] [data-slot=header] button,
    .workspace-tab-switcher-card > button:last-child { min-width: calc(44px / var(--app-ui-zoom, 1)) !important; }
}
}
</style>
