<template>
    <div class="search-results document-search-results" :aria-busy="eligible && !completed">
        <!-- Search Results -->
        <div
            v-if="eligible && searchResults.length > 0" :inert="!completed"
            class="space-y-2 document-search-results-list"
        >
            <UCard
                v-for="result in searchResults"
                :key="result.id"
                v-bind="searchResultCardProps"
                @click="handleNavigate(result)"
            >
                <div
                    v-if="result.category"
                    class="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--md-primary)] mb-1"
                >
                    {{ result.category }}
                </div>
                <h3
                    class="font-semibold text-[14.5px] leading-snug text-[var(--md-on-surface)]"
                >
                    {{ result.title }}
                </h3>
                <p
                    v-if="result.excerpt"
                    class="text-[13px] leading-relaxed text-[var(--md-on-surface-variant)] mt-1 line-clamp-2"
                >
                    {{ result.excerpt }}
                </p>
            </UCard>
        </div>
        <div
            v-else-if="eligible && completed"
            class="text-sm text-[var(--md-on-surface-variant)] p-4 text-center document-search-empty-message"
        >
            No results found
        </div>
    </div>
</template>

<script lang="ts">
// Only public documentation metadata is indexed. Replacing the docmap
// invalidates the index even when its file count has not changed.
const documentationIndexes = new WeakMap<object, unknown>();
</script>

<script setup lang="ts">
import { inject, ref, shallowRef, watch, watchEffect, onBeforeUnmount, onMounted, computed } from 'vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';

interface Props {
    docmap: any;
    searchQuery?: string;
}

interface SearchResult {
    id: string;
    title: string;
    category: string;
    excerpt: string;
    path: string;
}

const props = defineProps<Props>();
const emit = defineEmits<{
    search: [query: string];
    navigate: [path: string];
}>();

const searchQuery = computed(() => props.searchQuery?.trim() ?? '');
const eligible = computed(() => searchQuery.value.length >= 2);
const completed = ref(false);
let buildRevision = 0;
let searchRevision = 0;
const searchResults = ref<SearchResult[]>([]);
const loading = inject('or3:document-search-loading', ref(false));
watchEffect(() => {
    loading.value = eligible.value && !completed.value && !searchResults.value.length;
});
const searchIndex = shallowRef<any | null>(null);

// Theme integration for search result cards
const overrides = useThemeOverrides({
    component: 'card',
    context: 'document',
    identifier: 'document.search-result',
    isNuxtUI: true,
});
const searchResultCardProps = computed(() => {
    const overridesValue = (overrides.value as Record<string, any>) || {};
    const overrideClass = (overridesValue.class as string) || '';
    const { class: _omit, ...restOverrides } = overridesValue;
    return {
        class: [
            'document-search-result-card',
            'cursor-pointer hover:border-[var(--md-primary)] transition-colors',
            overrideClass,
        ]
            .filter(Boolean)
            .join(' '),
        ...restOverrides,
    };
});

onMounted(() => {
    watch(() => props.docmap, initializeSearch, { immediate: true });
});
onBeforeUnmount(() => {
    buildRevision++;
    searchRevision++;
});

async function initializeSearch() {
    const build = ++buildRevision;
    searchIndex.value = null;
    searchResults.value = [];
    completed.value = false;
    try {
        const docmap = props.docmap;
        if (!docmap) return;
        const cached = documentationIndexes.get(docmap);
        if (cached) {
            searchIndex.value = cached;
            return;
        }
        const { create, insertMultiple } = await import('@orama/orama');
        if (build !== buildRevision) return;

        const index = await create({
            schema: {
                title: 'string',
                path: 'string',
                category: 'string',
                description: 'string',
            },
        });

        const documents: Array<{ title: string; path: string; category: string; description: string }> = [];
        for (const section of docmap.sections) {
            for (const file of section.files) {
                documents.push({
                    title: file.name.replace('.md', ''),
                    path: `/documentation${file.path}`,
                    category: section.title,
                    description: (file.summary || file.category || '').replace(/`/g, ''),
                });
            }
        }
        for (let start = 0; start < documents.length; start += 200) {
            if (build !== buildRevision) return;
            await insertMultiple(index, documents.slice(start, start + 200));
        }
        if (build !== buildRevision || props.docmap !== docmap) return;
        documentationIndexes.set(docmap, index);
        searchIndex.value = index;
    } catch (error) {
        if (build !== buildRevision) return;
        throw error;
    }
}

watch([searchQuery, searchIndex], async ([query, index], [, previousIndex], onCleanup) => {
    const request = ++searchRevision;
    completed.value = false;
    if (!eligible.value || !index) {
        searchResults.value = [];
        return;
    }
    if (previousIndex) {
        await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 120);
            onCleanup(() => { clearTimeout(timer); resolve(); });
        });
    }
    await performSearch(query, request);
}, { flush: 'sync' });

async function performSearch(query: string, request: number) {
    const index = searchIndex.value;
    if (!index || request !== searchRevision) return;
    try {
        const { search } = await import('@orama/orama');
        if (request !== searchRevision) return;
        const results = await search(index, {
            term: query,
            limit: 10,
        });

        if (request !== searchRevision) return;
        completed.value = true;
        searchResults.value = results.hits.map((hit: any) => ({
            id: hit.id,
            title: hit.document.title,
            category: hit.document.category || '',
            excerpt: hit.document.description || '',
            path: hit.document.path,
        }));

        emit('search', query);
    } catch (error) {
        if (request !== searchRevision) return;
        searchResults.value = [];
        if (props.docmap && documentationIndexes.get(props.docmap) === index) {
            documentationIndexes.delete(props.docmap);
        }
        throw error; // LazySearchPanel owns the existing retry UI.
    }
}

function handleNavigate(result: SearchResult) {
    emit('navigate', result.path);
}

</script>
