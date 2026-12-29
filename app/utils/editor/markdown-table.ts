import { getHTMLFromFragment, type Node as TipTapNode } from '@tiptap/core';
import { TableKit } from '@tiptap/extension-table';
import { Fragment, type Node as ProseMirrorNode } from '@tiptap/pm/model';

/** The tiptap-markdown serializer surface used here, typed structurally. */
type TableMarkdownState = {
    out: string;
    inTable: boolean;
    write(content: string): void;
    renderInline(node: ProseMirrorNode): void;
    ensureNewLine(): void;
    closeBlock(node: ProseMirrorNode): void;
};

function rowsOf(table: ProseMirrorNode): ProseMirrorNode[][] {
    return table.children.map((row) => [...row.children]);
}

/** Markdown needs one header row on top and only paragraphs in unmerged cells. */
function fitsMarkdown(rows: ProseMirrorNode[][]): boolean {
    // Markdown truncates or pads each body row to the width of its header.
    if (rows.some(cells => cells.length !== rows[0]?.length)) return false;
    return rows.every((cells, index) => cells.every((cell) =>
        (cell.type.name === 'tableHeader') === (index === 0)
        && !(cell.attrs.colspan > 1) && !(cell.attrs.rowspan > 1)
        && cell.children.every((block) => block.type.name === 'paragraph')));
}

function delimiter(cell: ProseMirrorNode): string {
    switch (cell.attrs.align) {
        case 'left': return ':---';
        case 'right': return '---:';
        case 'center': return ':---:';
        default: return '---';
    }
}

/**
 * tiptap-markdown writes cell text as is, so a literal "|" shifts every column
 * after it, and it drops column alignment. Merged cells fall back to HTML.
 */
function serializeTable(state: TableMarkdownState, table: ProseMirrorNode): void {
    const rows = rowsOf(table);
    if (!fitsMarkdown(rows)) {
        // A blank line ends the HTML block. Even a single literal newline
        // can escape an enclosing list or quote, splitting a code cell.
        const html = getHTMLFromFragment(Fragment.from(table), table.type.schema);
        state.write(html.replace(/\r\n?|\n/gu, '&#10;'));
        state.closeBlock(table);
        return;
    }
    state.inTable = true;
    rows.forEach((cells, index) => {
        state.write('| ');
        cells.forEach((cell, column) => {
            if (column) state.write(' | ');
            // Render the cell on its own so only its text is escaped. The
            // leading "|" keeps the serializer from starting a new line.
            const before = state.out;
            state.out = '|';
            cell.children.forEach((paragraph, line) => {
                if (line) state.write('<br>');
                state.renderInline(paragraph);
            });
            state.out = before + state.out.slice(1).trim().replace(/\|/g, '\\|');
        });
        state.write(' |');
        state.ensureNewLine();
        if (index) return;
        state.write(`| ${cells.map(delimiter).join(' | ')} |`);
        state.ensureNewLine();
    });
    state.closeBlock(table);
    state.inTable = false;
}

/** TableKit whose tables survive a Markdown round trip through tiptap-markdown. */
export const MarkdownTableKit = TableKit.extend({
    addExtensions() {
        return (this.parent?.() ?? []).map((extension) => extension.name === 'table'
            ? (extension as TipTapNode).extend({
                addStorage() {
                    return { ...(this.parent?.() as object | undefined), markdown: { serialize: serializeTable } };
                },
            })
            : extension);
    },
});
