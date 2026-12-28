<script lang="ts">
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const detail = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
</script>

<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ at: number; readBy?: string; sent?: boolean }>();
const description = computed(() => props.readBy
    ? `${props.readBy} retrieved this message on ${detail.format(props.at)}`
    : `${props.sent ? 'Sent' : 'Received'} ${detail.format(props.at)}`);
</script>

<template>
    <time class="shrink-0 self-center whitespace-nowrap text-xs tabular-nums text-(--md-on-surface-variant)"
        :class="readBy || sent ? 'mr-1' : 'order-last ml-1'"
        :datetime="new Date(at).toISOString()" :title="description" :aria-label="description">
        {{ readBy ? 'Read ' : sent ? 'Sent ' : '' }}{{ time.format(at) }}
    </time>
</template>
