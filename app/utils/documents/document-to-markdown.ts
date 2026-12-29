import type { Extensions, JSONContent, Mark as TipTapMark, Node as TipTapNode } from '@tiptap/core';
import type { MarkdownStorage, MarkdownMarkSpec, MarkdownNodeSpec } from 'tiptap-markdown';
import { Or3DocumentImage } from '~/extensions/or3-document-image';
import { getDb } from '~/db/client';
import { getFileBlob } from '~/db/files';
import { readBounded } from '~~/shared/files/read-bounded';
import { MarkdownTableKit } from '~/utils/editor/markdown-table';
import { loadDocumentEditorExtensions } from './document-editor-schema';
import { markdownLinkTarget } from './document-href';
import { DocumentStarterKit } from './document-starter-kit';

function codeFence(text: string, minimum: number): string {
    let length = minimum;
    for (const [run] of text.matchAll(/`+/gu)) length = Math.max(length, run.length + 1);
    return '`'.repeat(length);
}

function inlineDelimiter(text: string, opening: boolean): string {
    const fence = codeFence(text, 1);
    // Markdown strips a space from each end of a padded code span.
    if (fence.length === 1 && !/^ .+ $/u.test(text)) return fence;
    return opening ? fence + ' ' : ' ' + fence;
}

const inlineCodeMarkdown: MarkdownMarkSpec = {
    serialize: {
        escape: false,
        open: (_state, _mark, parent, index) => inlineDelimiter(parent.child(index).textContent, true),
        close: (_state, _mark, parent, index) => inlineDelimiter(parent.child(index - 1).textContent, false),
    },
};

const linkMarkdown: MarkdownMarkSpec = {
    serialize: {
        mixable: true,
        open(state, mark, parent, index) {
            const node = parent.child(index);
            // Only a single unformatted URL can use the angle-bracket shorthand.
            const auto = !mark.attrs.title && node.text === mark.attrs.href && /^\w+:[^\s<>]+$/u.test(node.text ?? '')
                && node.marks.at(-1) === mark
                && (index + 1 === parent.childCount || !mark.isInSet(parent.child(index + 1).marks));
            if ('inAutolink' in state) state.inAutolink = auto;
            return auto ? '<' : '[';
        },
        close(state, mark) {
            if ('inAutolink' in state && state.inAutolink) {
                state.inAutolink = false;
                return '>';
            }
            return '](' + markdownLinkTarget(String(mark.attrs.href), String(mark.attrs.title ?? '')) + ')';
        },
    },
};

const codeMarkdown: MarkdownNodeSpec = {
    serialize(state, node) {
        // A Markdown example may itself contain closing fences.
        const text = node.textContent;
        const fence = codeFence(text, 3);
        state.write(fence + String(node.attrs.language ?? '') + '\n');
        state.text(text, false);
        // The parser consumes one newline as part of the closing fence.
        if (text) state.write('\n');
        state.write(fence);
        state.closeBlock(node);
    },
};

const breakMarkdown: MarkdownNodeSpec = {
    serialize(state, _node, parent, index) {
        // A physical newline ends an ATX heading. At the end of a block
        // Markdown also discards a trailing break, so use an inline tag.
        const inline = parent.type.name === 'heading' || index === parent.childCount - 1
            || ('inTable' in state && state.inTable);
        state.write(inline ? '<br>' : '\\\n');
    },
};

const listMarkdown: MarkdownNodeSpec = {
    serialize(state, node, parent, index) {
        // Blank lines alone do not separate adjacent Markdown lists.
        let alternate = false;
        for (let i = index - 1; i >= 0 && parent.child(i).type === node.type; i--) {
            alternate = !alternate;
        }
        if (node.type.name !== 'orderedList') {
            state.renderList(node, '  ', () => alternate ? '* ' : '- ');
            return;
        }
        // Zero is a valid first ordinal.
        const start = Number(node.attrs.start ?? 1);
        const width = String(start + node.childCount - 1).length;
        const marker = alternate ? ') ' : '. ';
        state.renderList(node, ' '.repeat(width + 2), i => String(start + i).padStart(width) + marker);
    },
};

const paragraphMarkdown: MarkdownNodeSpec = {
    serialize(state, node, parent, index) {
        // A bare checkbox loses its required separator when Markdown trims
        // the line. Keep the task without adding visible text.
        if (!index && !node.childCount && parent.type.name === 'taskItem') state.write('&#32;');
        // Blank lines alone merge sibling lists and lose the second start.
        // A block tag inside a list item would swallow its nested Markdown.
        else if (!node.childCount && (parent.type.name === 'doc' || parent.type.name === 'blockquote')
            && index > 0 && index + 1 < parent.childCount
            && ['orderedList', 'bulletList', 'taskList'].includes(parent.child(index - 1).type.name)) {
            // Only the first blank follows a list. Skip the rest of the gap.
            let next = index + 1;
            while (next < parent.childCount && parent.child(next).type === node.type && !parent.child(next).childCount) {
                next++;
            }
            if (next < parent.childCount && parent.child(next).type === parent.child(index - 1).type) {
                state.write('<p></p>');
            }
        }
        else state.renderInline(node);
        state.closeBlock(node);
    },
};

const exportSerializers = new Map<string, MarkdownNodeSpec>([
    ['codeBlock', codeMarkdown],
    ['hardBreak', breakMarkdown],
    ['orderedList', listMarkdown],
    ['bulletList', listMarkdown],
    ['taskList', listMarkdown],
    ['paragraph', paragraphMarkdown],
]);

function withExportSerializer(extension: Extensions[number]) {
    if (extension.name === 'code' || extension.name === 'link') return (extension as TipTapMark).extend({
        addStorage() { return { ...this.parent?.(), markdown: extension.name === 'link' ? linkMarkdown : inlineCodeMarkdown }; },
    });
    const markdown = exportSerializers.get(extension.name);
    if (!markdown) return extension;
    return (extension as TipTapNode).extend({
        addStorage() { return { ...this.parent?.(), markdown }; },
    });
}

const ExportStarterKit = DocumentStarterKit.extend({
    addExtensions() {
        return (this.parent?.() ?? []).map(withExportSerializer);
    },
});

function hasMarkdownSerializer(storage: unknown): storage is Pick<MarkdownStorage, 'getMarkdown'> {
    return typeof storage === 'object' && storage !== null
        && 'getMarkdown' in storage && typeof storage.getMarkdown === 'function';
}

function escapeAttribute(value: unknown): string {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]!);
}

async function imageDataUrl(blob: Blob): Promise<string> {
    if (!/^image\/(png|jpeg|gif|webp|avif|bmp|svg\+xml)$/i.test(blob.type)) {
        throw new Error('A document image has an unsupported media type. Export was not completed.');
    }
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Image export failed.'));
        reader.onerror = () => reject(new Error('A document image could not be read. Export was not completed.'));
        reader.readAsDataURL(blob);
    });
}

/** Native document export is self-contained, including local image bytes. */
export async function documentToMarkdown(content: JSONContent, db = getDb()): Promise<string> {
    const hashes = new Set<string>();
    function collectImages(node: JSONContent) {
        if (node.type === 'or3Image' && typeof node.attrs?.hash === 'string') hashes.add(node.attrs.hash);
        node.content?.forEach(collectImages);
    }
    collectImages(content);
    const images = new Map(await readBounded([...hashes], async (hash) => {
        const blob = await getFileBlob(hash, db);
        if (!blob) throw new Error('A document image is unavailable. Export was not completed.');
        return [hash, await imageDataUrl(blob)] as const;
    }));
    const [{ Editor, getSchema }, { Markdown }] = await Promise.all([
        import('@tiptap/core'), import('tiptap-markdown'),
    ]);
    function imageAttributes(attrs: Record<string, unknown>) {
        const src = images.get(String(attrs.hash));
        if (!src) throw new Error('A document image is unavailable. Export was not completed.');
        const width = Number(attrs.width);
        const left = attrs.align === 'left' ? '0' : 'auto';
        const right = attrs.align === 'right' ? '0' : 'auto';
        const size = Number.isFinite(width) ? `width:${Math.max(1, Math.min(100, width))}%;` : '';
        const style = `display:block;${size}margin-left:${left};margin-right:${right}`;
        return { src, alt: String(attrs.alt ?? ''), title: String(attrs.title ?? ''), style };
    }
    const imageMarkdown: MarkdownNodeSpec = {
        serialize(state, node) {
            const { src, alt, title, style } = imageAttributes(node.attrs);
            state.write(`<img src="${escapeAttribute(src)}" alt="${escapeAttribute(alt)}" title="${escapeAttribute(title)}" style="${style}">`);
            state.closeBlock(node);
        },
    };
    const extensions: Extensions = (await loadDocumentEditorExtensions()).map((extension) => {
        if (extension === DocumentStarterKit) return ExportStarterKit;
        if (extension.name === 'tableKit') return MarkdownTableKit;
        return extension.name === 'or3Image'
            ? Or3DocumentImage.extend({
                addStorage() { return { ...this.parent?.(), markdown: imageMarkdown }; },
                // Tables with block content serialize through the schema's HTML renderer.
                renderHTML({ node }) { return ['img', imageAttributes(node.attrs)]; },
            })
            : withExportSerializer(extension);
    });
    const exportExtensions = [...extensions, Markdown];
    getSchema(exportExtensions).nodeFromJSON(content).check();
    const editor = new Editor({ extensions: exportExtensions, content, editable: false });
    try {
        const storage = 'markdown' in editor.storage ? editor.storage.markdown : undefined;
        if (!hasMarkdownSerializer(storage)) throw new Error('Document Markdown serializer is unavailable');
        return storage.getMarkdown();
    } finally {
        editor.destroy();
    }
}
