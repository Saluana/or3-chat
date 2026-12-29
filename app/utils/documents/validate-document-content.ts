import type { JSONContent } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import type { TipTapDocument } from '~/types/database';
import type { Or3DB } from '~/db/client';
import { collectDocumentFileHashes } from './document-content';
import { isAllowedDocumentHref } from './document-href';

// tiptap-markdown records list spacing as `tight`. Documents made from chat
// replies carry it; the editor has no such attribute and drops it on parse.
const MARKDOWN_LIST_ATTRS = new Set(['bulletList:tight', 'orderedList:tight']);

/** Validate the real schema and attributes before allowing native content to persist. */
export function parseNativeDocumentContent(schema: Schema, value: unknown): TipTapDocument {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected native document content.');
    const content = value as JSONContent;
    if (content.type !== 'doc' || !Array.isArray(content.content)) throw new Error('Expected a native document.');
    assertDocumentNodeAttributes(schema, content);
    const parsed = schema.nodeFromJSON(content);
    parsed.check();
    return parsed.toJSON() as TipTapDocument;
}

// Check the original JSON before ProseMirror drops unknown attributes or
// fills in defaults. Proposal fragments can have open, incomplete edges.
export function assertDocumentNodeAttributes(schema: Schema, root: JSONContent): void {
    const visit = (value: unknown): void => {
        if (!value || typeof value !== 'object' || !('type' in value) || typeof value.type !== 'string') throw new Error('Invalid document node.');
        const node = value as JSONContent & { type: string };
        const nodeType = schema.nodes[node.type];
        if (!nodeType) throw new Error(`Unsupported document node: ${node.type}`);
        for (const key of Object.keys(node.attrs ?? {})) {
            if (!(key in (nodeType.spec.attrs ?? {})) && !MARKDOWN_LIST_ATTRS.has(`${node.type}:${key}`))
                throw new Error(`Unsupported ${node.type} attribute: ${key}`);
        }
        for (const mark of node.marks ?? []) {
            const markType = schema.marks[mark.type];
            if (!markType) throw new Error(`Unsupported document mark: ${mark.type}`);
            for (const key of Object.keys(mark.attrs ?? {})) {
                if (!(key in (markType.spec.attrs ?? {}))) throw new Error(`Unsupported ${mark.type} attribute: ${key}`);
            }
            if (mark.type === 'link' && !isAllowedDocumentHref(String(mark.attrs?.href ?? ''))) {
                throw new Error('The document contains an unsafe link.');
            }
        }
        if (node.type === 'or3Image' && (typeof node.attrs?.hash !== 'string' || !node.attrs.hash)) {
            throw new Error('Document images must reference a saved workspace file.');
        }
        node.content?.forEach(visit);
    };
    visit(root);
}

/** ProseMirror silently ignores text on blocks and children of text nodes.
 * Check the original input on writes without blocking reads of older documents. */
export function assertDocumentTextShape(node: JSONContent): void {
    if (node.type !== 'text' && typeof node.text === 'string') {
        throw new Error('Place text in a text node inside the content array.');
    }
    if (node.type === 'text' && node.content?.length) {
        throw new Error('A text node cannot contain child nodes.');
    }
    node.content?.forEach(assertDocumentTextShape);
}

export async function validateDocumentContent(schema: Schema, value: unknown, db: Or3DB): Promise<TipTapDocument> {
    const native = parseNativeDocumentContent(schema, value);
    assertDocumentTextShape(value as JSONContent);
    for (const hash of collectDocumentFileHashes(native)) {
        const file = await db.file_meta.get(hash);
        if (!file || file.deleted) throw new Error('A referenced workspace image is unavailable.');
    }
    return native;
}
