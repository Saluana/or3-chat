<script setup lang="ts">
import { ref } from 'vue';

defineProps<{ label: string; icon: string }>();
const emit = defineEmits<{ activate: [] }>();
const mounted = ref(false);

// Match Reka's trigger until first use. Keep the real trigger mounted after
// dismissal so Reka can restore focus and handle subsequent opens.
function activate(event: MouseEvent | KeyboardEvent) {
    if (event.defaultPrevented || ('button' in event && (event.button !== 0 || event.ctrlKey))) return;
    event.preventDefault();
    mounted.value = true;
    emit('activate');
}
</script>

<template>
    <UButton v-if="!mounted" size="workspace" :icon="icon" :aria-label="label"
        color="neutral" variant="ghost" square aria-haspopup="menu" aria-expanded="false"
        data-state="closed" @click="activate" @keydown.enter.space.arrow-down="activate" />
    <slot v-else />
</template>
