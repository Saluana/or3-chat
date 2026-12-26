<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';

defineProps<{ installed: boolean; phase: number; name: string }>();
const stages = ['Review signed release and permissions', 'Download and verify the package', 'Test startup in this browser', 'Install for the site', 'Save the Shop listing'];
const seconds = ref(0);
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
    const start = Date.now();
    timer = setInterval(() => { seconds.value = Math.floor((Date.now() - start) / 1000); }, 1000);
});
onUnmounted(() => clearInterval(timer));
</script>

<template>
    <section class="space-y-4 py-2">
        <div class="flex items-center justify-between gap-3">
            <h3 class="font-semibold wrap-anywhere">Adding {{ name }}</h3>
            <span class="text-sm tabular-nums text-(--ui-text-muted)">{{ seconds }}s</span>
        </div>
        <ol class="space-y-3 text-sm" role="status">
            <li v-for="(label, index) in stages" v-show="!installed || index === 0 || index === 4" :key="label" class="flex items-center gap-3"
                :class="index === phase ? 'font-semibold' : 'text-(--ui-text-muted)'"
                :aria-current="index === phase ? 'step' : undefined">
                <UIcon :name="index < phase ? 'i-lucide-circle-check' : index === phase ? 'i-lucide-loader-circle' : 'i-lucide-clock'"
                    class="size-5 shrink-0" :class="{ 'motion-safe:animate-spin': index === phase }" aria-hidden="true" />
                <span class="sr-only">{{ index < phase ? 'Complete' : index === phase ? 'In progress' : 'Waiting' }}</span>{{ label }}
            </li>
        </ol>
        <p v-if="!installed" class="text-sm text-(--ui-text-muted)">Keep this tab open for the browser check. This won’t turn the plugin on for members.</p>
    </section>
</template>
