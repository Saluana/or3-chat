<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { paragraphRuns } from './template-sections';
import { Schema, type Mark, type Node as ProseNode } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { toggleMark } from '@tiptap/pm/commands';
import { history, undo, redo } from '@tiptap/pm/history';
import { keymap } from '@tiptap/pm/keymap';
import { isTemplateLink, type TextFormatting } from '~~/shared/workspace-templates/schema';

const props = defineProps<{
    value: string;
    formatting?: TextFormatting;
    label: string;
    placeholder: string;
    maxlength: number;
}>();
const emit = defineEmits<{ update: [value: string, formatting?: TextFormatting] }>();
const schema = new Schema({
    nodes: { doc: { content: 'text*' }, text: { group: 'inline' } },
    marks: {
        bold: { toDOM: () => ['strong', 0] },
        italic: { toDOM: () => ['em', 0] },
        link: {
            attrs: { href: {} },
            inclusive: false,
            toDOM: (mark) => ['a', { href: mark.attrs.href, class: 'underline' }, 0],
        },
    },
});
function doc() {
    const nodes = paragraphRuns(props.value, props.formatting).map((run) => {
        const marks: Mark[] = [];
        if (run.bold) marks.push(schema.mark('bold'));
        if (run.italic) marks.push(schema.mark('italic'));
        if (run.href) marks.push(schema.mark('link', { href: run.href }));
        return schema.text(run.text, marks);
    });
    return schema.node('doc', null, nodes);
}
function formatting(node: ProseNode) {
    const runs: TextFormatting = [];
    node.forEach((child, from) => {
        if (!child.marks.length) return;
        const run: TextFormatting[number] = { from, to: from + child.nodeSize };
        for (const mark of child.marks) {
            if (mark.type.name === 'link') run.href = mark.attrs.href;
            if (mark.type.name === 'bold') run.bold = true;
            if (mark.type.name === 'italic') run.italic = true;
        }
        runs.push(run);
    });
    return runs;
}
const container = ref<HTMLElement>();
const host = ref<HTMLElement>();
const selection = ref(false),
    linking = ref(false),
    href = ref('');
let view: EditorView | undefined;
function dispatch(tr: Transaction) {
    if (!view) return;
    const runs = tr.docChanged ? formatting(tr.doc) : [];
    if (tr.docChanged && (tr.doc.content.size > props.maxlength || runs.length > 256)) return;
    view.updateState(view.state.apply(tr));
    selection.value = !view.state.selection.empty;
    if (!selection.value) linking.value = false;
    if (tr.docChanged) emit('update', tr.doc.textContent, runs.length ? runs : undefined);
}
function clearToolbar(event: FocusEvent) {
    if (!container.value?.contains(event.relatedTarget as Node | null)) selection.value = linking.value = false;
}
function toggle(name: 'bold' | 'italic') {
    if (view) {
        toggleMark(schema.marks[name]!)(view.state, view.dispatch);
        view.focus();
    }
}
function editLink() {
    if (!view) return;
    const { from, to } = view.state.selection;
    let current = '';
    view.state.doc.nodesBetween(from, to, (node) => {
        current ||= node.marks.find((m) => m.type.name === 'link')?.attrs.href ?? '';
    });
    href.value = current;
    linking.value = true;
    nextTick(() => container.value?.querySelector('input')?.focus());
}
function saveLink(remove = false) {
    if (!view || (!remove && !isTemplateLink(href.value.trim()))) return;
    const { from, to } = view.state.selection;
    const tr = view.state.tr.removeMark(from, to, schema.marks.link);
    if (!remove) tr.addMark(from, to, schema.mark('link', { href: href.value.trim() }));
    view.dispatch(tr);
    linking.value = false;
    view.focus();
}
onMounted(() => {
    view = new EditorView(host.value!, {
        state: EditorState.create({
            schema,
            doc: doc(),
            plugins: [
                history(),
                keymap({
                    'Mod-b': toggleMark(schema.marks.bold!),
                    'Mod-i': toggleMark(schema.marks.italic!),
                    'Mod-z': undo,
                    'Mod-Shift-z': redo,
                    'Mod-y': redo,
                    Enter: (state, send) => {
                        send?.(state.tr.insertText('\n'));
                        return true;
                    },
                }),
            ],
        }),
        attributes: {
            role: 'textbox',
            'aria-label': props.label,
            'aria-multiline': 'true',
            'data-placeholder': props.placeholder,
            class: 'template-editable min-h-[1lh] whitespace-pre-wrap wrap-anywhere rounded focus-visible:outline-2 focus-visible:outline-primary',
        },
        dispatchTransaction: dispatch,
        handlePaste(editor, event) {
            const { doc, selection, tr } = editor.state;
            // Keep what fits, like a native maxlength field. dispatch() refuses longer text.
            const room = Math.max(0, props.maxlength - doc.content.size + selection.to - selection.from);
            const text = (event.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n').slice(0, room)
                .replace(/[\uD800-\uDBFF]$/, '');
            if (text) editor.dispatch(tr.insertText(text));
            return true;
        },
        handleDrop: () => true,
        handleKeyDown(editor, event) {
            if (event.key !== 'Escape') return false;
            editor.dom.blur();
            event.stopPropagation();
            return true;
        },
    });
});
watch(
    () => [props.value, props.formatting],
    () => {
        if (!view) return;
        const next = doc();
        if (!next.eq(view.state.doc))
            view.updateState(EditorState.create({ doc: next, plugins: view.state.plugins }));
    },
);
onBeforeUnmount(() => view?.destroy());
</script>
<template>
    <div ref="container" class="relative" @focusout="clearToolbar">
        <div ref="host" :class="{ 'paragraph-empty': !value }" />
        <div
            v-if="selection"
            role="toolbar"
            aria-label="Text formatting"
            class="absolute bottom-full left-0 z-30 flex max-w-full items-center gap-1 rounded-lg border border-default bg-default p-1 text-default shadow-md"
        >
            <template v-if="!linking">
                <UButton
                    v-for="name in ['bold', 'italic'] as const"
                    :key="name"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    square
                    :icon="'i-lucide-' + name"
                    :aria-label="name === 'bold' ? 'Bold' : 'Italic'"
                    @mousedown.prevent
                    @click="toggle(name)"
                />
                <UButton
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    square
                    icon="i-lucide-link"
                    aria-label="Edit link"
                    @mousedown.prevent
                    @click="editLink"
                />
            </template>
            <template v-else>
                <UInput
                    v-model="href"
                    type="url"
                    size="xs"
                    placeholder="https://"
                    aria-label="Link URL"
                    :maxlength="2048"
                    @keydown.enter.prevent="saveLink()"
                    @keydown.esc.stop.prevent="
                        linking = false;
                        view?.focus();
                    "
                />
                <UButton size="xs" :disabled="!isTemplateLink(href.trim())" @click="saveLink()">Apply</UButton>
                <UButton
                    size="xs"
                    variant="ghost"
                    square
                    icon="i-lucide-unlink"
                    aria-label="Remove link"
                    @click="saveLink(true)"
                />
            </template>
        </div>
    </div>
</template>
<style scoped>
.paragraph-empty :deep(.template-editable)::before {
    content: attr(data-placeholder);
    float: left;
    height: 0;
    opacity: 0.5;
    pointer-events: none;
}
</style>
