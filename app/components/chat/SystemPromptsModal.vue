<template>
    <AppModal
        v-bind="systemPromptsModalOverrides"
        v-model:open="open"
        size="workspace"
        close-label="Close system prompts"
        title="System Prompts"
        description="Browse, organize, edit, and apply system prompts."
    >
        <template #actions>
            <UButton
                v-if="prompts.length && view !== 'edit'"
                v-bind="headerActionButtonProps"
                class="sm:hidden"
                data-test="system-prompts-new"
                :icon="plusIcon"
                aria-label="New prompt"
                @click="createNewPrompt"
            >
                New
            </UButton>
            <UButton
                v-if="prompts.length && view !== 'edit'"
                v-bind="headerActionButtonProps"
                class="hidden sm:inline-flex"
                data-test="system-prompts-new-desktop"
                :icon="plusIcon"
                @click="createNewPrompt"
            >
                New Prompt
            </UButton>
        </template>

        <template #default>
            <div
                class="system-prompts-shell relative flex h-full min-h-0 flex-col bg-[var(--md-surface)] text-[var(--md-on-surface)]"
                data-test="system-prompts-modal"
                @keydown="handleKeydown"
            >
                <div
                    v-if="errorMessage && !deleteConfirmPrompt"
                    class="shrink-0 border-b-[length:var(--md-border-width-subtle,var(--md-border-width))] border-[var(--md-border-color)] bg-error/10 px-4 py-2 text-sm text-error"
                    role="alert"
                >
                    {{ errorMessage }}
                </div>

                <div
                    v-if="view === 'edit' && editingPromptId"
                    class="flex min-h-0 flex-1 flex-col"
                    data-test="system-prompts-editor"
                >
                    <LazyPromptsPromptEditor
                        ref="promptEditor"
                        :prompt-id="editingPromptId"
                        :select-title="editingPromptId === createdPromptId"
                        @back="stopEditing"
                        @saved="handleEditorSaved"
                    />
                </div>

                <div
                    v-else
                    class="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[220px_minmax(0,1fr)_340px] xl:grid-cols-[240px_minmax(0,1fr)_370px]"
                >
                    <aside
                        class="hidden min-h-0 flex-col overflow-y-auto border-r-[length:var(--md-border-width-subtle,var(--md-border-width))] border-[var(--md-border-color)] p-4 lg:flex"
                        aria-label="Prompt library filters"
                    >
                        <div
                            class="mb-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)]"
                        >
                            Library
                        </div>
                        <button
                            type="button"
                            :class="filterButtonClass(scope === 'all' && !selectedTag)"
                            @click="setScope('all')"
                        >
                            <UIcon :name="allIcon" class="h-4 w-4" />
                            <span>All prompts</span>
                            <span class="ml-auto tabular-nums">{{
                                prompts.length
                            }}</span>
                        </button>
                        <button
                            type="button"
                            :class="filterButtonClass(scope === 'favorites')"
                            @click="setScope('favorites')"
                        >
                            <UIcon :name="starIcon" class="h-4 w-4" />
                            <span>Favorites</span>
                            <span class="ml-auto tabular-nums">{{
                                favoriteCount
                            }}</span>
                        </button>

                        <div
                            class="my-4 border-t-[length:var(--md-border-width-subtle,var(--md-border-width))] border-[var(--md-border-color)]"
                        />
                        <div
                            class="mb-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)]"
                        >
                            Tags
                        </div>
                        <button
                            v-for="entry in tagCounts"
                            :key="entry.key"
                            type="button"
                            :class="filterButtonClass(selectedTagKey === entry.key)"
                            @click="selectTag(entry.label)"
                        >
                            <span class="truncate">{{ entry.label }}</span>
                            <span class="ml-auto tabular-nums">{{
                                entry.count
                            }}</span>
                        </button>
                        <p
                            v-if="!tagCounts.length"
                            class="px-2 text-xs text-[var(--md-on-surface-variant)]"
                        >
                            Add tags from a prompt’s detail or editor view.
                        </p>
                    </aside>

                    <section
                        class="min-h-0 min-w-0 flex-col"
                        :class="view === 'detail' ? 'hidden lg:flex' : 'flex'"
                        data-test="system-prompts-library"
                    >
                        <div
                            class="shrink-0 border-b-[length:var(--md-border-width-subtle,var(--md-border-width))] border-[var(--md-border-color)] px-3 py-3 sm:px-4"
                        >
                            <div class="flex items-center gap-2">
                                <UInput
                                    ref="searchInputRef"
                                    v-model="searchQuery"
                                    v-bind="searchInputProps"
                                    variant="modal"
                                    class="min-w-0 flex-1"
                                    data-test="system-prompts-search"
                                    :autofocus="!isMobile"
                                />
                            </div>

                            <div
                                class="mt-3 flex items-center justify-between gap-2"
                            >
                                <span
                                    class="text-xs text-[var(--md-on-surface-variant)]"
                                    aria-live="polite"
                                >
                                    {{ visiblePrompts.length }}
                                    {{
                                        visiblePrompts.length === 1
                                            ? 'prompt'
                                            : 'prompts'
                                    }}
                                </span>
                                <div class="flex items-center gap-1">
                                    <UPopover>
                                        <UButton
                                            size="sm"
                                            color="neutral"
                                            variant="ghost"
                                            :icon="filterIcon"
                                            label="Filter"
                                            class="lg:hidden"
                                            aria-label="Filter prompts"
                                        />
                                        <template #content>
                                            <div
                                                class="flex w-64 flex-col gap-1 p-2"
                                                aria-label="Prompt filters"
                                            >
                                                <button
                                                    type="button"
                                                    :class="
                                                        filterButtonClass(
                                                            scope === 'all' &&
                                                                !selectedTag
                                                        )
                                                    "
                                                    @click="setScope('all')"
                                                >
                                                    All prompts
                                                    <span class="ml-auto">{{
                                                        prompts.length
                                                    }}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    :class="
                                                        filterButtonClass(
                                                            scope ===
                                                                'favorites'
                                                        )
                                                    "
                                                    @click="
                                                        setScope('favorites')
                                                    "
                                                >
                                                    Favorites
                                                    <span class="ml-auto">{{
                                                        favoriteCount
                                                    }}</span>
                                                </button>
                                                <div
                                                    v-if="tagCounts.length"
                                                    class="my-1 border-t-[length:var(--md-border-width-subtle,var(--md-border-width))] border-[var(--md-border-color)]"
                                                />
                                                <button
                                                    v-for="entry in tagCounts"
                                                    :key="`mobile-${entry.key}`"
                                                    type="button"
                                                    :class="
                                                        filterButtonClass(
                                                            selectedTagKey ===
                                                                entry.key
                                                        )
                                                    "
                                                    @click="
                                                        selectTag(entry.label)
                                                    "
                                                >
                                                    {{ entry.label }}
                                                    <span class="ml-auto">{{
                                                        entry.count
                                                    }}</span>
                                                </button>
                                            </div>
                                        </template>
                                    </UPopover>
                                    <UDropdownMenu
                                        :items="sortMenuItems"
                                        :content="{ align: 'end' }"
                                    >
                                        <UButton
                                            size="sm"
                                            color="neutral"
                                            variant="ghost"
                                            :trailing-icon="chevronDownIcon"
                                            aria-label="Sort prompts"
                                        >
                                            {{ activeSortLabel }}
                                        </UButton>
                                    </UDropdownMenu>
                                </div>
                            </div>
                        </div>

                        <div class="min-h-0 flex-1 overflow-y-auto p-2 max-sm:pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:p-3">
                            <div
                                v-if="loading"
                                class="flex h-full items-center justify-center text-sm text-[var(--md-on-surface-variant)]"
                            >
                                Loading prompts…
                            </div>
                            <div
                                v-else-if="!visiblePrompts.length"
                                class="flex h-full min-h-64 flex-col items-center justify-center p-8 text-center"
                            >
                                <UIcon
                                    :name="promptIcon"
                                    class="mb-3 h-10 w-10 opacity-40"
                                />
                                <h3 class="m-0 text-base font-semibold">
                                    {{
                                        prompts.length
                                            ? 'No matching prompts'
                                            : 'No system prompts yet'
                                    }}
                                </h3>
                                <p
                                    class="mb-4 mt-1 max-w-sm text-sm text-[var(--md-on-surface-variant)]"
                                >
                                    {{
                                        prompts.length
                                            ? 'Try a different search or filter.'
                                            : 'Create your first prompt to customize AI behavior.'
                                    }}
                                </p>
                                <UButton
                                    v-if="!prompts.length"
                                    v-bind="newPromptButtonProps"
                                    @click="createNewPrompt"
                                >
                                    Create prompt
                                </UButton>
                            </div>

                            <div v-else class="flex flex-col gap-2">
                                <article
                                    v-for="prompt in visiblePrompts"
                                    :key="prompt.id"
                                    class="group cursor-pointer rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[var(--md-border-color)] p-3 transition-colors hover:bg-[var(--md-surface-hover)] sm:p-3.5"
                                    :class="
                                        prompt.id === currentActivePromptId
                                            ? 'shadow-[inset_3px_0_0_0_var(--md-primary)]'
                                            : prompt.id === selectedPromptId
                                              ? 'bg-[var(--md-surface-container-low)]'
                                              : 'bg-[var(--md-surface)]'
                                    "
                                    :data-test="`system-prompt-row-${prompt.id}`"
                                    tabindex="0"
                                    @click="selectPromptForDetail(prompt.id)"
                                    @keydown.enter.self="
                                        selectPromptForDetail(prompt.id)
                                    "
                                >
                                    <div
                                        class="flex items-start justify-between gap-2"
                                    >
                                        <div class="min-w-0 flex-1">
                                            <h3
                                                class="m-0 truncate font-vt323 text-sm font-semibold leading-tight"
                                            >
                                                {{
                                                    prompt.title ||
                                                    'Untitled Prompt'
                                                }}
                                            </h3>
                                            <div
                                                v-if="
                                                    prompt.id ===
                                                        defaultPromptId ||
                                                    prompt.id ===
                                                        currentActivePromptId
                                                "
                                                class="mt-1.5 flex flex-wrap items-center gap-1.5"
                                            >
                                                <span
                                                    v-if="
                                                        prompt.id ===
                                                        defaultPromptId
                                                    "
                                                    class="rounded-full bg-[var(--md-surface-variant)] px-2 py-0.5 text-[10px] font-medium text-[var(--md-on-surface-variant)]"
                                                >
                                                    Default
                                                </span>
                                                <span
                                                    v-if="
                                                        prompt.id ===
                                                        currentActivePromptId
                                                    "
                                                    class="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--md-primary)_10%,transparent)] px-2 py-0.5 text-[10px] font-medium text-[var(--md-primary)]"
                                                >
                                                    <UIcon
                                                        :name="checkIcon"
                                                        class="h-3 w-3"
                                                    />
                                                    Active
                                                </span>
                                            </div>
                                        </div>
                                        <div
                                            class="-mr-1 -mt-0.5 flex shrink-0 items-center gap-0.5"
                                        >
                                            <button
                                                type="button"
                                                class="rounded p-1.5 transition"
                                                :class="
                                                    prompt.favorite
                                                        ? 'text-warning hover:text-warning/90'
                                                        : 'text-[var(--md-on-surface-variant)] opacity-50 hover:opacity-100'
                                                "
                                                :aria-label="
                                                    prompt.favorite
                                                        ? 'Remove from favorites'
                                                        : 'Add to favorites'
                                                "
                                                :aria-pressed="
                                                    prompt.favorite
                                                "
                                                @click.stop="
                                                    toggleFavorite(prompt)
                                                "
                                            >
                                                <UIcon
                                                    :name="
                                                        prompt.favorite
                                                            ? starFilledIcon
                                                            : starIcon
                                                    "
                                                    class="h-[18px] w-[18px]"
                                                />
                                            </button>
                                            <UPopover :open="promptActionsId === prompt.id" @update:open="promptActionsId = $event ? prompt.id : null">
                                                <button
                                                    type="button"
                                                    class="rounded p-1.5 text-[var(--md-on-surface-variant)] opacity-50 transition hover:opacity-100"
                                                    aria-label="Prompt actions"
                                                    @click.stop
                                                >
                                                    <UIcon
                                                        :name="moreIcon"
                                                        class="h-[18px] w-[18px]"
                                                    />
                                                </button>
                                                <template #content>
                                                    <div
                                                        class="or3-action-menu flex w-52 flex-col p-1"
                                                    >
                                                        <UButton
                                                            variant="ghost"
                                                            color="neutral"
                                                            class="justify-start whitespace-nowrap"
                                                            :icon="editIcon"
                                                            @click="
                                                                startEditing(
                                                                    prompt.id
                                                                )
                                                            "
                                                        >
                                                            Edit
                                                        </UButton>
                                                        <UButton
                                                            variant="ghost"
                                                            color="neutral"
                                                            class="justify-start whitespace-nowrap"
                                                            :icon="
                                                                prompt.id ===
                                                                defaultPromptId
                                                                    ? clearIcon
                                                                    : defaultIcon
                                                            "
                                                            @click="
                                                                toggleDefault(
                                                                    prompt.id
                                                                )
                                                            "
                                                        >
                                                            {{
                                                                prompt.id ===
                                                                defaultPromptId
                                                                    ? 'Clear default'
                                                                    : 'Set default'
                                                            }}
                                                        </UButton>
                                                        <UButton
                                                            variant="ghost"
                                                            color="error"
                                                            class="justify-start whitespace-nowrap"
                                                            :icon="trashIcon"
                                                            @click="
                                                                requestDeletePrompt(
                                                                    prompt.id
                                                                )
                                                            "
                                                        >
                                                            Delete
                                                        </UButton>
                                                    </div>
                                                </template>
                                            </UPopover>
                                        </div>
                                    </div>

                                    <p
                                        class="mb-0 mt-1.5 line-clamp-2 text-xs text-[var(--md-on-surface-variant)]"
                                    >
                                        {{
                                            promptExcerpt(prompt) ||
                                            'No prompt content yet.'
                                        }}
                                    </p>
                                    <div
                                        class="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-[var(--md-on-surface-variant)] opacity-80"
                                    >
                                        <span
                                            >Updated
                                            {{
                                                formatDate(prompt.updated_at)
                                            }}</span
                                        >
                                        <span aria-hidden="true">·</span>
                                        <span
                                            >{{
                                                tokenCounts[prompt.id] || 0
                                            }}
                                            tokens (est.)</span
                                        >
                                        <template v-if="prompt.tags.length">
                                            <span aria-hidden="true">·</span>
                                            <span class="truncate">{{
                                                prompt.tags.join(', ')
                                            }}</span>
                                        </template>
                                    </div>
                                </article>
                            </div>
                        </div>
                    </section>

                    <aside
                        class="min-h-0 flex-col border-l-[length:var(--md-border-width-subtle,var(--md-border-width))] border-[var(--md-border-color)]"
                        :class="view === 'detail' ? 'flex' : 'hidden lg:flex'"
                        data-test="system-prompts-detail"
                    >
                        <template v-if="selectedPrompt">
                            <div
                                class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 sm:p-5"
                            >
                                <button
                                    type="button"
                                    class="mb-3 inline-flex w-fit items-center gap-1 text-sm text-[var(--md-on-surface-variant)] lg:hidden"
                                    @click="view = 'library'"
                                >
                                    <UIcon
                                        :name="backIcon"
                                        class="h-4 w-4"
                                    />
                                    Back to prompts
                                </button>

                                <div class="flex items-start gap-2">
                                    <div class="min-w-0 flex-1">
                                        <h3
                                            class="m-0 font-vt323 text-base font-semibold leading-tight"
                                        >
                                            {{
                                                selectedPrompt.title ||
                                                'Untitled Prompt'
                                            }}
                                        </h3>
                                        <p
                                            class="mb-0 mt-2 text-sm text-[var(--md-on-surface-variant)]"
                                        >
                                            {{
                                                promptExcerpt(selectedPrompt) ||
                                                'No prompt content yet.'
                                            }}
                                        </p>
                                    </div>
                                    <UButton
                                        v-bind="iconButtonProps"
                                        :icon="
                                            selectedPrompt.favorite
                                                ? starFilledIcon
                                                : starIcon
                                        "
                                        :aria-label="
                                            selectedPrompt.favorite
                                                ? 'Remove from favorites'
                                                : 'Add to favorites'
                                        "
                                        :aria-pressed="selectedPrompt.favorite"
                                        @click="toggleFavorite(selectedPrompt)"
                                    />
                                </div>

                                <div
                                    class="mt-5 text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)]"
                                >
                                    Prompt preview
                                </div>
                                <div
                                    class="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[var(--md-border-color)] p-3 text-sm leading-relaxed"
                                >
                                    {{
                                        promptText(selectedPrompt) ||
                                        'This prompt is empty.'
                                    }}
                                </div>

                                <dl
                                    class="mt-5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-3 text-sm"
                                >
                                    <dt
                                        class="text-[var(--md-on-surface-variant)]"
                                    >
                                        Updated
                                    </dt>
                                    <dd class="m-0 text-right">
                                        {{
                                            formatDate(
                                                selectedPrompt.updated_at
                                            )
                                        }}
                                    </dd>
                                    <dt
                                        class="text-[var(--md-on-surface-variant)]"
                                    >
                                        Tokens (est.)
                                    </dt>
                                    <dd class="m-0 text-right">
                                        {{
                                            tokenCounts[selectedPrompt.id] || 0
                                        }}
                                    </dd>
                                    <dt
                                        class="text-[var(--md-on-surface-variant)]"
                                    >
                                        Default
                                    </dt>
                                    <dd class="m-0 text-right">
                                        {{
                                            selectedPrompt.id ===
                                            defaultPromptId
                                                ? 'Yes'
                                                : 'No'
                                        }}
                                    </dd>
                                </dl>

                                <div
                                    class="mt-5 text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)]"
                                >
                                    Tags
                                </div>
                                <div class="mt-2 flex flex-wrap gap-2">
                                    <button
                                        v-for="tag in selectedPrompt.tags"
                                        :key="tag"
                                        type="button"
                                        class="inline-flex items-center gap-1 rounded-full border border-[var(--md-border-color)] px-2.5 py-1 text-xs hover:bg-[var(--md-surface-hover)]"
                                        :aria-label="`Remove ${tag} tag`"
                                        @click="removeTag(selectedPrompt, tag)"
                                    >
                                        {{ tag }}
                                        <UIcon
                                            :name="closeIcon"
                                            class="h-3 w-3"
                                        />
                                    </button>
                                    <span
                                        v-if="!selectedPrompt.tags.length"
                                        class="text-xs text-[var(--md-on-surface-variant)]"
                                    >
                                        No tags
                                    </span>
                                </div>
                                <div class="mt-2 flex items-center gap-2">
                                    <UInput
                                        v-model="tagDraft"
                                        size="sm"
                                        class="min-w-0 flex-1"
                                        placeholder="Add a tag"
                                        aria-label="Add prompt tag"
                                        @keydown.enter="
                                            acceptEnter($event) && addTag(selectedPrompt)
                                        "
                                    />
                                    <UButton
                                        size="sm"
                                        color="neutral"
                                        variant="outline"
                                        :disabled="!tagDraft.trim()"
                                        @click="addTag(selectedPrompt)"
                                    >
                                        Add
                                    </UButton>
                                </div>

                                <div class="mt-5 flex flex-wrap gap-2">
                                    <UButton
                                        size="sm"
                                        color="neutral"
                                        variant="outline"
                                        :icon="editIcon"
                                        @click="
                                            startEditing(selectedPrompt.id)
                                        "
                                    >
                                        Edit
                                    </UButton>
                                    <UButton
                                        size="sm"
                                        color="neutral"
                                        variant="outline"
                                        :icon="defaultIcon"
                                        @click="
                                            toggleDefault(selectedPrompt.id)
                                        "
                                    >
                                        {{
                                            selectedPrompt.id ===
                                            defaultPromptId
                                                ? 'Clear default'
                                                : 'Set default'
                                        }}
                                    </UButton>
                                </div>
                            </div>

                            <div
                            class="shrink-0 border-t-[length:var(--md-border-width-subtle,var(--md-border-width))] border-[var(--md-border-color)] p-4 max-sm:pb-[max(1rem,env(safe-area-inset-bottom))]"
                            >
                                <UButton
                                    block
                                    size="md"
                                    color="primary"
                                    :disabled="!canUseInChat"
                                    :title="
                                        canUseInChat
                                            ? 'Apply this prompt to the active chat'
                                            : 'Open prompts from a chat to apply one'
                                    "
                                    data-test="system-prompts-use"
                                    @click="useSelectedPrompt"
                                >
                                    {{
                                        selectedPrompt.id ===
                                        currentActivePromptId
                                            ? 'Selected for chat'
                                            : 'Use in chat'
                                    }}
                                </UButton>
                            </div>
                        </template>

                        <div
                            v-else-if="prompts.length"
                            class="flex h-full items-center justify-center p-8 text-center text-sm text-[var(--md-on-surface-variant)]"
                        >
                            Select a prompt to see its details.
                        </div>
                    </aside>
                </div>
            </div>
        </template>
    </AppModal>
    <AppModal
        :open="!!deleteConfirmPrompt"
        title="Delete system prompt?"
        description="Remove this prompt from your library."
        @update:open="!$event && (deleteConfirmId = null)"
    >
        <p class="text-sm text-[var(--md-on-surface-variant)]">
            “{{ deleteConfirmPrompt?.title || 'Untitled Prompt' }}” will be removed from your prompt library.
        </p>
        <p v-if="errorMessage" role="alert" class="mt-3 text-sm text-error">{{ errorMessage }}</p>
        <template #footer>
            <UButton variant="ghost" size="modal" @click="deleteConfirmId = null">Cancel</UButton>
            <UButton color="error" size="modal" data-test="system-prompts-confirm-delete" @click="confirmDeletePrompt">Delete prompt</UButton>
        </template>
    </AppModal>
</template>

<script setup lang="ts">
import { acceptEnter, isComposingKey } from '~/utils/keyboard-composition';
import { isMobile } from '~/state/global';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { reportError } from '~/utils/errors';
import {
    createPrompt,
    listPrompts,
    softDeletePrompt,
    updatePrompt,
    type PromptRecord,
} from '~/db/prompts';
import {
    getThreadSystemPrompt,
    updateThreadSystemPrompt,
} from '~/db/threads';
import {
    clearPanePendingPrompt,
    getPanePendingPrompt,
    setPanePendingPrompt,
} from '~/composables/core/usePanePrompt';
import { useActivePrompt } from '~/composables/chat/useActivePrompt';
import { useDefaultPrompt } from '~/composables/chat/useDefaultPrompt';
import { useTokenizer } from '~/composables/core/useTokenizer';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import AppModal from '~/components/ui/AppModal.vue';
import { useIcon } from '~/composables/useIcon';
import type { SystemPromptsModalMode } from '~/composables/chat/useSystemPromptsModal';

const props = withDefaults(
    defineProps<{
        showModal: boolean;
        mode?: SystemPromptsModalMode;
        promptId?: string;
        threadId?: string;
        paneId?: string;
    }>(),
    { mode: 'home' }
);

const emit = defineEmits<{
    (event: 'update:showModal', value: boolean): void;
    (event: 'selected', id: string): void;
    (event: 'closed'): void;
}>();

const promptEditor = ref<{ flush(): Promise<boolean> } | null>(null);
const open = computed({
    get: () => props.showModal,
    set: (value: boolean) => {
        if (!value && promptEditor.value) void closeEditorModal(promptEditor.value);
        else emit('update:showModal', value);
    },
});

async function closeEditorModal(editor: { flush(): Promise<boolean> }) {
    const opened = openGeneration;
    if (await editor.flush() && opened === openGeneration && promptEditor.value === editor) {
        emit('update:showModal', false);
    }
}

type LibraryScope = 'all' | 'favorites';
type ModalView = 'library' | 'detail' | 'edit';
type PromptSort = 'updated' | 'title';

const prompts = ref<PromptRecord[]>([]);
const loading = ref(false);
const errorMessage = ref('');
const searchQuery = ref('');
const scope = ref<LibraryScope>('all');
const selectedTag = ref<string | null>(null);
const sort = ref<PromptSort>('updated');
const selectedPromptId = ref<string | null>(null);
const editingPromptId = ref<string | null>(null);
const view = ref<ModalView>('library');
const tagDraft = ref('');
const deleteConfirmId = ref<string | null>(null);
const promptActionsId = ref<string | null>(null);
const threadPromptId = ref<string | null>(null);
const pendingPromptId = ref<string | null>(null);
const searchInputRef = ref<{ inputRef?: HTMLInputElement } | null>(null);
let openGeneration = 0;
let promptListGeneration = 0;
let promptEditorLoadPromise: Promise<unknown> | null = null;

const { activePromptId, clearActivePrompt } = useActivePrompt();
const { defaultPromptId, setDefaultPrompt, clearDefaultPrompt } =
    useDefaultPrompt();
const { countTokensBatch } = useTokenizer();
const tokenCounts = ref<Record<string, number>>({});
let tokenCountGeneration = 0;

// A fresh open request must choose the new workspace's library and context.
// Closing alone cannot cancel an already captured list's preference repair.
const stopWorkspace = typeof window === 'undefined' ? () => undefined : subscribeActiveWorkspaceDb(() => {
    openGeneration++;
    promptListGeneration++;
    tokenCountGeneration++;
    prompts.value = [];
    selectedPromptId.value = null;
    deleteConfirmId.value = null;
    promptActionsId.value = null;
    threadPromptId.value = null;
    pendingPromptId.value = null;
    tokenCounts.value = {};
    errorMessage.value = '';
    loading.value = false;
    if (props.showModal) emit('update:showModal', false);
});

const closeIcon = useIcon('ui.close');
const allIcon = useIcon('catalog.all');
const starIcon = useIcon('catalog.star');
const starFilledIcon = useIcon('catalog.star.filled');
const filterIcon = useIcon('ui.filter');
const promptIcon = useIcon('chat.system_prompt');
const moreIcon = useIcon('ui.more');
const editIcon = useIcon('ui.edit');
const trashIcon = useIcon('ui.trash');
const checkIcon = useIcon('ui.check');
const backIcon = useIcon('shell.back');
const defaultIcon = useIcon('catalog.star');
const clearIcon = useIcon('ui.close');
const plusIcon = useIcon('ui.plus');
const chevronDownIcon = useIcon('ui.chevron.down');

const currentActivePromptId = computed(() => {
    if (props.threadId) return threadPromptId.value;
    if (props.paneId) return pendingPromptId.value ?? activePromptId.value;
    return activePromptId.value;
});

const canUseInChat = computed(
    () => Boolean(props.threadId || props.paneId)
);
const selectedPrompt = computed(
    () =>
        prompts.value.find(
            (prompt) => prompt.id === selectedPromptId.value
        ) ?? null
);
const deleteConfirmPrompt = computed(
    () =>
        prompts.value.find(
            (prompt) => prompt.id === deleteConfirmId.value
        ) ?? null
);
const favoriteCount = computed(
    () => prompts.value.filter((prompt) => prompt.favorite).length
);
const selectedTagKey = computed(
    () => selectedTag.value?.toLocaleLowerCase() ?? null
);
const tagCounts = computed(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const prompt of prompts.value) {
        for (const tag of prompt.tags) {
            const key = tag.toLocaleLowerCase();
            const entry = counts.get(key);
            if (entry) entry.count += 1;
            else counts.set(key, { label: tag, count: 1 });
        }
    }
    return [...counts.entries()]
        .map(([key, entry]) => ({ key, ...entry }))
        .sort((a, b) => a.label.localeCompare(b.label));
});

const visiblePrompts = computed(() => {
    const query = searchQuery.value.trim().toLocaleLowerCase();
    const tagKey = selectedTagKey.value;
    const filtered = prompts.value.filter((prompt) => {
        if (scope.value === 'favorites' && !prompt.favorite) return false;
        if (
            tagKey &&
            !prompt.tags.some(
                (tag) => tag.toLocaleLowerCase() === tagKey
            )
        ) {
            return false;
        }
        if (!query) return true;
        return [
            prompt.title,
            promptText(prompt),
            prompt.tags.join(' '),
            prompt.favorite ? 'favorite' : '',
        ]
            .join(' ')
            .toLocaleLowerCase()
            .includes(query);
    });
    return filtered.sort((a, b) => {
        if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
        return sort.value === 'title'
            ? a.title.localeCompare(b.title)
            : b.updated_at - a.updated_at;
    });
});

const sortMenuItems = computed(() => [
    {
        label: 'Updated',
        onSelect: () => {
            sort.value = 'updated';
        },
    },
    {
        label: 'Title A–Z',
        onSelect: () => {
            sort.value = 'title';
        },
    },
]);

const activeSortLabel = computed(() =>
    sort.value === 'title' ? 'Title A–Z' : 'Updated'
);

const systemPromptsModalOverrides = useThemeOverrides({
    component: 'modal',
    context: 'modal',
    identifier: 'modal.system-prompts',
    isNuxtUI: true,
});

const newPromptButtonProps = computed(() => ({
    size: 'sm' as const,
    color: 'primary' as const,
}));

const headerActionButtonProps = computed(() => ({
    size: 'modal' as const,
    color: 'neutral' as const,
    variant: 'ghost' as const,
}));

const iconButtonProps = computed(() => ({
    size: 'sm' as const,
    color: 'neutral' as const,
    variant: 'ghost' as const,
    square: true,
}));

const searchInputProps = computed(() => ({
    size: 'sm' as const,
    placeholder: 'Search prompts…',
    icon: useIcon('ui.search').value,
}));

function filterButtonClass(active: boolean) {
    return [
        'flex w-full items-center gap-2 rounded-[var(--md-border-radius-small,var(--md-border-radius))] px-2.5 py-2 text-left text-sm transition-colors',
        active
            ? 'bg-primary/10 font-medium text-primary'
            : 'hover:bg-[var(--md-surface-hover)]',
    ];
}

function extractText(node: unknown): string {
    if (!node) return '';
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(extractText).join('');
    if (typeof node !== 'object') return '';
    const record = node as {
        type?: unknown;
        text?: unknown;
        content?: unknown;
    };
    let text =
        record.type === 'text' && typeof record.text === 'string'
            ? record.text
            : '';
    if (Array.isArray(record.content)) {
        text += record.content.map(extractText).join('');
    }
    if (
        typeof record.type === 'string' &&
        ['paragraph', 'heading', 'listItem'].includes(record.type)
    ) {
        text += '\n';
    }
    return text;
}

function promptText(prompt: PromptRecord): string {
    return extractText(prompt.content).replace(/\n{2,}/g, '\n').trim();
}

function promptExcerpt(prompt: PromptRecord): string {
    const text = promptText(prompt);
    return text.length > 180 ? `${text.slice(0, 177).trimEnd()}…` : text;
}

function formatDate(timestamp: number): string {
    const date = new Date(timestamp * 1000);
    const options: Intl.DateTimeFormatOptions =
        date.getFullYear() === new Date().getFullYear()
            ? { month: 'short', day: 'numeric' }
            : { month: 'short', day: 'numeric', year: 'numeric' };
    return date.toLocaleDateString(undefined, options);
}

async function loadPrompts(): Promise<void> {
    const db = getDb();
    const workspaceGeneration = getWorkspaceGeneration();
    const opened = openGeneration;
    const generation = ++promptListGeneration;
    const current = () => props.showModal && opened === openGeneration &&
        generation === promptListGeneration && db === getDb() &&
        workspaceGeneration === getWorkspaceGeneration();
    if (!current()) return;
    loading.value = true;
    errorMessage.value = '';
    try {
        const nextPrompts = await listPrompts();
        if (!current()) return;
        prompts.value = nextPrompts;
        if (
            defaultPromptId.value &&
            !prompts.value.some(
                (prompt) => prompt.id === defaultPromptId.value
            )
        ) {
            await clearDefaultPrompt();
        }
        if (!current()) return;
        if (
            selectedPromptId.value &&
            !prompts.value.some(
                (prompt) => prompt.id === selectedPromptId.value
            )
        ) {
            selectedPromptId.value = null;
        }
        selectedPromptId.value ??= prompts.value[0]?.id ?? null;
    } catch (error) {
        if (!current()) return;
        errorMessage.value = reportError(error, { message: 'Failed to load prompts.', toast: false }).message;
    } finally {
        if (current()) loading.value = false;
    }
}

async function loadSelectionContext(): Promise<void> {
    const db = getDb();
    const workspaceGeneration = getWorkspaceGeneration();
    const opened = openGeneration;
    const threadId = props.threadId;
    const paneId = props.paneId;
    const selection = threadId ? await getThreadSystemPrompt(threadId) : null;
    if (!props.showModal || opened !== openGeneration || db !== getDb() ||
        workspaceGeneration !== getWorkspaceGeneration() ||
        threadId !== props.threadId || paneId !== props.paneId) return;
    threadPromptId.value = selection ?? null;
    pendingPromptId.value = paneId
        ? getPanePendingPrompt(paneId) ?? null
        : null;
}

async function initializeForOpen(): Promise<void> {
    const generation = ++openGeneration;
    view.value = 'library';
    editingPromptId.value = null;
    tagDraft.value = '';
    await Promise.all([loadPrompts(), loadSelectionContext()]);
    if (generation !== openGeneration || !props.showModal) return;

    if (props.mode === 'new') {
        await createNewPrompt();
        return;
    }
    if (props.mode === 'edit' && props.promptId) {
        if (prompts.value.some((prompt) => prompt.id === props.promptId)) {
            await startEditing(props.promptId);
        } else {
            errorMessage.value = 'That prompt no longer exists.';
        }
        return;
    }
    selectedPromptId.value =
        currentActivePromptId.value ??
        selectedPromptId.value ??
        prompts.value[0]?.id ??
        null;
    await nextTick();
    if (!isMobile.value) searchInputRef.value?.inputRef?.focus();
}

async function ensurePromptEditorLoaded(): Promise<void> {
    if (!import.meta.client) return;
    if (!promptEditorLoadPromise) {
        promptEditorLoadPromise = import(
            '~/components/prompts/PromptEditor.vue'
        ).catch((error) => {
            promptEditorLoadPromise = null;
            throw error;
        });
    }
    await promptEditorLoadPromise;
}

const createdPromptId = ref<string | null>(null);
async function createNewPrompt(): Promise<void> {
    try {
        const prompt = await createPrompt();
        createdPromptId.value = prompt.id;
        prompts.value.unshift(prompt);
        selectedPromptId.value = prompt.id;
        await startEditing(prompt.id);
    } catch (error) {
        errorMessage.value = reportError(error, { message: 'Failed to create prompt.', toast: false }).message;
    }
}

async function startEditing(id: string): Promise<void> {
    try {
        await ensurePromptEditorLoaded();
        editingPromptId.value = id;
        selectedPromptId.value = id;
        view.value = 'edit';
    } catch (error) {
        errorMessage.value = reportError(error, { message: 'Failed to open editor.', toast: false }).message;
    }
}

async function stopEditing(): Promise<void> {
    const db = getDb();
    const workspaceGeneration = getWorkspaceGeneration();
    const opened = openGeneration;
    if (promptEditor.value && !await promptEditor.value.flush()) return;
    if (!props.showModal || opened !== openGeneration || db !== getDb() ||
        workspaceGeneration !== getWorkspaceGeneration()) return;
    editingPromptId.value = null;
    view.value = 'detail';
    await loadPrompts();
}

function handleEditorSaved(prompt: PromptRecord): void {
    replacePrompt(prompt);
}

function selectPromptForDetail(id: string): void {
    selectedPromptId.value = id;
    tagDraft.value = '';
    view.value = 'detail';
}

function setScope(nextScope: LibraryScope): void {
    scope.value = nextScope;
    selectedTag.value = null;
}

function selectTag(tag: string): void {
    selectedTag.value =
        selectedTagKey.value === tag.toLocaleLowerCase() ? null : tag;
    scope.value = 'all';
}

function replacePrompt(prompt: PromptRecord): void {
    const index = prompts.value.findIndex((entry) => entry.id === prompt.id);
    if (index === -1) prompts.value.unshift(prompt);
    else prompts.value.splice(index, 1, prompt);
}

async function savePromptChange(save: () => Promise<void>) {
    errorMessage.value = '';
    try { await save(); }
    catch (error) {
        errorMessage.value = reportError(error, { message: 'Failed to save prompt changes.', toast: false }).message;
    }
}

async function toggleFavorite(prompt: PromptRecord): Promise<void> {
    return savePromptChange(async () => {
        const updated = await updatePrompt(prompt.id, {
            favorite: !prompt.favorite,
        });
        if (!updated) throw new Error('Prompt unavailable');
        replacePrompt(updated);
    });
}

async function addTag(prompt: PromptRecord): Promise<void> {
    return savePromptChange(async () => {
        const tag = tagDraft.value.trim();
        if (!tag) return;
        const updated = await updatePrompt(prompt.id, {
            tags: [...prompt.tags, tag],
        });
        if (!updated) throw new Error('Prompt unavailable');
        replacePrompt(updated);
        if (tagDraft.value.trim() === tag && selectedPromptId.value === prompt.id) tagDraft.value = '';
    });
}

async function removeTag(
    prompt: PromptRecord,
    tagToRemove: string
): Promise<void> {
    return savePromptChange(async () => {
        const key = tagToRemove.toLocaleLowerCase();
        const updated = await updatePrompt(prompt.id, {
            tags: prompt.tags.filter(
                (tag) => tag.toLocaleLowerCase() !== key
            ),
        });
        if (!updated) throw new Error('Prompt unavailable');
        replacePrompt(updated);
    });
}

async function toggleDefault(id: string): Promise<void> {
    return savePromptChange(async () => {
        if (defaultPromptId.value === id) await clearDefaultPrompt();
        else await setDefaultPrompt(id);
    });
}

async function useSelectedPrompt(): Promise<void> {
    const prompt = selectedPrompt.value;
    if (!prompt || !canUseInChat.value) return;
    try {
        if (props.threadId) {
            await updateThreadSystemPrompt(props.threadId, prompt.id);
            threadPromptId.value = prompt.id;
        } else if (props.paneId) {
            setPanePendingPrompt(props.paneId, prompt.id);
            pendingPromptId.value = prompt.id;
        }
        emit('selected', prompt.id);
    } catch (error) {
        errorMessage.value = reportError(error, { message: 'Failed to apply prompt to chat.', toast: false }).message;
    }
}

function requestDeletePrompt(id: string): void {
    errorMessage.value = '';
    promptActionsId.value = null;
    deleteConfirmId.value = id;
}

async function confirmDeletePrompt(): Promise<void> {
    const id = deleteConfirmId.value;
    if (!id) return;
    errorMessage.value = '';
    try {
        await softDeletePrompt(id);
        if (defaultPromptId.value === id) await clearDefaultPrompt();
        if (activePromptId.value === id) clearActivePrompt();
        if (threadPromptId.value === id && props.threadId) {
            await updateThreadSystemPrompt(props.threadId, null);
            threadPromptId.value = null;
        }
        if (pendingPromptId.value === id && props.paneId) {
            clearPanePendingPrompt(props.paneId);
            pendingPromptId.value = null;
        }
        prompts.value = prompts.value.filter((prompt) => prompt.id !== id);
        selectedPromptId.value = prompts.value[0]?.id ?? null;
        deleteConfirmId.value = null;
        view.value = 'library';
    } catch (error) {
        errorMessage.value = reportError(error, { message: 'Failed to delete prompt.', toast: false }).message;
    }
}

function handleKeydown(event: KeyboardEvent): void {
    if (isComposingKey(event)) return;
    if (event.key === '/' && view.value === 'library') {
        const target = event.target as HTMLElement | null;
        if (
            target?.tagName !== 'INPUT' &&
            target?.tagName !== 'TEXTAREA' &&
            !target?.isContentEditable
        ) {
            event.preventDefault();
            searchInputRef.value?.inputRef?.focus();
        }
        return;
    }
    if (event.key === 'Escape' && view.value !== 'library') {
        event.stopPropagation();
        if (view.value === 'edit') void stopEditing();
        else view.value = 'library';
    }
}

watch(
    () => props.showModal,
    (value, previous) => {
        if (value) void initializeForOpen();
        else if (previous) {
            openGeneration += 1;
            promptListGeneration += 1;
            loading.value = false;
            emit('closed');
        }
    },
    { immediate: true }
);

watch(
    prompts,
    async (nextPrompts) => {
        const generation = ++tokenCountGeneration;
        if (!nextPrompts.length) {
            tokenCounts.value = {};
            return;
        }
        try {
            const counts = await countTokensBatch(
                nextPrompts.map((prompt) => ({
                    key: prompt.id,
                    text: promptText(prompt),
                }))
            );
            if (generation === tokenCountGeneration) {
                tokenCounts.value = counts;
            }
        } catch {
            if (generation === tokenCountGeneration) tokenCounts.value = {};
        }
    },
    { deep: false }
);

onBeforeUnmount(() => {
    stopWorkspace();
    openGeneration += 1;
    promptListGeneration += 1;
    tokenCountGeneration += 1;
});
</script>
