<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ text: string; query: string }>();
const parts = computed(() => {
    const { text, query } = props;
    if (!query) return [text];
    const lower = text.toLowerCase();
    const result = [];
    let start = 0;
    for (let at = lower.indexOf(query); at >= 0; at = lower.indexOf(query, start)) {
        result.push(text.slice(start, at), text.slice(at, at + query.length));
        start = at + query.length;
    }
    return [...result, text.slice(start)];
});
</script>

<template>
    <template v-for="(part, index) in parts" :key="index"><mark v-if="index % 2">{{ part }}</mark><template v-else>{{ part }}</template></template>
</template>

<style scoped>
mark { background: var(--md-primary-container); color: var(--md-on-primary-container); }
</style>
