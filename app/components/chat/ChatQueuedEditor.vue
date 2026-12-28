<script setup lang="ts">
import { onMounted, ref } from 'vue';

const props = withDefaults(defineProps<{ item: { text: string; fileNames: string[]; quotes?: unknown[] }; busy?: boolean; focus?: boolean }>(), { focus: true });
const emit = defineEmits<{ finish: [text?: string] }>();
const text = ref(props.item.text);
const editor = ref<HTMLTextAreaElement>();
onMounted(() => {
    if (props.focus) editor.value?.focus();
});
</script>

<template>
    <div class="w-full min-w-0" @keydown.stop @keydown.esc.prevent="!busy && emit('finish')">
        <textarea ref="editor" v-model="text" aria-label="Queued message" rows="2"
            class="block w-full rounded border border-(--md-border-color) p-2 text-base" :readonly="busy" />
        <div class="mt-1 flex items-center gap-2">
            <span class="flex-1 truncate" :title="item.fileNames.join(', ')">{{ item.fileNames.join(', ') }}</span>
            <UButton type="button" color="neutral" variant="ghost" size="sm" :disabled="busy"
                @click="emit('finish')">Cancel</UButton>
            <UButton type="button" color="primary" size="sm" :disabled="busy || (!text.trim() && !item.fileNames.length && !item.quotes?.length)"
                @click="emit('finish', text)">Save</UButton>
        </div>
    </div>
</template>
