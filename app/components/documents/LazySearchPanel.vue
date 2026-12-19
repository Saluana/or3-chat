<template>
    <div class="search-panel document-search-panel">
        <slot v-if="error" name="error">
            <div class="p-4 text-center document-search-error">
                <p class="text-sm text-[var(--md-error)] mb-2 document-search-error-text">
                    Failed to load search
                </p>
                <UButton v-bind="retryButtonProps" @click="retry">
                    Retry
                </UButton>
            </div>
        </slot>
        <div v-if="!error && loading" class="or3-loading-delay p-4 text-center document-search-loading" role="status">
            <div class="text-sm text-[var(--md-on-surface-variant)] document-search-loading-text">
                Loading search…
            </div>
        </div>
        <Suspense v-if="!error">
            <SearchPanelRoot
                :key="retryKey"
                v-bind="$attrs"
                :docmap="docmap"
                @search="$emit('search', $event)"
                @navigate="$emit('navigate', $event)"
            />
        </Suspense>
    </div>
</template>

<script setup lang="ts">
import { ref, defineAsyncComponent, onErrorCaptured, computed, provide } from 'vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';

interface Props {
    docmap: any;
}

defineProps<Props>();
defineEmits<{
    search: [query: string];
    navigate: [path: string];
}>();

// A single element spans chunk loading, indexing and the initial query.
const loading = ref(true);
provide('or3:document-search-loading', loading);
const error = ref(false);
const retryKey = ref(0);

// Theme integration for retry button
const retryButtonProps = computed(() => {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'document',
        identifier: 'document.search-retry',
        isNuxtUI: true,
    });
    const overridesValue = (overrides.value as Record<string, any>) || {};
    const overrideClass = (overridesValue.class as string) || '';
    const { class: _omit, ...restOverrides } = overridesValue;
    return {
        size: 'sm' as const,
        ...restOverrides,
        class: ['document-search-retry-button', overrideClass]
            .filter(Boolean)
            .join(' '),
    };
});

// Lazy load the search panel implementation
const SearchPanelRoot = defineAsyncComponent({
    loader: async () => {
        try {
            error.value = false;
            const module = await import(
                '~/components/documents/SearchPanelRoot.vue'
            );
            return module.default || module;
        } catch (err) {
            console.error('[LazySearchPanel] Failed to load:', err);
            error.value = true;
            throw err;
        }
    },
});

// Capture async errors from Suspense
onErrorCaptured((err) => {
    console.error('[LazySearchPanel] Component error:', err);
    error.value = true;
    return false;
});

function retry() {
    loading.value = true;
    error.value = false;
    retryKey.value++;
}
</script>
