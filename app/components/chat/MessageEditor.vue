<template>
    <div
        v-bind="containerProps"
        :class="[
            'message-editor-container relative min-h-[40px]',
            containerProps?.class ?? '',
        ]"
    >
        <EditorContent
            v-if="editor"
            v-bind="editorProps"
            :class="['tiptap-editor', editorProps?.class ?? '']"
            :editor="(editor as any)"
        />
    </div>
</template>

<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { Node, type Extensions, type JSONContent } from '@tiptap/core';
import { StarterKit } from '@tiptap/starter-kit';
import { Editor, EditorContent } from '@tiptap/vue-3';
import { Markdown, type MarkdownStorage } from 'tiptap-markdown';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { MessageImage } from '~/utils/chat/message-image-node';
import { MarkdownTableKit } from '~/utils/editor/markdown-table';
import { useThemeOverrides } from '~/composables/useThemeResolver';

const props = defineProps<{
    modelValue: string;
    autofocus?: boolean;
    focusDelay?: number;
    plainText?: boolean;
}>();
const emit = defineEmits<{
    (e: 'update:modelValue', v: string): void;
    (e: 'ready'): void;
    (e: 'submit'): void;
    (e: 'cancel'): void;
}>();

const containerProps = useThemeOverrides({
    component: 'div',
    context: 'message',
    identifier: 'message.editor-container',
    isNuxtUI: false,
});

const editorProps = useThemeOverrides({
    component: 'div',
    context: 'message',
    identifier: 'message.editor',
    isNuxtUI: false,
});

const editor = ref<Editor | null>(null);
let lastEmitted = '';

function editorContent(value: string): string | JSONContent {
    if (!props.plainText) return value;
    return {
        type: 'doc',
        content: value.split('\n').map(text => ({
            type: 'paragraph',
            content: text ? [{ type: 'text', text }] : [],
        })),
    };
}

// Chat rendering treats escaped brackets as math delimiters. Encode literal
// brackets as entities so saving cannot turn them into math or Markdown links.
type MarkdownState = { esc(str: string, startOfLine?: boolean): string; text(text: string, escape?: boolean): void };
const MessageText = Node.create({
    name: 'text',
    group: 'inline',
    addStorage() {
        return {
            markdown: {
                serialize(state: MarkdownState, node: { text: string }) {
                    const esc = state.esc;
                    state.esc = (str, startOfLine) => esc.call(state, str, startOfLine)
                        .replace(/\\\[/g, '&#91;').replace(/\\\]/g, '&#93;');
                    try { state.text(node.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')); }
                    finally { state.esc = esc; }
                },
            },
        };
    },
});

type MathToken = { content: string; markup: string };
type MathInlineState = { src: string; pos: number; posMax: number; push(type: string, tag: string, nesting: 0): MathToken };
type MathMarkdownParser = {
    inline: { ruler: { before(before: string, name: string, rule: (state: MathInlineState, silent: boolean) => boolean): void } };
    renderer: { rules: Record<string, (tokens: MathToken[], index: number) => string> };
    utils: { escapeHtml(text: string): string };
};
// Keep genuine LaTeX spans distinct from literal brackets, including in mixed
// messages. Code spans/fences are consumed by markdown-it before this rule.
const MessageMath = Node.create({
    name: 'messageMath',
    inline: true,
    group: 'inline',
    content: 'text*',
    marks: '',
    addAttributes: () => ({ delimiter: { default: 'display' } }),
    parseHTML: () => [{ tag: 'span[data-message-math]', preserveWhitespace: 'full',
        getAttrs: element => ({ delimiter: element.getAttribute('data-message-math') }) }],
    renderHTML: ({ node }) => ['span', { 'data-message-math': node.attrs.delimiter }, 0],
    renderText: ({ node }) => node.attrs.delimiter === 'inline'
        ? `\\(${node.textContent}\\)` : `\\[${node.textContent}\\]`,
    addStorage() {
        return { markdown: {
            serialize(state: MarkdownState, node: { attrs: { delimiter: string }; textContent: string }) {
                const [open, close] = node.attrs.delimiter === 'inline' ? ['\\(', '\\)'] : ['\\[', '\\]'];
                state.text(open + node.textContent + close, false);
            },
            parse: { setup(parser: MathMarkdownParser) {
                parser.inline.ruler.before('escape', 'or3_message_math', (state, silent) => {
                    for (const [open, close, delimiter] of [['\\[', '\\]', 'display'], ['\\(', '\\)', 'inline']] as const) {
                        if (!state.src.startsWith(open, state.pos)) continue;
                        const start = state.pos + open.length;
                        const end = state.src.indexOf(close, start);
                        if (end < 0 || end + close.length > state.posMax) continue;
                        const content = state.src.slice(start, end);
                        if (!content.trim() || content.includes('`')) continue;
                        if (!silent) {
                            const token = state.push('or3_message_math', '', 0);
                            token.content = content;
                            token.markup = delimiter;
                        }
                        state.pos = end + close.length;
                        return true;
                    }
                    return false;
                });
                parser.renderer.rules.or3_message_math = (tokens, index) => {
                    const token = tokens[index]!;
                    return `<span data-message-math="${token.markup}">${parser.utils.escapeHtml(token.content)}</span>`;
                } },
            },
        } };
    },
});
// tiptap-markdown tracks list spacing for bullet and ordered lists only;
// without it every saved task list gains blank lines between its items.
const MessageTaskList = TaskList.extend({
    addAttributes() {
        return { ...this.parent?.(), tight: { default: true, rendered: false, parseHTML: element => !element.querySelector('p') } };
    },
});
let emitTimer: ReturnType<typeof setTimeout> | undefined;

function cancelPendingEmit(): void {
    clearTimeout(emitTimer);
    emitTimer = undefined;
}

function scheduleEmit(): void {
    cancelPendingEmit();
    emitTimer = setTimeout(flushPendingEmit, 200);
}

function serializedValue(instance: Editor): string {
    if (props.plainText) return instance.getText({ blockSeparator: '\n' });
    return (instance.storage as unknown as { markdown: MarkdownStorage }).markdown.getMarkdown();
}

// Push the debounced value out now so a save started right after typing
// (button click or shortcut) never misses the last keystrokes. Serializing
// here instead of per keystroke keeps typing smooth in long messages.
function flushPendingEmit(): void {
    if (emitTimer === undefined || !editor.value) return;
    cancelPendingEmit();
    const val = serializedValue(editor.value as Editor);
    lastEmitted = val;
    emit('update:modelValue', val);
}

async function init() {
    const extensions: Extensions = [StarterKit.configure({ codeBlock: {}, text: false }), MessageText, MessageMath, Markdown];
    // Everything a reply can contain needs a node here: Markdown the schema
    // cannot hold is flattened or dropped when the edit is saved.
    if (!props.plainText) {
        extensions.push(MarkdownTableKit, MessageTaskList, TaskItem.configure({ nested: true }), MessageImage);
    }

    const instance = new Editor({
        extensions,
        content: editorContent(props.modelValue),
        enableInputRules: !props.plainText,
        enablePasteRules: !props.plainText,
        editorProps: {
            attributes: {
                role: 'textbox',
                'aria-label': 'Edit message',
                'aria-multiline': 'true',
            },
            // Escape cancels, Ctrl/Cmd+Enter saves (plain Enter stays a newline).
            handleKeyDown: (_view, event) => {
                if (event.isComposing) return false;
                if (event.key === 'Escape') {
                    cancelPendingEmit();
                    emit('cancel');
                    return true;
                }
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    flushPendingEmit();
                    emit('submit');
                    return true;
                }
                return false;
            },
        },
        onBlur: () => flushPendingEmit(),
        onUpdate: scheduleEmit,
    });

    editor.value = instance;

    await nextTick();
    if (props.autofocus) {
        const delay =
            typeof props.focusDelay === 'number' ? props.focusDelay : 90;
        setTimeout(() => {
            try {
                instance.commands.focus('end');
            } catch {}
        }, delay);
    }
    lastEmitted = props.modelValue;
    emit('ready');
}

onMounted(() => {
    init();
});

onBeforeUnmount(() => {
    cancelPendingEmit();
    try {
        editor.value?.destroy();
    } catch {}
});

watch(
    () => props.modelValue,
    (val) => {
        const instance = editor.value;
        if (!instance || val === lastEmitted) return;

        // A parent replacement is authoritative. Drop any queued local update
        // so it cannot overwrite the newer value after the debounce expires.
        cancelPendingEmit();
        instance.commands.setContent(editorContent(val), { emitUpdate: false });
        lastEmitted = val;
    }
);
</script>

<style scoped>
.tiptap-editor {
    min-height: 40px;
    outline: none;
    font: inherit;
}
.message-editor-container {
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
}
.message-editor-container:focus-within {
    outline: var(--app-focus-ring-width, 2px) solid
        var(--md-focus-ring, var(--md-primary));
    /* Sit the ring outside the text (the bubble has room) without shifting layout. */
    outline-offset: 6px;
}
.tiptap-editor :deep(p) {
    margin: 0 0 0.5rem;
}
.tiptap-editor :deep(p:last-child) {
    margin-bottom: 0;
}
.tiptap-editor :deep(pre) {
    background: var(--md-surface-container-lowest);
    padding: 0.5rem;
    border: var(--md-border-width-subtle, var(--md-border-width)) solid var(--md-outline);
}
.tiptap-editor :deep(.ProseMirror) {
    outline: none;
}
/* The CSS reset hides headings and list markers, so edits looked unformatted. */
.tiptap-editor :deep(:is(h1, h2, h3, h4, h5, h6)) {
    margin: 0.75rem 0 0.5rem;
    font-weight: 600;
    line-height: 1.3;
}
.tiptap-editor :deep(:is(h1, h2, h3, h4, h5, h6):first-child) {
    margin-top: 0;
}
.tiptap-editor :deep(h1) {
    font-size: 1.5em;
}
.tiptap-editor :deep(h2) {
    font-size: 1.25em;
}
.tiptap-editor :deep(h3) {
    font-size: 1.125em;
}
.tiptap-editor :deep(:is(ul, ol)) {
    margin: 0 0 0.5rem;
    padding-inline-start: 1.5rem;
    list-style: disc;
}
.tiptap-editor :deep(ol) {
    list-style: decimal;
}
.tiptap-editor :deep(li > p:has(+ :is(ul, ol))),
.tiptap-editor :deep(li > :is(ul, ol):last-child) {
    margin-bottom: 0;
}
.tiptap-editor :deep(.tableWrapper) {
    max-width: 100%;
    margin: 0 0 0.5rem;
    overflow-x: auto;
}
.tiptap-editor :deep(table) {
    margin: 0;
    border-collapse: collapse;
}
.tiptap-editor :deep(:is(th, td)) {
    min-width: 5rem;
    padding: 0.375rem 0.625rem;
    border: max(1px, var(--md-border-width, 1px)) solid var(--md-border-color);
    vertical-align: top;
}
.tiptap-editor :deep(th) {
    background: var(--md-surface-container);
    font-weight: 600;
}
.tiptap-editor :deep(:is(th, td) > p) {
    margin: 0;
}
.tiptap-editor :deep(ul[data-type='taskList']) {
    margin: 0 0 0.5rem;
    padding: 0;
    list-style: none;
}
.tiptap-editor :deep(ul[data-type='taskList'] li) {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    padding: 0;
}
.tiptap-editor :deep(ul[data-type='taskList'] li > label) {
    flex: 0 0 auto;
    user-select: none;
}
.tiptap-editor :deep(ul[data-type='taskList'] li > label input) {
    accent-color: var(--md-primary);
}
.tiptap-editor :deep(ul[data-type='taskList'] li > div) {
    flex: 1 1 auto;
    min-width: 0;
}
.tiptap-editor :deep([data-message-image]) {
    padding: 0.125rem 0.5rem;
    border: max(1px, var(--md-border-width, 1px)) dashed var(--md-outline);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    color: var(--md-on-surface-variant);
    font-size: 0.875em;
}
.tiptap-editor :deep([data-message-image].ProseMirror-selectednode) {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
}
</style>
