<template>
    <div class="document-lazy-editor-host relative flex flex-col h-full w-full min-h-0">
        <DocumentEditorRoot
            :key="renderKey"
            :document-id="documentId"
            :pane-id="paneId"
            :tab-id="tabId"
            :class="{ 'invisible pointer-events-none': !editorReady }"
            :aria-hidden="!editorReady"
            @ready="handleEditorReady"
        />
        <Transition name="or3-fade">
            <div
                v-if="!editorReady"
                class="absolute inset-0 pointer-events-none"
                role="status"
                aria-label="Loading document editor"
            >
                <div
                    class="document-editor-skeleton or3-loading-delay flex flex-col h-full w-full bg-[var(--md-surface)]"
                >
                    <!-- Skeleton Header -->
                    <div
                        class="document-editor-skeleton-header flex items-center justify-between sm:justify-center px-3 pt-2 pb-2 gap-2"
                    >
                        <div
                            class="document-editor-skeleton-title retro-document-skeleton-item flex-1 max-w-[60%] h-8 bg-[var(--md-surface-variant)] animate-pulse"
                        ></div>
                        <div
                            class="document-editor-skeleton-status retro-document-skeleton-item flex-1 max-w-[60%] h-8 bg-[var(--md-surface-variant)] animate-pulse"
                        ></div>
                    </div>

                    <!-- Skeleton Toolbar -->
                    <div
                        class="document-editor-skeleton-toolbar retro-document-skeleton-toolbar flex gap-2 px-3 py-2"
                    >
                        <div
                            v-for="i in 8"
                            :key="i"
                            class="document-editor-skeleton-toolbar-item retro-document-skeleton-item--sm w-8 h-8 bg-[var(--md-surface-variant)] animate-pulse"
                        ></div>
                    </div>

                    <!-- Skeleton Content -->
                    <div class="document-editor-skeleton-content flex-1 overflow-hidden px-8 py-4">
                        <div class="space-y-3 max-w-[820px] mx-auto">
                            <div
                                v-for="i in 5"
                                :key="`line-${i}`"
                                class="document-editor-skeleton-line retro-document-skeleton-item h-4 bg-[var(--md-surface-variant)]"
                                :style="{
                                    width: `${90 - (i % 3) * 10}%`,
                                }"
                            ></div>
                        </div>
                    </div>
                </div>
            </div>
        </Transition>
        <div
            v-if="showErrorMessage"
            class="document-editor-error-overlay absolute inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
            role="alert"
        >
            <div
                class="document-editor-error-card retro-document-error-card bg-white dark:bg-neutral-900 p-6 max-w-md text-center"
            >
                <p class="document-editor-error-text text-red-600 dark:text-red-400 mb-4">
                    Failed to load editor. Please try again.
                </p>
                <UButton v-bind="retryButtonProps" @click="retryLoad">
                    Retry
                </UButton>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import {
    ref,
    watch,
    onMounted,
    onBeforeUnmount,
    onErrorCaptured,
    computed,
} from 'vue';
import DocumentEditorRoot from './DocumentEditorRoot.vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';

const props = defineProps<{
    documentId: string;
    paneId?: string;
    tabId?: string;
}>();
const emit = defineEmits<{ error: [error: Error] }>();

const showErrorMessage = ref(false);
const editorReady = ref(false);
let hasInitialized = false;
let timeoutId: ReturnType<typeof setTimeout> | null = null;
let isMounted = false;
const renderKey = ref(0);

// Theme integration for retry button
const overrides = useThemeOverrides({
    component: 'button',
    context: 'document',
    identifier: 'document.retry',
    isNuxtUI: true,
});
const retryButtonProps = computed(() => {
    const overridesValue = (overrides.value as Record<string, any>) || {};
    const overrideClass = (overridesValue.class as string) || '';
    const { class: _omit, ...restOverrides } = overridesValue;
    return {
        size: 'md' as const,
        ...restOverrides,
        class: ['document-editor-retry-button', overrideClass]
            .filter(Boolean)
            .join(' '),
    };
});

// Show error after 5 seconds if editor hasn't loaded
function startErrorTimeout() {
    clearErrorTimeout();
    timeoutId = setTimeout(() => {
        if (isMounted && !showErrorMessage.value) {
            showErrorMessage.value = true;
        }
    }, 5000);
}

function clearErrorTimeout() {
    if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
    }
}

function retryLoad() {
    showErrorMessage.value = false;
    editorReady.value = false;
    hasInitialized = false;
    startErrorTimeout();
    renderKey.value += 1;
}

function handleEditorReady(documentId: string) {
    if (documentId !== props.documentId) return;
    hasInitialized = true;
    editorReady.value = true;
    clearErrorTimeout();
    showErrorMessage.value = false;
}

// Start error timeout when mounted
onMounted(() => {
    isMounted = true;
    startErrorTimeout();
});

// Clear on unmount
onBeforeUnmount(() => {
    isMounted = false;
    clearErrorTimeout();
});

// The editor root owns normal in-place document switching. Keep keyed
// remounting reserved for an explicit fatal-error retry.
watch(
    () => props.documentId,
    () => {
        if (!hasInitialized) editorReady.value = false;
        showErrorMessage.value = false;
        startErrorTimeout();
    }
);

onErrorCaptured((err) => {
    clearErrorTimeout();
    showErrorMessage.value = true;
    const error = err instanceof Error ? err : new Error(String(err));
    emit('error', error);
    return false;
});
</script>

<style scoped>
/* Freeze a still-delayed skeleton so it cannot appear mid-leave. */
.or3-fade-leave-active .document-editor-skeleton {
    animation-play-state: paused;
}
</style>
