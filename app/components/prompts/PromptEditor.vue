<template>
    <div
        :aria-busy="loading"
        class="prompt-editor-shell flex h-full w-full flex-col bg-[var(--md-surface)]"
    >
        <div
            class="prompt-editor-header flex shrink-0 items-center gap-2 border-b border-[var(--md-border-color)] p-3 sm:p-4"
        >
            <UButton
                v-bind="backButtonProps"
                @click="handleBack"
                :icon="hoistedShellBackIcon"
                aria-label="Back to list"
            />
            <UInput
                ref="titleInput"
                v-model="titleDraft"
                :disabled="!editable"
                v-bind="promptTitleInputProps"
                aria-label="Prompt title"
                class="prompt-editor-title-input flex-1"
                @update:model-value="onTitleChange"
            />
            <UButton
                v-if="record"
                :disabled="!editable"
                v-bind="favoriteButtonProps"
                :icon="
                    record.favorite
                        ? hoistedCatalogStarFilledIcon
                        : hoistedCatalogStarIcon
                "
                :aria-label="
                    record.favorite
                        ? 'Remove from favorites'
                        : 'Add to favorites'
                "
                :aria-pressed="record.favorite"
                @click="toggleFavorite"
            />
            <div class="prompt-editor-status-wrapper flex items-center gap-1">
                <UTooltip :text="statusText">
                    <span
                        class="prompt-editor-status text-xs opacity-70 w-16 text-right select-none"
                        >{{ statusText }}</span
                    >
                </UTooltip>
            </div>
        </div>
        <div v-if="status === 'error' && pending" role="alert" class="flex items-center gap-2 p-3 text-sm">
            Changes could not be saved.
            {{ conflict
                ? 'This prompt changed elsewhere. Copy your edits, then discard and reopen the prompt.'
                : 'Retry or discard your unsaved changes.' }}
            <UButton @click="retrySave">Retry</UButton>
            <UButton color="neutral" variant="outline" @click="discard">Discard</UButton>
        </div>
        <div class="prompt-editor-body flex-1 min-h-0 overflow-y-auto">
            <div
                v-if="loading && !record"
                class="or3-loading-delay prompt-editor-loading p-6 text-sm text-neutral-500"
            >
                Loading…
            </div>
            <div
                v-else-if="!record"
                class="prompt-editor-missing p-6 text-sm text-error"
            >
                Prompt not found.
            </div>
            <div
                v-else
                :inert="!editable"
                class="prompt-editor-body-shell mx-auto w-full max-w-[900px] p-4 pb-24 sm:p-8"
            >
                <div
                    class="mb-5 rounded-[var(--md-border-radius)] border border-[var(--md-border-color)] p-3"
                >
                    <div
                        class="text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)]"
                    >
                        Tags
                    </div>
                    <div class="mt-2 flex flex-wrap gap-2">
                        <button
                            v-for="tag in record.tags"
                            :key="tag"
                            type="button"
                            class="inline-flex items-center gap-1 rounded-full border border-[var(--md-border-color)] px-2.5 py-1 text-xs hover:bg-[var(--md-surface-hover)]"
                            :aria-label="`Remove ${tag} tag`"
                            @click="removeTag(tag)"
                        >
                            {{ tag }}
                            <UIcon
                                :name="hoistedUiCloseIcon"
                                class="h-3 w-3"
                            />
                        </button>
                        <span
                            v-if="!record.tags.length"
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
                            @keydown.enter="acceptEnter($event) && addTag()"
                        />
                        <UButton
                            size="sm"
                            color="neutral"
                            variant="outline"
                            :disabled="!tagDraft.trim()"
                            @click="addTag"
                        >
                            Add
                        </UButton>
                    </div>
                </div>
                <EditorContent
                    :editor="editor as Editor"
                    class="prompt-editor-content prose prosemirror-host max-w-none dark:text-white/95 dark:prose-headings:text-white/95 dark:prose-strong:text-white/95 w-full leading-[1.5] prose-p:leading-normal prose-li:leading-normal prose-li:my-1 prose-ol:pl-5 prose-ul:pl-5 prose-headings:leading-tight prose-strong:font-semibold prose-h1:text-[28px] prose-h2:text-[24px] prose-h3:text-[20px]"
                />
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { acceptEnter } from '~/utils/keyboard-composition';
const hoistedShellBackIcon = useIcon('shell.back');
const hoistedCatalogStarFilledIcon = useIcon('catalog.star.filled');
const hoistedCatalogStarIcon = useIcon('catalog.star');
const hoistedUiCloseIcon = useIcon('ui.close');

import {
    ref,
    shallowRef,
    onMounted,
    onBeforeUnmount,
    watch,
    computed,
    nextTick,
} from 'vue';
import { Editor, EditorContent } from '@tiptap/vue-3';
import type { JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Placeholder } from '@tiptap/extensions/placeholder';
import { useDebounceFn } from '@vueuse/core';
import {
    openPromptForEditing,
    PromptConflictError,
    type PromptRecord,
    type UpdatePromptPatch,
} from '~/db/prompts';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { buildThemeOverrideProps } from '~/composables/ui/themeOverrideProps';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { getWorkspaceGeneration } from '~/db/client';
import { isBrowser } from '~/utils/env';
import { UNTITLED_PROMPT } from '~/utils/chat/prompt-utils';
import { replaceEditorDocument } from '~/utils/editor/replace-editor-document';

// selectTitle: a just-created prompt's fallback title is selected, so typing names it.
const props = defineProps<{ promptId: string; selectTitle?: boolean }>();
const emit = defineEmits<{
    (e: 'back'): void;
    (e: 'saved', prompt: PromptRecord): void;
}>();

const workspace = getWorkspaceGeneration();
let disposed = false;
const titleInput = ref<{ $el?: HTMLElement } | null>(null);
const record = ref<PromptRecord | null>(null);
const loading = ref(true);
let session: Awaited<ReturnType<typeof openPromptForEditing>>;
const conflict = ref(false);
const titleDraft = ref('');
const editor = ref<Editor | null>(null);
const pending = shallowRef<UpdatePromptPatch>();
let saving: Promise<boolean> | undefined;
const tagDraft = ref('');
const status = ref<'idle' | 'saving' | 'error' | 'loading'>('loading');

const editable = computed(() => !loading.value && record.value?.id === props.promptId);
let revision = 0;
let scopeValid = true;
function invalidateOwner() {
    scopeValid = false;
    session = undefined;
    ++revision;
    scheduleSave.cancel();
    record.value = null;
    pending.value = undefined;
    titleDraft.value = tagDraft.value = '';
    editor.value?.destroy();
    editor.value = null;
    loading.value = false;
    status.value = 'error';
}
const stopReset = subscribePrivateCacheReset(invalidateOwner);
watch(() => {
    const owner = getLocalWorkspaceSession();
    return JSON.stringify([owner?.user?.id, owner?.workspace?.id, owner?.role, owner?.authorizationRevision]);
}, invalidateOwner, { flush: 'sync' });

async function load(id: string) {
    if (!scopeValid || disposed || workspace !== getWorkspaceGeneration()) return;
    const request = ++revision;
    const current = () => !disposed && request === revision && id === props.promptId
        && workspace === getWorkspaceGeneration();
    loading.value = true;
    if (pending.value || saving) {
        const saved = await flush();
        if (!current()) return;
        if (!saved) {
            loading.value = false;
            return;
        }
    }
    tagDraft.value = '';
    status.value = 'loading';
    try {
        const opened = await openPromptForEditing(id);
        if (!current()) return;
        session = opened;
        const rec = opened?.record;
        record.value = rec || null;
        titleDraft.value = rec?.title ?? '';
        if (rec) {
            ensureEditor(rec.content);
            status.value = 'idle';
        } else {
            status.value = 'error';
        }
    } catch (e) {
        if (!current()) return;
        record.value = null;
        titleDraft.value = '';
        status.value = 'error';
        console.warn('[PromptEditor] load failed', e);
    } finally {
        if (current()) loading.value = false;
    }
    if (!current() || !props.selectTitle || !record.value) return;
    await nextTick();
    if (!current() || !editable.value) return;
    const input = titleInput.value?.$el?.querySelector('input');
    input?.focus({ preventScroll: true });
    input?.select();
}

const scheduleSave = useDebounceFn(() => {
    void flush();
}, 600);

function guardUnload(event: BeforeUnloadEvent) {
    if (!pending.value && !saving) return;
    event.preventDefault();
    event.returnValue = '';
}

function flush(): Promise<boolean> {
    scheduleSave.cancel();
    if (saving) return saving;
    if (!record.value || !pending.value) return Promise.resolve(true);
    saving = savePending(record.value.id).finally(() => { saving = undefined; });
    return saving;
}

defineExpose({ flush });

async function savePending(id: string) {
    status.value = 'saving';
    try {
        while (pending.value) {
            if (workspace !== getWorkspaceGeneration()) throw new Error('Workspace changed');
            const patch = pending.value;
            const updated = await session?.save(patch);
            if (!updated || record.value?.id !== id || workspace !== getWorkspaceGeneration()) throw new Error('Prompt unavailable');
            record.value = updated;
            // Clear only fields still matching the snapshot that just committed.
            const remaining = { ...pending.value };
            for (const field of Object.keys(patch) as (keyof UpdatePromptPatch)[]) {
                if (remaining[field] === patch[field]) delete remaining[field];
            }
            pending.value = Object.keys(remaining).length ? remaining : undefined;
            // Keep the fallback as a placeholder while the user is renaming a prompt.
            if (remaining.title === undefined && titleDraft.value.trim()) {
                titleDraft.value = updated.title;
            }
            emit('saved', updated);
        }
        status.value = 'idle';
        return true;
    } catch (error) {
        if (!scopeValid) return false;
        scheduleSave.cancel();
        status.value = 'error';
        conflict.value = error instanceof PromptConflictError;
        console.warn('[PromptEditor] save failed', error);
        return false;
    }
}

function updateMetadata(patch: UpdatePromptPatch) {
    pending.value = { ...pending.value, ...patch };
    return flush();
}

async function retrySave() {
    const request = revision;
    if (await flush() && request === revision && scopeValid && !disposed && record.value?.id !== props.promptId) {
        await load(props.promptId);
    }
}

function discard() {
    if (saving) return;
    scheduleSave.cancel();
    pending.value = undefined;
    emit('back');
}

function toggleFavorite() {
    if (!editable.value || !record.value) return;
    const currentFavorite = pending.value?.favorite ?? record.value.favorite;
    void updateMetadata({ favorite: !currentFavorite });
}

function addTag() {
    if (!editable.value || !record.value) return;
    const tag = tagDraft.value.trim();
    if (!tag) return;
    tagDraft.value = '';
    const currentTags = pending.value?.tags ?? record.value.tags;
    void updateMetadata({ tags: [...currentTags, tag] });
}

function removeTag(tagToRemove: string) {
    if (!editable.value || !record.value) return;
    const key = tagToRemove.toLocaleLowerCase();
    const currentTags = pending.value?.tags ?? record.value.tags;
    void updateMetadata({
        tags: currentTags.filter(
            (tag) => tag.toLocaleLowerCase() !== key
        ),
    });
}

async function handleBack() {
    const request = revision;
    if (await flush() && request === revision && !disposed && scopeValid) emit('back');
}

function onTitleChange() {
    if (!editable.value) return;
    pending.value = { ...pending.value, title: titleDraft.value };
    scheduleSave();
}

function emitContent() {
    if (!editable.value || !editor.value || editor.value.isDestroyed) return;
    pending.value = { ...pending.value, content: editor.value.getJSON() as UpdatePromptPatch['content'] };
    scheduleSave();
}

const defaultContent = { type: 'doc', content: [] };

function ensureEditor(content: JSONContent | null) {
    if (!isBrowser()) return;
    if (editor.value) {
        // Undo must not cross into the empty editor or the previous prompt:
        // either would be autosaved over this one.
        replaceEditorDocument(editor.value as Editor, content);
        return;
    }
    try {
        editor.value = new Editor({
            extensions: [
                StarterKit.configure({ heading: { levels: [1, 2] } }),
                Placeholder.configure({
                    placeholder: 'Type your system instructions…',
                }),
            ],
            content,
            editorProps: {
                attributes: {
                    role: 'textbox',
                    'aria-label': 'System prompt instructions',
                    'aria-multiline': 'true',
                },
            },
            autofocus: false,
            onUpdate: () => emitContent(),
        });
    } catch (error) {
        console.warn('[PromptEditor] failed to initialize editor', error);
    }
}

onMounted(async () => {
    window.addEventListener('beforeunload', guardUnload);
    ensureEditor(defaultContent);
    await load(props.promptId);
});

watch(
    () => props.promptId,
    (id) => void load(id),
    { flush: 'sync' }
);

onBeforeUnmount(() => {
    disposed = true;
    stopReset();
    window.removeEventListener('beforeunload', guardUnload);
    void flush();
    editor.value?.destroy();
});

const promptTitleInputProps = computed(() => {
    const overrides = useThemeOverrides({
        component: 'input',
        context: 'prompt',
        identifier: 'prompt.title',
        isNuxtUI: true,
    });
    const overridesValue = (overrides.value as Record<string, any>) || {};
    const {
        class: overrideClass = '',
        ui: overrideUi = {},
        ...restOverrides
    } = overridesValue;
    const uiOverrides = (overrideUi as Record<string, any>) || {};
    const baseUi = ['theme-shadow', uiOverrides.base]
        .filter(Boolean)
        .join(' ')
        .trim();
    return {
        placeholder: UNTITLED_PROMPT,
        label: 'Prompt Title',
        size: 'md' as const,
        ...restOverrides,
        ui: {
            ...uiOverrides,
            base: baseUi,
        },
        class: ['prompt-editor-title-input-base', overrideClass]
            .filter(Boolean)
            .join(' '),
    };
});

const backButtonProps = computed(() => {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'prompt',
        identifier: 'prompt.back',
        isNuxtUI: true,
    });
    return {
        variant: 'outline' as const,
        size: 'sm' as const,
        ...buildThemeOverrideProps(overrides.value, {
            baseClass:
                'prompt-editor-back-btn flex items-center justify-center h-[36px] w-[36px]',
        }),
    };
});

const favoriteButtonProps = computed(() => ({
    variant: 'ghost' as const,
    color: 'neutral' as const,
    size: 'sm' as const,
    square: true,
}));

const statusText = computed(() => {
    switch (status.value) {
        case 'saving':
            return 'Saving…';
        case 'idle':
            return 'Ready';
        case 'error':
            return 'Error';
        case 'loading':
            return 'Loading…';
    }
});
</script>

<style scoped>
.prosemirror-host :deep(.ProseMirror) {
    outline: none;
    white-space: pre-wrap;
    min-height: 100%;
}
.prosemirror-host :deep(.ProseMirror p) {
    margin: 0;
}
.prosemirror-host {
    display: block;
    min-height: 320px;
    width: 100%;
}
.prosemirror-host :deep(p.is-editor-empty:first-child) {
    position: relative;
}
.prosemirror-host :deep(p.is-editor-empty:first-child::before) {
    color: color-mix(in oklab, var(--md-on-surface-variant), transparent 30%);
    content: attr(data-placeholder);
    pointer-events: none;
    opacity: 0.85;
    position: absolute;
    inset-inline-start: 0;
    inset-block-start: 0;
}
</style>
