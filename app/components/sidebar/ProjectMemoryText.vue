<script setup lang="ts">
import { ref, watch, nextTick } from 'vue';
import { useResizeObserver } from '@vueuse/core';
const props = defineProps<{ text: string }>();
defineEmits<{ edit: [] }>();
const label = ref<HTMLElement>();
const long = ref(false);
const expanded = ref(false);
function measure() {
    const el = label.value;
    if (el) long.value = el.scrollHeight > 3 * parseFloat(getComputedStyle(el).lineHeight) + 1;
}
useResizeObserver(label, measure);
watch(() => props.text, () => { expanded.value = false; nextTick(measure); });
</script>

<template>
    <div class="flex-1 min-w-0">
        <button type="button" class="w-full py-3 text-start text-sm" @click="$emit('edit')">
            <span ref="label" class="whitespace-pre-wrap wrap-anywhere leading-relaxed" :class="expanded ? 'block' : 'line-clamp-3'">{{ text }}</span>
        </button>
        <button v-if="long" type="button" :aria-expanded="expanded"
            class="block text-xs font-medium pb-3 text-[var(--project-accent)]" @click="expanded = !expanded">
            {{ expanded ? 'Show less' : 'Show more' }}
        </button>
    </div>
</template>
