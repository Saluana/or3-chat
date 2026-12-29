import type { Editor, JSONContent } from '@tiptap/core';
import { Fragment, ReplaceError, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { documentNodeText } from './document-content';
import { assertDocumentNodeAttributes, assertDocumentTextShape } from './validate-document-content';

import { MAX_DOCUMENT_AI_OPERATIONS } from './document-ai-tool-definitions';
export { MAX_DOCUMENT_AI_OPERATIONS } from './document-ai-tool-definitions';
export const MAX_DOCUMENT_AI_OUTPUT_BYTES = 256 * 1024;

export type DocumentAiOperation =
    | { kind: 'replace_selection'; content: JSONContent[] }
    | { kind: 'replace_block'; ref: string; content: JSONContent[] }
    | { kind: 'delete_block'; ref: string }
    | { kind: 'insert_before'; ref: string; content: JSONContent[] }
    | { kind: 'insert_after'; ref: string; content: JSONContent[] }
    | { kind: 'insert_end'; content: JSONContent[] };

export interface DocumentAiBlockReference {
    ref: string;
    index: number;
    type: string;
    text: string;
    node: JSONContent;
}

export interface DocumentAiFrozenSelection {
    from: number;
    to: number;
    text: string;
    /** TipTap JSON for the selected slice (preserves marks and block structure). */
    content: JSONContent[];
    openStart: number;
    openEnd: number;
}

export interface DocumentAiFrozenSnapshot {
    content: JSONContent;
    blocks: DocumentAiBlockReference[];
    selection: DocumentAiFrozenSelection | null;
}

export interface DocumentAiDiffSummary {
    added: number;
    removed: number;
    changed: number;
    entries: Array<{ kind: 'added' | 'removed' | 'changed'; before?: string; after?: string }>;
}

export function parseDocumentAiOperations(value: unknown): DocumentAiOperation[] {
    const raw = value && typeof value === 'object'
        ? (value as { operations?: unknown }).operations
        : undefined;
    if (!Array.isArray(raw)) throw new Error('AI response did not include an operations array.');
    if (!raw.length) throw new Error('AI must propose at least one operation.');
    return raw.map((item) => {
        if (!item || typeof item !== 'object') throw new Error('AI edit operation is invalid.');
        const operation = item as Record<string, unknown>;
        const kind = operation.kind;
        if (
            kind !== 'replace_selection'
            && kind !== 'replace_block'
            && kind !== 'delete_block'
            && kind !== 'insert_before'
            && kind !== 'insert_after'
            && kind !== 'insert_end'
        ) throw new Error(`Unsupported AI edit operation: ${String(kind)}`);
        if (kind !== 'replace_selection' && kind !== 'insert_end' && typeof operation.ref !== 'string') {
            throw new Error('AI edit operation is missing a block reference.');
        }
        if (kind !== 'delete_block' && !Array.isArray(operation.content)) {
            throw new Error('AI edit operation is missing node content.');
        }
        return operation as unknown as DocumentAiOperation;
    });
}

export function freezeDocumentForAi(editor: Editor): DocumentAiFrozenSnapshot {
    const content: JSONContent = editor.getJSON();
    const { blocks } = freezeDocumentContentForAi(content);
    const { from, to } = editor.state.selection;
    if (from === to) {
        return { content, blocks, selection: null };
    }
    const slice = editor.state.doc.slice(from, to);
    const sliceJson: unknown = slice.content.toJSON();
    const selectionContent = (Array.isArray(sliceJson) ? sliceJson : sliceJson ? [sliceJson] : []) as JSONContent[];
    return {
        content, blocks,
        selection: {
            from, to,
            text: editor.state.doc.textBetween(from, to, '\n', (node) =>
                node.type.name === 'hardBreak' ? '\n' : node.type.spec.leafText?.(node) ?? ''),
            content: selectionContent, openStart: slice.openStart, openEnd: slice.openEnd },
    };
}

/** Stored and mounted documents share exactly the same host block-reference rules. */
export function freezeDocumentContentForAi(content: JSONContent): DocumentAiFrozenSnapshot {
    const blocks = (content.content ?? []).map((node, index) => ({
        ref: `b${index + 1}`,
        index,
        type: node.type ?? 'unknown',
        text: documentNodeText(node).trim(),
        node,
    }));
    return { content, blocks, selection: null };
}

function maxFragmentOpenDepth(fragment: Fragment, side: 'start' | 'end'): number {
    let depth = 0;
    let current = fragment;
    while (current.childCount > 0) {
        const child: ProseMirrorNode = side === 'start'
            ? current.firstChild!
            : current.lastChild!;
        if (child.isLeaf || child.isAtom) break;
        depth += 1;
        current = child.content;
    }
    return depth;
}

/** Clamp frozen open depths to what the replacement fragment can support. */
export function clampDocumentAiSliceOpen(
    fragment: Fragment,
    openStart: number,
    openEnd: number,
): { openStart: number; openEnd: number } {
    return {
        openStart: Math.max(0, Math.min(openStart, maxFragmentOpenDepth(fragment, 'start'))),
        openEnd: Math.max(0, Math.min(openEnd, maxFragmentOpenDepth(fragment, 'end'))),
    };
}

export function buildDocumentAiSelectionSlice(
    fragment: Fragment,
    openStart: number,
    openEnd: number,
): Slice {
    const clamped = clampDocumentAiSliceOpen(fragment, openStart, openEnd);
    return new Slice(fragment, clamped.openStart, clamped.openEnd);
}

type InsertContext = Pick<Editor, 'schema'>;

function validateInsertedNodes(editor: InsertContext, nodes: JSONContent[], openSlice = false): void {
    if (!Array.isArray(nodes) || !nodes.length) {
        throw new Error('AI edit content must include at least one node.');
    }
    for (const node of nodes) {
        if (node.type === 'doc') throw new Error('AI edit content must not include a doc wrapper.');
        assertDocumentNodeAttributes(editor.schema, node);
        assertDocumentTextShape(node);
        // Open edges can only be checked after joining the surrounding document.
        if (!openSlice) checkedNodeFromJSON(editor, node);
    }
}

/**
 * `nodeFromJSON` does not enforce content rules: text placed directly in a
 * table cell is accepted here and silently dropped later. Reject it so the
 * model gets an error it can correct instead of losing content.
 */
function checkedNodeFromJSON(editor: InsertContext, json: JSONContent): void {
    try {
        editor.schema.nodeFromJSON(json).check();
    } catch (error) {
        throw new Error(`AI edit content does not fit the document structure: ${
            error instanceof Error ? error.message : String(error)
        }`);
    }
}

export function buildDocumentAiCandidate(
    editor: Pick<Editor, 'schema'>,
    snapshot: DocumentAiFrozenSnapshot,
    operations: DocumentAiOperation[]
): JSONContent {
    if (!Array.isArray(operations) || !operations.length || operations.length > MAX_DOCUMENT_AI_OPERATIONS) {
        throw new Error(`AI must propose between 1 and ${MAX_DOCUMENT_AI_OPERATIONS} operations.`);
    }
    if (new TextEncoder().encode(JSON.stringify(operations)).byteLength > MAX_DOCUMENT_AI_OUTPUT_BYTES) {
        throw new Error('AI edit output is too large.');
    }
    const selectionOperations = operations.filter((operation) => operation.kind === 'replace_selection');
    if (selectionOperations.length) {
        if (operations.length !== 1 || !snapshot.selection) {
            throw new Error('Selection replacement must be the only operation and requires a frozen selection.');
        }
        const operation = selectionOperations[0]!;
        const { from, to, openStart, openEnd } = snapshot.selection;
        const doc = editor.schema.nodeFromJSON(snapshot.content);
        const fragment = Fragment.fromArray(
            operation.content.map((node) => editor.schema.nodeFromJSON(node)),
        );
        const slice = buildDocumentAiSelectionSlice(fragment, openStart, openEnd);
        if ((openStart || openEnd) && slice.openStart === openStart && slice.openEnd === openEnd) {
            validateInsertedNodes(editor, operation.content, true);
            // An open list item may start after its required first paragraph.
            // Join the edges exactly, then validate the complete structure.
            try {
                const candidate = doc.replace(from, to, slice);
                candidate.check();
                return candidate.toJSON();
            } catch (error) {
                // A complete block with different edges (e.g. a list across
                // paragraphs) can still be fitted after standalone validation.
                if (!(error instanceof ReplaceError)) throw error;
            }
        }
        validateInsertedNodes(editor, operation.content);
        const start = doc.resolve(from);
        if (start.parent.inlineContent && start.sameParent(doc.resolve(to))
            && fragment.content.every(node => node.isInline)) {
            // Fitting inline content can strip marks or move unselected code
            // into a new paragraph. Require an exact in-place replacement.
            return doc.replace(from, to, slice).toJSON();
        }
        const tr = EditorState.create({ doc }).tr.replace(from, to, slice);
        return tr.doc.toJSON();
    }

    const roots: Array<{ node: JSONContent; ref: string | undefined }> = (snapshot.content.content ?? []).map((node, index) => ({
        node,
        ref: snapshot.blocks[index]?.ref,
    }));
    const knownReferences = new Set(snapshot.blocks.map((block) => block.ref));
    const seen = new Set<string>();

    for (const operation of operations) {
        if (operation.kind === 'insert_end') {
            validateInsertedNodes(editor, operation.content);
            roots.push(...operation.content.map((node) => ({ node, ref: undefined })));
            continue;
        }
        if (operation.kind === 'replace_selection') {
            throw new Error('Selection replacement cannot be combined with block operations.');
        }
        if (!knownReferences.has(operation.ref)) {
            throw new Error(`Unknown document block reference: ${operation.ref}`);
        }
        if (seen.has(operation.ref)) throw new Error(`Block ${operation.ref} is edited more than once.`);
        const index = roots.findIndex((entry) => entry.ref === operation.ref);
        if (index < 0) throw new Error(`Block ${operation.ref} is no longer available.`);
        if (operation.kind === 'delete_block') {
            roots.splice(index, 1);
            seen.add(operation.ref);
            continue;
        }
        validateInsertedNodes(editor, operation.content);
        const inserted = operation.content.map((node) => ({ node, ref: undefined }));
        if (operation.kind === 'replace_block') roots.splice(index, 1, ...inserted);
        else if (operation.kind === 'insert_before') roots.splice(index, 0, ...inserted);
        else roots.splice(index + 1, 0, ...inserted);
        seen.add(operation.ref);
    }
    const candidate: JSONContent = {
        type: 'doc',
        content: roots.length ? roots.map((entry) => entry.node) : [{ type: 'paragraph' }],
    };
    // Inserted nodes were deep-checked above; check only how the blocks sit in
    // the document so untouched legacy content cannot block an edit.
    const doc = editor.schema.nodeFromJSON(candidate);
    if (!doc.type.validContent(doc.content)) {
        throw new Error('AI edit content does not fit the document structure.');
    }
    return candidate;
}

export function summarizeDocumentAiDiff(
    before: JSONContent,
    after: JSONContent
): DocumentAiDiffSummary {
    const left = before.content ?? [];
    const right = after.content ?? [];
    const entries: DocumentAiDiffSummary['entries'] = [];
    // Selection replacement rebuilds JSON, but leaves the suffix unchanged.
    let leftEnd = left.length;
    let rightEnd = right.length;
    while (leftEnd && rightEnd && (left[leftEnd - 1] === right[rightEnd - 1]
        || JSON.stringify(left[leftEnd - 1]) === JSON.stringify(right[rightEnd - 1]))) {
        leftEnd--;
        rightEnd--;
    }
    // Block operations retain untouched nodes in order. Align at those nodes
    // so an insertion cannot turn every subsequent paragraph into a change.
    const positions = new Map<JSONContent, number>();
    for (let i = 0; i < rightEnd; i++) {
        const node = right[i]!;
        positions.set(node, positions.has(node) ? -1 : i);
    }
    let from = 0;
    let to = 0;
    for (let i = 0; i <= leftEnd; i++) {
        const next = i === leftEnd ? rightEnd : positions.get(left[i]!);
        if (next === undefined || next < to) continue;
        while (from < i || to < next) {
            const beforeNode = from < i ? left[from++] : undefined;
            const afterNode = to < next ? right[to++] : undefined;
            if (!beforeNode && afterNode) entries.push({ kind: 'added', after: documentNodeText(afterNode) });
            else if (beforeNode && !afterNode) entries.push({ kind: 'removed', before: documentNodeText(beforeNode) });
            else if (beforeNode && afterNode && JSON.stringify(beforeNode) !== JSON.stringify(afterNode)) {
                entries.push({ kind: 'changed', before: documentNodeText(beforeNode), after: documentNodeText(afterNode) });
            }
        }
        from = i + 1;
        to = next + 1;
    }
    return {
        added: entries.filter((entry) => entry.kind === 'added').length,
        removed: entries.filter((entry) => entry.kind === 'removed').length,
        changed: entries.filter((entry) => entry.kind === 'changed').length,
        entries: entries.slice(0, 32),
    };
}
