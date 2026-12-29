import { Editor, Extension, type JSONContent } from '@tiptap/core';
import { TableKit } from '@tiptap/extension-table';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Markdown } from 'tiptap-markdown';
import { registerLatexSpans, type MathMarkdownParser } from '~/utils/editor/markdown-latex';
import { DocumentStarterKit } from '~/utils/documents/document-starter-kit';
import { isAllowedDocumentHref } from '~/utils/documents/document-href';

type CaptionToken = { type: string; tag: string; content: string; markup: string };
type ImageToken = CaptionToken & { children: CaptionToken[]; attrGet(name: string): string | null };
type MarkdownItLike = {
    renderer: { rules: Record<string, (tokens: ImageToken[], index: number) => string> };
    utils: { escapeHtml(text: string): string };
};

/**
 * Documents have no math node, so math is stored as its `$`-delimited source
 * rather than losing its backslashes. Registered through tiptap-markdown's
 * per-extension parse hook, so it applies to the parser that builds the doc.
 */
const LatexDelimiters = Extension.create({
    name: 'or3LatexDelimiters',
    addStorage() {
        return {
            markdown: {
                parse: {
                    setup(markdownit: MathMarkdownParser) {
                        registerLatexSpans(markdownit, 'or3_latex_math', { display: '$$', inline: '$' });
                        markdownit.renderer.rules.or3_latex_math = (tokens, index) => {
                            const token = tokens[index]!;
                            return markdownit.utils.escapeHtml(`${token.markup}${token.content}${token.markup}`);
                        };
                    },
                },
            },
        };
    },
});

/**
 * Documents only hold images saved in the workspace. Keep a remote image as a
 * link to it instead of dropping it, using plain text where it is already
 * inside a link.
 */
const RemoteImageLinks = Extension.create({
    name: 'or3RemoteImageLinks',
    addStorage() {
        return {
            markdown: {
                parse: {
                    setup(markdownit: MarkdownItLike) {
                        markdownit.renderer.rules.image = (tokens, index) => {
                            const { escapeHtml } = markdownit.utils;
                            const token = tokens[index]!;
                            const src = token.attrGet('src') ?? '';
                            if (token.content.startsWith('file-hash:') || !/^https?:/iu.test(src) || !isAllowedDocumentHref(src)) return '';
                            // The raw caption still has Markdown delimiters and entities.
                            // Use its parsed text, including escaped punctuation and code.
                            const caption = token.children.map(({ type, markup, content }) => {
                                if (type === 'softbreak' || type === 'hardbreak') return ' ';
                                return type === 'or3_latex_math' ? `${markup}${content}${markup}` : content;
                            }).join('');
                            const label = escapeHtml(caption.trim() || src);
                            const depth = tokens.slice(0, index).reduce((total, { type }) =>
                                total + (type === 'link_open' ? 1 : type === 'link_close' ? -1 : 0), 0);
                            return depth > 0 ? label : `<a href="${escapeHtml(src)}">${label}</a>`;
                        };
                    },
                },
            },
        };
    },
});

// The Markdown plugin labels a whole list as a checklist when *any* item
// has a checkbox. TipTap needs homogeneous runs or it inserts empty items.
function splitTaskLists(root: HTMLElement) {
    for (const list of root.querySelectorAll('ul.contains-task-list, ol.contains-task-list')) {
        const items = Array.from(list.children);
        if (list.localName === 'ul' && items.every(item => item.classList.contains('task-list-item'))) continue;
        let group: HTMLElement | undefined;
        for (const [index, item] of items.entries()) {
            const task = item.classList.contains('task-list-item');
            if (!group || group.hasAttribute('data-type') !== task) {
                group = root.ownerDocument.createElement(task ? 'ul' : list.localName);
                if (task) group.dataset.type = 'taskList';
                else if (list.localName === 'ol') {
                    group.setAttribute('start', String(Number(list.getAttribute('start') ?? 1) + index));
                }
                list.before(group);
            }
            group.append(item);
        }
        list.remove();
    }
}

function prepareMarkdownDOM(root: HTMLElement) {
    splitTaskLists(root);
    // A list item must start with a paragraph. Without an explicit empty
    // one, ProseMirror lifts the nested list out of its parent item.
    for (const list of root.querySelectorAll('li > ul:first-child, li > ol:first-child')) {
        if (!list.previousSibling?.textContent?.trim()) list.before(root.ownerDocument.createElement('p'));
    }
    // Tell ProseMirror to preserve spaces and tabs in inline code only.
    // This intermediate DOM is discarded after parsing.
    for (const code of root.querySelectorAll('code')) {
        if (!code.closest('pre')) code.style.whiteSpace = 'pre';
        // TipTap removes these whitespace-only text nodes. Inside a code block
        // ProseMirror reads each break as a literal newline.
        else if (!code.childElementCount && /^\n(?:\s\s)?$/u.test(code.textContent)) {
            code.replaceChildren(...Array.from(code.textContent, ch =>
                ch === '\n' ? root.ownerDocument.createElement('br') : ch));
        }
    }
}

const DocumentMarkdown = Extension.create({
    name: 'or3DocumentMarkdown',
    addStorage() { return { markdown: { parse: { updateDOM: prepareMarkdownDOM } } }; },
});

/**
 * Convert message Markdown into the TipTap JSON shape stored by documents.
 * The node set mirrors the document editor's core schema (headings 1–3,
 * task lists, tables) so structure survives instead of collapsing to text.
 *
 * These imports intentionally stay static. This conversion is a core message
 * action, and deferring the editor dependencies left the action vulnerable to
 * stale or cleared Vite optimizer chunks in development.
 */
export function markdownToTipTapDoc(source: string): JSONContent {
    // Leading indentation and trailing spaces can be part of a code block.
    if (!source.trim()) return { type: 'doc', content: [] };

    const editor = new Editor({
        // Parsing populates editor.state before mount. JSON conversion needs no editor view.
        element: null,
        extensions: [
            DocumentStarterKit,
            TaskList,
            TaskItem.configure({ nested: true }),
            TableKit,
            Markdown,
            LatexDelimiters,
            RemoteImageLinks,
            DocumentMarkdown,
        ],
        content: source.replace(/^\uFEFF/u, ''),
    });

    try {
        const document: JSONContent = editor.getJSON();
        if (document.type !== 'doc') {
            throw new Error('Markdown conversion did not produce a document');
        }
        return document;
    } finally {
        editor.destroy();
    }
}
