import { Extension, Node } from '@tiptap/core';

export { Editor, EditorContent } from '@tiptap/vue-3';
export { Extension };
export { default as StarterKit } from '@tiptap/starter-kit';
export { Placeholder } from '@tiptap/extensions/placeholder';

export function isEditorExtension(value: unknown): value is Extension | Node {
    if (value instanceof Extension || value instanceof Node) return true;
    if (!value || typeof value !== 'object') return false;
    const candidate = value as {
        type?: unknown;
        name?: unknown;
        config?: unknown;
        configure?: unknown;
    };
    // Installed trusted packages may bundle a second TipTap constructor. Its
    // extension instances still follow the shape consumed by Editor.
    return (candidate.type === 'extension' || candidate.type === 'node') &&
        typeof candidate.name === 'string' && candidate.name.length > 0 &&
        candidate.config !== null && typeof candidate.config === 'object' &&
        typeof candidate.configure === 'function';
}
