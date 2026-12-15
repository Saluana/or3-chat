import { describe, expect, it } from 'vitest';
import { WorkspaceHomeLayoutSchema, type WorkspaceHomeColumns, type WorkspaceHomeRow } from '~~/shared/workspace-chat-home/schema';
import { packWorkspaceHomeRow } from '~~/shared/workspace-chat-home/packing';
import { applyWidth, blockDropTarget, changeColumns, fitRow, moveHomeRow, rowDropIndex, splitColumns, splits } from '../home-row-layout';

function makeRow(columns: WorkspaceHomeColumns, ...spans: WorkspaceHomeColumns[]): WorkspaceHomeRow {
    return {
        id: 'row', columns, cells: spans.map((span, i) => ({
            id: 'cell' + i, span, blocks: [{ kind: 'text', text: String(i), id: 'block' + i }],
        })),
    };
}
function widths(row: WorkspaceHomeRow) {
    WorkspaceHomeLayoutSchema.parse({ version: 1, rows: [row] });
    return packWorkspaceHomeRow(row).map(line => line.map(cell => cell.span));
}

describe('start screen row layout', () => {
    it('moves entire styled rows by their insertion gap in either direction', () => {
        const row = makeRow(3, 2, 1);
        row.style = { surface: 'solid', align: 'end' };
        row.cells[1]!.blocks.push({ kind: 'heading', id: 'second' });
        const rows = [row, { id: 'middle', columns: 1, cells: [] }, { id: 'last', columns: 1, cells: [] }] as WorkspaceHomeRow[];
        const initial = structuredClone(rows);
        moveHomeRow(rows, 0, rowDropIndex(0, 3));
        expect(rows.map(r => r.id)).toEqual(['middle', 'last', 'row']);
        expect(rows[2]).toBe(row);
        moveHomeRow(rows, 2, rowDropIndex(2, 0));
        for (const gap of [0, 1, -1, 4]) moveHomeRow(rows, 0, rowDropIndex(0, gap));
        expect(rows).toEqual(initial);
        expect(widths(row)).toEqual([[2, 1]]);
    });

    it('makes room beside a pinned full-width widget on column changes', () => {
        const row = makeRow(3, 3);
        changeColumns(row, 2);
        expect(widths(row)).toEqual([[1, 1]]);
        expect(row.cells[1]!.blocks).toEqual([]);
        changeColumns(row, 4);
        expect(widths(row)).toEqual([[1, 1, 1, 1]]);
        changeColumns(row, 1);
        expect(widths(row)).toEqual([[1]]);
        expect(row.cells[0]?.id).toBe('cell0');
    });

    it('removes unused slots and narrows wide groups before wrapping', () => {
        const row = makeRow(4, 1, 2, 1);
        row.cells[0]!.blocks = [];
        changeColumns(row, 2);
        expect(widths(row)).toEqual([[1, 1]]);
        changeColumns(row, 1);
        expect(widths(row)).toEqual([[1], [1]]);
        expect(row.cells.map(c => c.id)).toEqual(['cell1', 'cell2']);
    });

    it('uses spare space from a neighbor without erasing it or changing unrelated lines', () => {
        const row = makeRow(3, 2, 1, 2, 1);
        applyWidth(row, 'cell1', 2);
        expect(widths(row)).toEqual([[1, 2], [2, 1]]);
        applyWidth(row, 'cell1', 3);
        expect(widths(row)).toEqual([[1], [3], [2, 1]]);
        expect(row.cells.flatMap(c => c.blocks.map(b => b.id))).toEqual(['block0', 'block1', 'block2', 'block3']);
    });

    it('consumes adjacent unused tracks first', () => {
        const row = makeRow(4, 1, 1, 2);
        row.cells[1]!.blocks = [];
        applyWidth(row, 'cell0', 2);
        expect(widths(row)).toEqual([[2, 2]]);
        expect(row.cells[1]?.id).toBe('cell2');
    });

    it('preserves each stack and row style across presets and responsive wrapping', () => {
        const row = makeRow(4, 1, 1, 2);
        row.cells[1]!.blocks = [];
        row.cells[2]!.blocks.push({ kind: 'text', id: 'extra' });
        row.style = { align: 'center', spacing: 'compact' };
        for (const preset of splits) {
            splitColumns(row, preset.widths);
            expect(widths(row)).toEqual([preset.widths]);
            expect(row.style).toEqual({ align: 'center', spacing: 'compact' });
            expect(packWorkspaceHomeRow(row, 1).flat().map(c => c.blocks.map(b => b.id)))
                .toEqual([['block0'], ['block2', 'extra']]);
            expect(row.cells.map(c => c.span)).toEqual(preset.widths);
        }
    });

    it('keeps unequal pairs together in two-track panes without overriding the saved design', () => {
        const row = makeRow(3, 1, 2);
        for (const editing of [true, false]) {
            expect(packWorkspaceHomeRow(row, 2, editing).map(line => line.map(c => c.span))).toEqual([[1, 1]]);
        }
        expect(widths(row)).toEqual([[1, 2]]);
        const multi = makeRow(3, 3, 2);
        expect(packWorkspaceHomeRow(multi, 2).map(line => line.map(c => c.span))).toEqual([[2], [2]]);
    });

    it('can reopen a pinned row at the currently selected column count', () => {
        const row = makeRow(3, 3);
        expect(changeColumns(row, 3)).toBe(true);
        expect(widths(row)).toEqual([[1, 1, 1]]);
        expect(changeColumns(row, 3)).toBe(false);
    });

    it('closes the empty full-width gap above an existing shortcut row', () => {
        const row = makeRow(3, 3, 1, 1, 1);
        row.cells[0]!.blocks = [];
        fitRow(row);
        expect(widths(row)).toEqual([[1, 1, 1]]);
        expect(row.cells.map(c => c.id)).toEqual(['cell1', 'cell2', 'cell3']);
    });

    it('uses an empty track to the left before pushing a widget onto a new line', () => {
        const row = makeRow(3, 1, 1, 1);
        row.cells[0]!.blocks = [];
        applyWidth(row, 'cell1', 2);
        expect(widths(row)).toEqual([[2, 1]]);
        expect(row.cells.map(c => c.id)).toEqual(['cell1', 'cell2']);
    });

    it('stacks at the edges and swaps in the center, including on tall targets', () => {
        expect(blockDropTarget(10, 60, 20, false)).toBe('before');
        expect(blockDropTarget(10, 60, 40, false)).toBe('swap');
        expect(blockDropTarget(10, 60, 62, false)).toBe('after');
        expect(blockDropTarget(10, 460, 50, false)).toBe('swap');
        expect(blockDropTarget(10, 60, 35, true)).toBe('before');
        expect(blockDropTarget(10, 60, 45, true)).toBe('after');
    });
});
