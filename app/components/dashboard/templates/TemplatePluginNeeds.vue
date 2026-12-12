<script setup lang="ts">
import { computed, useId } from 'vue';
import type { TemplatePluginList } from '~~/shared/shop/view';

type Item = TemplatePluginList['items'][number];
const props = defineProps<{ items: Item[] }>();

const headingId = useId();
const badges = { free: 'Free', plan: 'Paid plan', unavailable: 'Not available now' } as const;

function named(items: Item[], one: string, many: string) {
    const names = items.map((item) => item.name);
    if (!names.length) return '';
    if (names.length === 1) return ` ${names[0]} ${one}.`;
    return names.length === 2 ? ` ${names.join(' and ')} ${many}.` : ` ${names.length} plugins ${many}.`;
}
const summary = computed(() =>
    // With the Shop closed there are no terms, so the page does not mention paying.
    (props.items.some((item) => item.terms) ? 'You can create this workspace now without paying.' : 'You can create this workspace now.') +
    named(props.items.filter((item) => item.terms === 'free' && !item.optional && !item.externalCostNote), 'is included for free', 'are included for free') +
    named(props.items.filter((item) => item.terms === 'plan'), 'needs a paid plan, which you can get later', 'need a paid plan, which you can get later'),
);
</script>
<template>
    <section :aria-labelledby="headingId" data-template-needs class="mx-auto mt-12 w-full max-w-3xl px-5 @3xl:px-8">
        <h2 :id="headingId" class="text-xl font-semibold text-highlighted">What you’ll need</h2>
        <p class="mt-1.5 text-sm leading-relaxed text-pretty text-muted">{{ summary }}</p>
        <ul class="mt-4 divide-y divide-default rounded-xl border border-default">
            <li
                v-for="(item, index) in items"
                :key="index"
                class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-3"
            >
                <div class="min-w-0 flex-1 basis-56">
                    <h3 class="font-medium wrap-anywhere text-highlighted">{{ item.name }}</h3>
                    <p v-if="item.description" class="mt-0.5 text-sm wrap-anywhere text-muted">{{ item.description }}</p>
                    <p v-if="item.externalCostNote" class="mt-1 text-sm wrap-anywhere text-toned">{{ item.externalCostNote }}</p>
                </div>
                <div class="flex shrink-0 flex-wrap gap-1.5">
                    <span class="template-need-badge">{{ item.optional ? 'Optional' : 'Required' }}</span>
                    <span v-if="item.terms" class="template-need-badge template-need-badge--terms">{{ badges[item.terms] }}</span>
                </div>
            </li>
        </ul>
    </section>
</template>

<style scoped>
/* Built from the page's own surface colours, so it stays readable on any page background. */
.template-need-badge {
    border: 1px solid var(--ui-border);
    border-radius: 999px;
    padding: 1px 9px;
    color: var(--ui-text-muted);
    font-size: 12px;
    line-height: 18px;
    white-space: nowrap;
}
.template-need-badge--terms {
    background: var(--ui-bg-elevated);
    color: var(--ui-text-highlighted);
    font-weight: 500;
}
</style>
