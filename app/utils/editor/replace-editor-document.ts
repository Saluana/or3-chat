import { createDocument, type Editor, type JSONContent } from '@tiptap/core';
import { EditorState, Selection } from '@tiptap/pm/state';

/**
 * Show a different saved document in an editor that stays mounted.
 *
 * `setContent` records an undo step, even with `emitUpdate: false`, so undo
 * could bring back another owner's text or empty the document just loaded.
 * A fresh state starts its own history. Does not emit `update`.
 */
export function replaceEditorDocument(editor: Editor, content: JSONContent | null): void {
    const parsed = createDocument(content, editor.schema);
    // Stored empty documents have no blocks; the editor needs at least one.
    const doc = editor.schema.topNodeType.createAndFill(null, parsed.content) ?? parsed;
    editor.view.updateState(EditorState.create({
        doc,
        plugins: editor.state.plugins,
        selection: Selection.atEnd(doc),
    }));
    // Vue and the extensions learn about the new state from a transaction.
    editor.view.dispatch(editor.state.tr.setMeta('preventUpdate', true).setMeta('addToHistory', false));
}
