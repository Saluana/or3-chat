<script setup lang="ts">
// A trusted chat home widget, registered in the browser by workspace-chat-home.spec.ts.
import { computed, ref } from 'vue';

const props = defineProps<{
    placementId: string;
    width: 'compact' | 'regular';
    settings: Readonly<Record<string, string>>;
    preview: boolean;
}>();

const checkIns = ref(props.preview ? 12 : 3);
const goal = computed(() => props.settings.goal === 'high' ? 20 : 10);
</script>

<template>
    <section class="pulse" :data-width="width" :data-placement="placementId" aria-label="Team pulse">
        <header class="pulse-head">
            <span class="pulse-dot" aria-hidden="true" />
            <h3>{{ preview ? 'Team pulse (sample)' : 'Team pulse' }}</h3>
        </header>
        <p class="pulse-count"><strong>{{ checkIns }}</strong> of {{ goal }} check-ins</p>
        <div class="pulse-bar" aria-hidden="true"><span :style="{ width: Math.min(100, checkIns / goal * 100) + '%' }" /></div>
        <button v-if="!preview" type="button" class="pulse-button" @click="checkIns++">Check in</button>
    </section>
</template>

<style scoped>
.pulse {
    display: grid;
    gap: 10px;
    padding: 18px;
    border-radius: calc(var(--md-border-radius, 10px) * 2);
    color: var(--md-on-primary-container);
    background: linear-gradient(135deg, var(--md-primary-container), color-mix(in srgb, var(--md-tertiary-container, var(--md-primary-container)) 70%, transparent));
}
.pulse-head { display: flex; align-items: center; gap: 8px; }
.pulse-head h3 { margin: 0; font-size: 15px; font-weight: 600; }
.pulse-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--md-primary); box-shadow: 0 0 0 4px color-mix(in srgb, var(--md-primary) 25%, transparent); }
.pulse-count { margin: 0; font-size: 13px; }
.pulse-count strong { font-size: 28px; font-weight: 700; margin-inline-end: 4px; }
.pulse-bar { height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--md-on-primary-container) 15%, transparent); overflow: hidden; }
.pulse-bar span { display: block; height: 100%; background: var(--md-primary); transition: width 0.2s ease; }
.pulse-button {
    justify-self: start;
    padding: 6px 12px;
    border-radius: 999px;
    font-size: 13px;
    font-weight: 600;
    color: var(--md-on-primary);
    background: var(--md-primary);
}
.pulse[data-width='compact'] .pulse-count strong { font-size: 22px; }
</style>
