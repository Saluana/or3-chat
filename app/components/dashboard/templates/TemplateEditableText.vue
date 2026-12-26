<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';

// Plain text on the public page; an in-place text field in the visual editor.
const props = withDefaults(
    defineProps<{
        value: string;
        editable?: boolean;
        placeholder?: string;
        /** What the field is, for screen readers; the placeholder is only an example. */
        label: string;
        maxlength: number;
        multiline?: boolean;
        tag?: string;
    }>(),
    { tag: 'span', placeholder: '' },
);
const emit = defineEmits<{ update: [value: string] }>();
const el = ref<HTMLElement>();

// The DOM owns the text while the field is focused, so typing never fights re-renders.
function sync() {
    if (el.value && document.activeElement !== el.value && el.value.innerText !== props.value)
        el.value.innerText = props.value;
}
onMounted(sync);
watch(() => [props.value, props.editable], () => nextTick(sync));

function clean(text: string) {
    const value = props.multiline ? text : text.replace(/\s*\n\s*/g, ' ');
    // A cleared field keeps a stray line break; it counts as empty so the placeholder returns.
    return value.trim() ? value : '';
}
function onInput() {
    const node = el.value!;
    let text = clean(node.innerText);
    if (text.length > props.maxlength) {
        text = text.slice(0, props.maxlength);
        node.innerText = text;
        const range = document.createRange();
        range.selectNodeContents(node);
        range.collapse(false);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
    }
    emit('update', text);
}
function onKeydown(event: KeyboardEvent) {
    // Escape and single-line Enter finish editing instead of closing the editor or adding a line.
    if (event.key === 'Escape' || (event.key === 'Enter' && !props.multiline)) {
        event.preventDefault();
        event.stopPropagation();
        el.value?.blur();
    }
}
function onPaste(event: ClipboardEvent) {
    event.preventDefault();
    document.execCommand('insertText', false, clean(event.clipboardData?.getData('text/plain') ?? ''));
}
</script>

<template>
    <component :is="tag" v-if="!editable">{{ value }}</component>
    <component
        :is="tag"
        v-else
        ref="el"
        class="template-editable"
        :class="{ 'is-empty': !value }"
        :style="value ? undefined : { minWidth: placeholder.length + 1 + 'ch' }"
        contenteditable="plaintext-only"
        role="textbox"
        :aria-label="label"
        :aria-multiline="multiline ? 'true' : undefined"
        :data-placeholder="placeholder"
        @input="onInput"
        @keydown="onKeydown"
        @paste="onPaste"
    />
</template>

<style scoped>
.template-editable {
    position: relative;
    min-width: 3ch;
    min-height: 1lh;
    border-radius: 4px;
    outline: 1px dashed transparent;
    outline-offset: 4px;
    cursor: text;
    transition: outline-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, var(--ease-out));
}
/* Inline fields wrap around their text; callers give block fields the `block` class. */
span.template-editable:not(.block) {
    display: inline-block;
}
/* Text on the accent colour or a cover photo sets --template-editable-color to stay visible. */
.template-editable:hover {
    outline-color: color-mix(in srgb, var(--template-editable-color, var(--ui-primary)) 60%, transparent);
}
.template-editable:focus {
    outline: 2px solid var(--template-editable-color, var(--ui-primary));
}
.template-editable.is-empty::after {
    position: absolute;
    inset: 0 auto auto 0;
    white-space: nowrap;
    content: attr(data-placeholder);
    opacity: 0.45;
    pointer-events: none;
}
</style>
