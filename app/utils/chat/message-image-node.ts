import { Node, mergeAttributes } from '@tiptap/core';

type ImageToken = { content: string; attrGet(name: string): string | null };
type ImageMarkdownParser = {
    renderer: { rules: Record<string, (tokens: ImageToken[], index: number) => string> };
    utils: { escapeHtml(text: string): string };
};
type MarkdownState = { write(content: string): void };

const parens = { '(': '%28', ')': '%29' } as Record<string, string>;

/**
 * Keeps an image's Markdown intact while a message is edited. The editor shows
 * a labelled chip and never requests the source: chat blocks remote images, and
 * generated ones are stored as placeholders that ChatMessage fills in.
 */
export const MessageImage = Node.create({
    name: 'messageImage',
    inline: true,
    group: 'inline',
    atom: true,
    addAttributes: () => ({
        // `alt` holds the label's Markdown source, so it is written back verbatim.
        src: { default: '', parseHTML: (element) => element.getAttribute('data-src'), rendered: false },
        alt: { default: '', parseHTML: (element) => element.getAttribute('data-alt'), rendered: false },
        title: { default: null, parseHTML: (element) => element.getAttribute('data-title'), rendered: false },
    }),
    parseHTML: () => [{ tag: 'span[data-message-image]' }],
    renderHTML: ({ node, HTMLAttributes }) => {
        const { src, alt, title } = node.attrs as { src: string; alt: string; title: string | null };
        const name = alt.startsWith('file-hash:') ? '' : alt;
        return ['span', mergeAttributes(HTMLAttributes, {
            'data-message-image': '', 'data-src': src, 'data-alt': alt, 'data-title': title,
        }), name ? `Image: ${name}` : 'Image'];
    },
    addStorage: () => ({
        markdown: {
            serialize(state: MarkdownState, node: { attrs: { src: string; alt: string; title: string | null } }) {
                const { src, alt, title } = node.attrs;
                const target = src.replace(/[()]/g, (paren) => parens[paren]!);
                state.write(`![${alt}](${target}${title ? ` "${title.replace(/["\\]/g, '\\$&')}"` : ''})`);
            },
            parse: {
                setup(parser: ImageMarkdownParser) {
                    parser.renderer.rules.image = (tokens, index) => {
                        const { escapeHtml } = parser.utils;
                        const token = tokens[index]!;
                        const title = token.attrGet('title');
                        return `<span data-message-image data-src="${escapeHtml(token.attrGet('src') ?? '')}"`
                            + ` data-alt="${escapeHtml(token.content)}"`
                            + `${title ? ` data-title="${escapeHtml(title)}"` : ''}></span>`;
                    };
                },
            },
        },
    }),
});
