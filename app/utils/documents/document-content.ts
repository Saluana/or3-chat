import type { JSONContent } from '@tiptap/core';
import type { TipTapDocument, TipTapNode } from '~/types/database';
import { isAllowedDocumentHref } from './document-href';

const IMAGE_NODE_NAMES = new Set(['image', 'or3Image']);

export function collectDocumentFileHashes(
    document: TipTapDocument | null | undefined
): string[] {
    if (!document?.content) return [];
    const hashes = new Set<string>();

    const visit = (node: TipTapNode): void => {
        if (IMAGE_NODE_NAMES.has(node.type)) {
            const hash = node.attrs?.hash;
            if (typeof hash === 'string' && hash.length > 0) hashes.add(hash);
        }
        node.content?.forEach(visit);
    };

    document.content.forEach(visit);
    return [...hashes].sort();
}

export function serializeDocumentFileHashes(
    document: TipTapDocument | null | undefined
): string | null {
    const hashes = collectDocumentFileHashes(document);
    return hashes.length ? JSON.stringify(hashes) : null;
}

export function parseDocumentFileHashes(
    value: string | null | undefined
): string[] {
    if (!value) return [];
    try {
        const parsed: unknown = JSON.parse(value);
        return Array.isArray(parsed)
            ? parsed.filter((entry): entry is string => typeof entry === 'string')
            : [];
    } catch {
        return [];
    }
}

/** Plain text of a document node: inline runs join as written, nested blocks are separated. */
export function documentNodeText(node: JSONContent, blockSeparator = ' '): string {
    if (typeof node.text === 'string') return node.text;
    if (node.type === 'hardBreak') return '\n';
    const children = node.content ?? [];
    const inline = node.type === 'paragraph' || children.some((child) => typeof child.text === 'string');
    return children.map((child) => documentNodeText(child, blockSeparator)).join(inline ? '' : blockSeparator);
}

export function emptyDocument(): TipTapDocument {
    return { type: 'doc', content: [{ type: 'paragraph' }] };
}

/**
 * Unlink text whose stored address the document policy rejects. Older editors
 * could save tel: and ftp: links, and one of those must not make the whole
 * document unreadable. Unchanged nodes keep their identity.
 */
export function withoutDisallowedLinks<T extends JSONContent>(node: T): T {
    // Stored data may be malformed: pass it through for the schema check to report.
    const stored: unknown = node;
    if (!stored || typeof stored !== 'object') return node;
    const marks = node.marks?.filter((mark) => mark.type !== 'link'
        || isAllowedDocumentHref(String(mark.attrs?.href ?? '')));
    const content = Array.isArray(node.content) ? node.content.map(withoutDisallowedLinks) : undefined;
    const marksChanged = marks?.length !== node.marks?.length;
    const contentChanged = content?.some((child, index) => child !== node.content?.[index]) ?? false;
    if (!marksChanged && !contentChanged) return node;
    const next = { ...node, ...(contentChanged && { content }) };
    if (marksChanged) {
        if (marks?.length) next.marks = marks;
        else delete next.marks;
    }
    return next;
}

export function normalizedContent(value: unknown): TipTapDocument {
    if (!value || typeof value !== 'object') return emptyDocument();
    if ((value as JSONContent).type !== 'doc' || ('content' in value && value.content !== undefined && !Array.isArray(value.content))) throw new Error('Invalid native document.');
    const content = withoutDisallowedLinks(value as JSONContent);
    if (!content.content?.length) return { ...content, content: emptyDocument().content } as TipTapDocument;
    // StarterKit's trailingNode adds a paragraph after a final non-paragraph
    // block. Compare saved content in that same shape: this editor-only
    // normalization is not a competing edit from another pane.
    if (content.content.at(-1)?.type !== 'paragraph') {
        return { ...content, content: [...content.content, { type: 'paragraph' }] } as TipTapDocument;
    }
    return content as TipTapDocument;
}
