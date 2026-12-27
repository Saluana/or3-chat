<script setup lang="ts">
/** The shape of a conversation while it opens, with its newest words by the message box. */
</script>

<template>
    <div class="agent-chat-skeleton or3-loading-delay">
        <p class="sr-only" role="status">Loading conversation…</p>
        <div aria-hidden="true"><b /><i /><i /><i /><b /><i /><i /></div>
    </div>
</template>

<style scoped>
.agent-chat-skeleton { width: 100%; max-width: 780px; margin-inline: auto; padding: 1rem; }
.agent-chat-skeleton div { display: flex; flex-direction: column; gap: 0.75rem; }
.agent-chat-skeleton :is(b, i) { background: color-mix(in srgb, var(--md-on-surface) 7%, transparent); }
.agent-chat-skeleton b { align-self: flex-end; width: 45%; height: 2.5rem; margin-block: 0.75rem; border-radius: var(--md-border-radius-large); }
.agent-chat-skeleton i { width: 92%; height: 0.75rem; border-radius: var(--app-radius-pill, 9999px); }
.agent-chat-skeleton i + i { width: 84%; }
.agent-chat-skeleton i + i + i { width: 58%; }
</style>
