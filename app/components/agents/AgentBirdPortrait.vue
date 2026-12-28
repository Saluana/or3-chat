<script setup lang="ts">
import { ref, watch } from 'vue';
import { useIntersectionObserver, usePreferredReducedMotion } from '@vueuse/core';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { loadBirdImage, type Bird } from './birds';

const props = defineProps<{ bird: Bird; fallback: string; animated?: boolean }>();
const container = ref<HTMLElement>();
const visible = ref(false);
const motion = usePreferredReducedMotion();
const image = ref('');
const still = ref(false);
const session = useAgentSession();
useIntersectionObserver(container, ([entry]) => { visible.value = !!entry?.isIntersecting; });

watch([visible, () => props.bird, motion, () => props.animated, () => props.bird.portrait ? null : session.state.status], async ([show, bird, preference], _, invalidate) => {
    let active = true;
    invalidate(() => { active = false; });
    if (!show) {
        image.value = '';
        return;
    }
    try {
        const portrait = bird.portrait || await session.loadBird(bird.id, 'portrait');
        if (!active) return;
        if (!portrait) throw Error('Portrait unavailable');
        await loadBirdImage(portrait);
        if (!active) return;
        still.value = true;
        image.value = portrait;
    } catch {
        if (active) {
            still.value = false;
            image.value = bird.portrait ? props.fallback : '';
        }
        return;
    }
    if (preference === 'reduce' || props.animated === false) return;
    try {
        const poses = bird.poses || await session.loadBird(bird.id, 'poses');
        if (!poses || !active) return;
        await loadBirdImage(poses);
        if (active) {
            still.value = false;
            image.value = poses;
        }
    } catch {
        // The cached portrait still has both awake and asleep poses.
    }
});
</script>

<template>
    <span ref="container" :class="{ portrait: still, waiting: !image }"
        :style="{ backgroundImage: image ? 'url(' + image + ')' : undefined }" />
</template>
