import './stream-markdown-languages';
// Keep required math styles behind the renderer's lazy boundary, but ready
// before it mounts. Idle loading can expose unstyled formulas during a stream.
import 'katex/dist/katex.min.css';
import { WorkerCodeBlock } from './markdown/worker-code-block';
import { computed, defineComponent, h, watch, type PropType } from 'vue';
import { MermaidBlock } from 'streamdown-vue';
import { prepareLocalMermaid, renderLocalMermaid } from './markdown/local-mermaid.mjs';

const ChatMermaidBlock = defineComponent({
    props: {
        code: { type: String, required: true },
        streaming: Boolean,
        allowedImagePrefixes: { type: Array as PropType<string[]>, required: true },
    },
    setup(props) {
        const local = computed(() => props.allowedImagePrefixes.length === 2
            && props.allowedImagePrefixes.includes('data:image/') && props.allowedImagePrefixes.includes('blob:'));
        if (typeof document !== 'undefined') {
            watch(local, enabled => {
                // The render retries if preparation of this private fence fails.
                if (enabled) void prepareLocalMermaid(props.code).catch(() => {});
            }, { immediate: true });
        }
        return () => h(MermaidBlock, {
            code: props.code,
            streaming: props.streaming,
            renderDiagram: local.value ? renderLocalMermaid : undefined,
        });
    },
});

export const documentationMarkdownPrefixes = ['https://', 'http://', '/'];
export const streamMarkdownComponents = { codeblock: WorkerCodeBlock, mermaid: ChatMermaidBlock };
export { StreamMarkdown, useShikiHighlighter } from 'streamdown-vue';
