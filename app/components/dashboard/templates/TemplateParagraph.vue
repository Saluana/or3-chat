<script setup lang="ts">
import { paragraphRuns } from './template-sections';
import type { TextFormatting } from '~~/shared/workspace-templates/schema';

const props = defineProps<{
    value: string;
    formatting?: TextFormatting;
    editable?: boolean;
    label: string;
    placeholder: string;
    maxlength: number;
}>();
const emit = defineEmits<{ update: [value: string, formatting?: TextFormatting] }>();
const Editor = defineAsyncComponent(() => import('./TemplateParagraphEditor.vue'));
const runs = computed(() => paragraphRuns(props.value, props.formatting));
</script>

<template>
    <Editor v-if="editable" v-bind="props" @update="(text, marks) => emit('update', text, marks)" />
    <p v-else class="whitespace-pre-wrap wrap-anywhere">
        <component
            :is="run.href ? 'a' : 'span'"
            v-for="(run, i) in runs"
            :key="i"
            :href="run.href"
            :rel="run.href ? 'nofollow ugc' : undefined"
            :class="{ 'font-bold': run.bold, italic: run.italic, 'underline underline-offset-2': run.href }"
            >{{ run.text }}</component
        >
    </p>
</template>
