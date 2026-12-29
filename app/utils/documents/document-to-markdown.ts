import type { Extensions, JSONContent, Node as TipTapNode } from '@tiptap/core';
import type { MarkdownStorage, MarkdownNodeSpec } from 'tiptap-markdown';
import { Or3DocumentImage } from '~/extensions/or3-document-image';
import { getDb } from '~/db/client';
import { getFileBlob } from '~/db/files';
import { readBounded } from '~~/shared/files/read-bounded';
import { MarkdownTableKit } from '~/utils/editor/markdown-table';
import { loadDocumentEditorExtensions } from './document-editor-schema';
import { DocumentStarterKit } from './document-starter-kit';

const codeMarkdown: MarkdownNodeSpec = {
    serialize(state, node) {
        // A Markdown example may itself contain closing fences.
        const text = node.textContent;
        let length = 3;
        for (const [run] of text.matchAll(/`{3,}/gu)) length = Math.max(length, run.length + 1);
        const fence = '`'.repeat(length);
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
    function prepare(node: JSONContent): JSONContent {
        if (node.type === 'or3Image' && typeof node.attrs?.hash === 'string') hashes.add(node.attrs.hash);
        const children = node.content?.map(prepare);
        // A space ends a bare Markdown link destination. Encode only the export
        // copy so the saved URL and visible label stay untouched.
        const marks = node.marks?.map((mark) => {
            const href: unknown = mark.attrs?.href;
            return mark.type === 'link' && typeof href === 'string' && href.includes(' ')
                ? { ...mark, attrs: { ...mark.attrs, href: href.replaceAll(' ', '%20') } }
                : mark;
        });
        const changed = children?.some((child, i) => child !== node.content?.[i])
            || marks?.some((mark, i) => mark !== node.marks?.[i]);
        return changed ? { ...node, ...(children && { content: children }), ...(marks && { marks }) } : node;
    }
    const prepared = prepare(content);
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
    const editor = new Editor({ extensions: exportExtensions, content: prepared, editable: false });
    try {
        const storage = 'markdown' in editor.storage ? editor.storage.markdown : undefined;
        if (!hasMarkdownSerializer(storage)) throw new Error('Document Markdown serializer is unavailable');
        return storage.getMarkdown();
    } finally {
        editor.destroy();
    }
}
