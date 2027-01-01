<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';

const props = withDefaults(defineProps<{ item: { id?: string; text: string; fileNames: string[]; quotes?: unknown[] }; busy?: boolean; focus?: boolean }>(), { focus: true });
const emit = defineEmits<{ finish: [text?: string]; draft: [id: string, text: string] }>();
const text = ref(props.item.text);
watch(text, value => {
    if (props.item.id) emit('draft', props.item.id, value);
}, { flush: 'sync' });
const editor = ref<HTMLTextAreaElement>();
const canSave = computed(() => !props.busy && Boolean(
    text.value.trim() || props.item.fileNames.length || props.item.quotes?.length
));

function onKeydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || event.repeat || props.busy) return;
    if (event.key === 'Escape') {
        event.preventDefault();
        emit('finish');
    } else if (event.target === editor.value && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        if (canSave.value) emit('finish', text.value);
    }
}

onMounted(() => {
    if (props.focus) editor.value?.focus();
});
</script>

<template>
    <div class="w-full min-w-0" @keydown.stop="onKeydown">
        <textarea ref="editor" v-model="text" aria-label="Queued message" rows="2"
            class="block w-full rounded border border-(--md-border-color) p-2 text-base" :readonly="busy" />
        <div class="mt-1 flex items-center gap-2">
            <span class="flex-1 truncate" :title="item.fileNames.join(', ')">{{ item.fileNames.join(', ') }}</span>
            <UButton type="button" color="neutral" variant="ghost" size="sm" :disabled="busy"
                @click="emit('finish')">Cancel</UButton>
            <UButton type="button" color="primary" size="sm" :disabled="!canSave"
                @click="emit('finish', text)">Save</UButton>
        </div>
    </div>
</template>
