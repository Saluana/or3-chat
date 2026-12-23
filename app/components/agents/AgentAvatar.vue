<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(defineProps<{ agentKey: string; size?: 'sm' | 'md' | 'tab' }>(), { size: 'md' });
const bird = computed(() => {
    switch (props.agentKey) {
        case 'codex': return 'gpt';
        case 'openclaw': return 'berry';
        case 'simulated': return 'sprout';
        default: return 'barry';
    }
});
</script>

<template>
    <picture class="agent-avatar" :class="`agent-avatar--${size}`">
        <source media="(prefers-reduced-motion: no-preference)" type="image/webp"
            :srcset="`/agent-birds/${bird}.webp`" />
        <img :src="`/agent-birds/${bird}.png`" alt="" draggable="false" />
    </picture>
</template>

<style scoped>
.agent-avatar {
    flex: none;
    width: 40px;
    height: 40px;
    display: block;
}
.agent-avatar img {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: 50%;
}
.agent-avatar--sm { width: 21px; height: 21px; }
.agent-avatar--tab { width: 100%; height: 100%; }
</style>
