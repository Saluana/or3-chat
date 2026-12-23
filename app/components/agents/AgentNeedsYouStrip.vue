<script setup lang="ts">
import { computed } from 'vue';
import { useIcon } from '~/composables/useIcon';
import type { NeedsYouItem, NeedsYouKind } from '~~/shared/agents/types';

const props = withDefaults(defineProps<{ items: NeedsYouItem[]; limit?: number }>(), { limit: 4 });
const emit = defineEmits<{ select: [item: NeedsYouItem] }>();

const icons: Record<NeedsYouKind, ReturnType<typeof useIcon>> = {
    approval: useIcon('ui.shield'),
    question: useIcon('sidebar.page.messages'),
    needs_auth: useIcon('ui.login'),
    uncertain_turn: useIcon('ui.warning'),
    unread_briefing: useIcon('ui.info'),
};
const shown = computed(() => props.items.slice(0, props.limit));
const more = computed(() => props.items.length - shown.value.length);
</script>

<template>
    <section v-if="items.length" class="needs-you" aria-labelledby="needs-you-title">
        <h2 id="needs-you-title" class="needs-you__title">
            Needs you
            <span class="needs-you__count" :aria-label="`${items.length} waiting`">{{ items.length }}</span>
        </h2>
        <ul class="needs-you__list">
            <li v-for="item in shown" :key="item.id">
                <button type="button" class="needs-you__row" :data-kind="item.kind" @click="emit('select', item)">
                    <UIcon :name="icons[item.kind].value" class="needs-you__icon" aria-hidden="true" />
                    <span class="needs-you__copy">
                        <span class="needs-you__label">{{ item.title }}</span>
                        <span class="needs-you__detail">{{ item.agentName }} · {{ item.subtitle }}</span>
                        <span class="needs-you__host">{{ item.hostName }}</span>
                    </span>
                </button>
            </li>
        </ul>
        <p v-if="more > 0" class="needs-you__more">{{ more }} more in your agent chats</p>
    </section>
</template>

<style scoped>
.needs-you {
    border: var(--md-border-width, 1px) solid var(--md-outline-variant);
    border-radius: var(--md-border-radius-large, 0.75rem);
    background: var(--md-surface-container-low, var(--md-surface));
    padding: 0.5rem;
}
.needs-you__title {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0 0.25rem 0.25rem;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--md-on-surface);
}
.needs-you__count {
    min-width: 1.25rem;
    border-radius: 999px;
    background: var(--md-primary);
    color: var(--md-on-primary);
    padding: 0 0.375rem;
    text-align: center;
    font-size: 0.6875rem;
    line-height: 1.25rem;
}
.needs-you__list { display: flex; flex-direction: column; gap: 0.125rem; margin: 0; padding: 0; list-style: none; }
.needs-you__row {
    display: flex;
    width: 100%;
    min-height: 2.75rem;
    align-items: flex-start;
    gap: 0.5rem;
    padding: 0.375rem 0.25rem;
    border-radius: var(--md-border-radius-small, 0.5rem);
    text-align: start;
    color: var(--md-on-surface);
}
.needs-you__row:hover { background: var(--md-surface-hover); }
.needs-you__row:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary)); }
.needs-you__icon { flex: none; width: 1rem; height: 1rem; margin-top: 0.125rem; color: var(--md-primary); }
.needs-you__row[data-kind='approval'] .needs-you__icon,
.needs-you__row[data-kind='needs_auth'] .needs-you__icon,
.needs-you__row[data-kind='uncertain_turn'] .needs-you__icon { color: var(--md-warning, #b45309); }
.needs-you__copy { display: flex; min-width: 0; flex-direction: column; }
.needs-you__label { font-size: 0.8125rem; font-weight: 500; }
.needs-you__detail, .needs-you__host {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.75rem;
    color: var(--md-on-surface-variant);
}
.needs-you__more { margin: 0.25rem 0.25rem 0; font-size: 0.75rem; color: var(--md-on-surface-variant); }
</style>
