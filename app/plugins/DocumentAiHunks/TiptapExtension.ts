import { disclosureMotionDuration } from '~/utils/motion';
import { Extension, type JSONContent } from '@tiptap/core';
import { DOMSerializer, Fragment, type Schema } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { DocumentAiHunk } from '~/utils/documents/document-ai-hunks';
import type { DocumentAiFrozenSnapshot } from '~/utils/documents/document-ai-operations';
import {
    acceptedDocumentAiOperations,
    resolveHunkAnchor,
} from '~/utils/documents/document-ai-hunks';
import type { DocumentAiScopeRange } from '~/utils/documents/document-ai-scope';

export interface DocumentAiHunksStorage {
    hunks: DocumentAiHunk[];
    snapshot: DocumentAiFrozenSnapshot | null;
    activeHunkId: string | null;
    /** Live composer scope highlight (hidden while hunks are pending). */
    scopeRange: DocumentAiScopeRange | null;
    onAcceptHunk: ((hunkId: string) => void) | null;
    onDiscardHunk: ((hunkId: string) => void) | null;
    onFocusHunk: ((hunkId: string) => void) | null;
}

declare module '@tiptap/core' {
    interface Storage {
        documentAiHunks: DocumentAiHunksStorage;
    }

    interface Commands<ReturnType> {
        documentAiHunks: {
            setDocumentAiHunks: (payload: {
                hunks: DocumentAiHunk[];
                snapshot: DocumentAiFrozenSnapshot | null;
                activeHunkId?: string | null;
            }) => ReturnType;
            clearDocumentAiHunks: () => ReturnType;
            setDocumentAiScopeRange: (range: DocumentAiScopeRange | null) => ReturnType;
            setDocumentAiHunkHandlers: (payload: {
                onAcceptHunk?: ((hunkId: string) => void) | null;
                onDiscardHunk?: ((hunkId: string) => void) | null;
                onFocusHunk?: ((hunkId: string) => void) | null;
            }) => ReturnType;
            setActiveDocumentAiHunk: (hunkId: string | null) => ReturnType;
        };
    }
}

const pluginKey = new PluginKey('documentAiHunks');
/** Long previews collapse visually; their native formatting is never truncated. */
const PREVIEW_CLIP = 320;

function emptyStorage(): DocumentAiHunksStorage {
    return {
        hunks: [],
        snapshot: null,
        activeHunkId: null,
        scopeRange: null,
        onAcceptHunk: null,
        onDiscardHunk: null,
        onFocusHunk: null,
    };
}

function makeButton(className: string, label: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    button.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    button.addEventListener('click', (event) => {
        event.stopPropagation();
        onClick();
    });
    return button;
}

function makePane(
    variant: 'before' | 'after',
    nodes: JSONContent[],
    schema: Schema,
): HTMLElement {
    const pane = document.createElement('div');
    pane.className = `document-ai-hunk-pane is-${variant}`;
    const mark = document.createElement('span');
    mark.className = 'document-ai-hunk-pane-mark';
    mark.textContent = variant === 'before' ? '−' : '+';
    mark.setAttribute('aria-hidden', 'true');
    const stack = document.createElement('div');
    stack.className = 'document-ai-hunk-pane-stack';
    const label = document.createElement('span');
    label.className = 'document-ai-hunk-pane-label';
    label.textContent = variant === 'before' ? 'Removed' : 'Added';
    const body = document.createElement('div');
    body.className = 'document-ai-hunk-pane-text document-ai-hunk-rich-text';
    // Use the installed schema's safe DOM serializers, never model-supplied HTML
    // or a Markdown round trip that would lose native marks and block attrs.
    const fragment = Fragment.fromArray(nodes.map(node => schema.nodeFromJSON(node)));
    body.append(DOMSerializer.fromSchema(schema).serializeFragment(fragment));
    // Review content is a preview, not another editable or navigable surface.
    body.querySelectorAll('input').forEach(input => { input.disabled = true; });
    body.querySelectorAll('a').forEach(link => {
        link.tabIndex = -1;
        link.addEventListener('click', event => event.preventDefault());
    });
    stack.append(label, body);
    pane.append(mark, stack);
    return pane;
}

function buildMarkerChip(
    hunk: DocumentAiHunk,
    displayNumber: number,
    active: boolean,
    onFocus: ((id: string) => void) | null,
): HTMLElement {
    const root = document.createElement('button');
    root.type = 'button';
    root.className = `document-ai-change-marker${active ? ' is-active' : ''}`;
    root.dataset.hunkId = hunk.id;
    root.contentEditable = 'false';
    root.setAttribute('aria-label', `Change ${displayNumber}: ${hunk.label}`);
    root.textContent = String(displayNumber);
    root.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    root.addEventListener('click', (event) => {
        event.stopPropagation();
        onFocus?.(hunk.id);
    });
    return root;
}

function buildReviewCard(
    hunk: DocumentAiHunk,
    snapshot: DocumentAiFrozenSnapshot,
    schema: Schema,
    displayNumber: number,
    onAccept: ((id: string) => void) | null,
    onDiscard: ((id: string) => void) | null,
): HTMLElement {
    const root = document.createElement('div');
    root.className = 'document-ai-hunk is-active or3-new-content';
    root.dataset.hunkId = hunk.id;
    root.contentEditable = 'false';

    const header = document.createElement('div');
    header.className = 'document-ai-hunk-header';
    const badge = document.createElement('span');
    badge.className = 'document-ai-hunk-badge';
    badge.textContent = String(displayNumber);
    const title = document.createElement('strong');
    title.className = 'document-ai-hunk-title';
    title.textContent = hunk.label;
    header.append(badge, title);

    const op = hunk.op;
    const original = op.kind === 'replace_block' || op.kind === 'delete_block'
        ? snapshot.blocks.find(block => block.ref === op.ref)?.node
        : null;
    const before = op.kind === 'replace_selection' ? snapshot.selection?.content ?? [] : original ? [original] : [];
    const after = op.kind === 'delete_block' ? [] : op.content;
    const needsExpand = hunk.beforePreview.length > PREVIEW_CLIP || hunk.afterPreview.length > PREVIEW_CLIP
        || before.length > 4 || after.length > 4;
    let expanded = false;

    const body = document.createElement('div');
    body.className = needsExpand
        ? 'document-ai-hunk-body is-collapsed'
        : 'document-ai-hunk-body';

    if (before.length) body.appendChild(makePane('before', before, schema));
    if (after.length) body.appendChild(makePane('after', after, schema));

    const actions = document.createElement('div');
    actions.className = 'document-ai-hunk-actions';

    const decisions = document.createElement('div');
    decisions.className = 'document-ai-hunk-decisions';
    decisions.append(
        makeButton('document-ai-hunk-discard', 'Reject', () => onDiscard?.(hunk.id)),
        makeButton('document-ai-hunk-accept', 'Accept', () => onAccept?.(hunk.id)),
    );

    if (needsExpand) {
        const toggle = makeButton('document-ai-hunk-toggle', 'Show full change', () => {
            expanded = !expanded;
            body.classList.toggle('is-collapsed', !expanded);
            body.classList.toggle('is-expanded', expanded);
            toggle.textContent = expanded ? 'Show less' : 'Show full change';
            toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            if (expanded) {
                // Keep Accept/Reject in view after the card grows.
                root.scrollIntoView({ block: 'nearest', behavior: disclosureMotionDuration() > 0 ? 'smooth' : 'auto' });
            }
        });
        toggle.setAttribute('aria-expanded', 'false');
        actions.append(toggle, decisions);
    } else {
        actions.append(decisions);
    }

    root.append(header, body, actions);
    return root;
}

function buildScopeDecorations(
    storage: DocumentAiHunksStorage,
    editor: import('@tiptap/core').Editor,
) {
    const range = storage.scopeRange;
    if (!range) return [];
    const docSize = editor.state.doc.content.size;
    const from = Math.max(0, Math.min(range.from, docSize));
    const to = Math.max(from, Math.min(range.to, docSize));
    if (to <= from) return [];

    if (range.mode === 'inline') {
        return [
            Decoration.inline(from, to, {
                class: 'document-ai-scope-target is-selection',
            }),
        ];
    }

    const decorations: ReturnType<typeof Decoration.node>[] = [];
    editor.state.doc.forEach((node, position) => {
        const end = position + node.nodeSize;
        if (end <= from || position >= to) return;
        decorations.push(
            Decoration.node(position, end, {
                class: 'document-ai-scope-target is-block',
            }),
        );
    });
    return decorations;
}

function buildDecorations(
    storage: DocumentAiHunksStorage,
    editor: import('@tiptap/core').Editor,
): DecorationSet {
    const hunkDecorations = buildHunkDecorations(storage, editor);
    const pending = storage.hunks.some((hunk) => hunk.status === 'pending');
    // Review widgets own the canvas; hide scope highlight while hunks are open.
    if (pending) {
        return DecorationSet.create(editor.state.doc, hunkDecorations);
    }
    const scopeDecorations = buildScopeDecorations(storage, editor);
    return DecorationSet.create(editor.state.doc, [...scopeDecorations, ...hunkDecorations]);
}

function buildHunkDecorations(
    storage: DocumentAiHunksStorage,
    editor: import('@tiptap/core').Editor,
) {
    if (!storage.snapshot || !storage.hunks.length) return [];
    const pending = storage.hunks.filter((hunk) => hunk.status === 'pending');
    if (!pending.length) return [];

    const acceptedOps = acceptedDocumentAiOperations(storage.hunks);
    const activeId = storage.activeHunkId ?? pending[0]?.id ?? null;
    const decorations: Array<ReturnType<typeof Decoration.widget> | ReturnType<typeof Decoration.node>> = [];

    pending.forEach((hunk) => {
        const displayNumber = hunk.number;
        const anchor = resolveHunkAnchor(
            editor,
            storage.snapshot!,
            acceptedOps,
            hunk.op,
        );
        if (!anchor) return;
        const { widgetPos, side, nodeRange } = anchor;
        if (widgetPos < 0 || widgetPos > editor.state.doc.content.size) return;
        const isActive = activeId === hunk.id;

        decorations.push(
            Decoration.widget(
                widgetPos,
                () => (isActive
                    ? buildReviewCard(
                        hunk,
                        storage.snapshot!,
                        editor.schema,
                        displayNumber,
                        (id) => storage.onAcceptHunk?.(id),
                        (id) => storage.onDiscardHunk?.(id),
                    )
                    : buildMarkerChip(
                        hunk,
                        displayNumber,
                        false,
                        (id) => storage.onFocusHunk?.(id),
                    )),
                {
                    side,
                    key: `${hunk.id}:${isActive ? 'card' : 'marker'}`,
                },
            ),
        );

        // Only the active review target gets block chrome; others stay as markers.
        if (isActive && nodeRange) {
            decorations.push(
                Decoration.node(nodeRange.from, nodeRange.to, {
                    class: [
                        'document-ai-hunk-target',
                        hunk.kind === 'remove' ? 'is-delete' : 'is-replace',
                        'is-active',
                    ].join(' '),
                }),
            );
        }
    });

    return decorations;
}

export const DocumentAiHunks = Extension.create({
    name: 'documentAiHunks',

    addStorage() {
        return emptyStorage();
    },

    addCommands() {
        return {
            setDocumentAiHunks: (payload) => ({ editor, tr }) => {
                editor.storage.documentAiHunks.hunks = payload.hunks;
                editor.storage.documentAiHunks.snapshot = payload.snapshot;
                if (payload.activeHunkId !== undefined) {
                    editor.storage.documentAiHunks.activeHunkId = payload.activeHunkId;
                } else {
                    editor.storage.documentAiHunks.activeHunkId =
                        payload.hunks.find((hunk) => hunk.status === 'pending')?.id ?? null;
                }
                tr.setMeta(pluginKey, { refresh: true });
                return true;
            },
            clearDocumentAiHunks: () => ({ editor, tr }) => {
                const previous = editor.storage.documentAiHunks;
                editor.storage.documentAiHunks = {
                    ...emptyStorage(),
                    onAcceptHunk: previous.onAcceptHunk,
                    onDiscardHunk: previous.onDiscardHunk,
                    onFocusHunk: previous.onFocusHunk,
                };
                tr.setMeta(pluginKey, { refresh: true });
                return true;
            },
            setDocumentAiScopeRange: (range) => ({ editor, tr }) => {
                editor.storage.documentAiHunks.scopeRange = range;
                tr.setMeta(pluginKey, { refresh: true });
                return true;
            },
            setDocumentAiHunkHandlers: (payload) => ({ editor }) => {
                if (payload.onAcceptHunk !== undefined) {
                    editor.storage.documentAiHunks.onAcceptHunk = payload.onAcceptHunk;
                }
                if (payload.onDiscardHunk !== undefined) {
                    editor.storage.documentAiHunks.onDiscardHunk = payload.onDiscardHunk;
                }
                if (payload.onFocusHunk !== undefined) {
                    editor.storage.documentAiHunks.onFocusHunk = payload.onFocusHunk;
                }
                return true;
            },
            setActiveDocumentAiHunk: (hunkId) => ({ editor, tr }) => {
                editor.storage.documentAiHunks.activeHunkId = hunkId;
                tr.setMeta(pluginKey, { refresh: true });
                return true;
            },
        };
    },

    addProseMirrorPlugins() {
        const extension = this;
        return [
            new Plugin({
                key: pluginKey,
                state: {
                    init: () => DecorationSet.empty,
                    apply(tr, set, _old, state) {
                        const storage = extension.editor.storage.documentAiHunks as DocumentAiHunksStorage;
                        if (tr.getMeta(pluginKey)?.refresh) {
                            return buildDecorations(storage, extension.editor);
                        }
                        void state;
                        // Live accept mutates the doc while hunks are pending. Rebuild so
                        // accepted cards disappear and remaining anchors remount immediately.
                        // (Mapping alone leaves the old review widget on screen.)
                        if (tr.docChanged) {
                            if (storage.hunks.some((hunk) => hunk.status === 'pending')) {
                                return buildDecorations(storage, extension.editor);
                            }
                            return set.map(tr.mapping, tr.doc);
                        }
                        return set;
                    },
                },
                props: {
                    decorations(state) {
                        return pluginKey.getState(state);
                    },
                },
            }),
        ];
    },
});
