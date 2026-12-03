import { createApp, h, ref } from 'vue';
import { StreamMarkdown, streamMarkdownComponents } from '../../../app/utils/stream-markdown';

declare global {
    interface Window {
        renderDiagramFixture(source: string, allowedImagePrefixes: string[], streaming?: boolean): void;
        finishDiagramFixture(): void;
    }
}

window.renderDiagramFixture = (source, allowedImagePrefixes, streaming = false) => {
    const root = document.body.appendChild(document.createElement('section'));
    const open = ref(streaming);
    window.finishDiagramFixture = () => { open.value = false; };
    createApp({
        render: () => h(StreamMarkdown, {
            components: streamMarkdownComponents,
            content: '```mermaid\n' + source + (open.value ? '' : '\n```'),
            allowedImagePrefixes,
            parseIncompleteMarkdown: open.value,
        }),
    }).mount(root);
};
