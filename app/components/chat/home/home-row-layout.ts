import type { WorkspaceHomeColumns, WorkspaceHomeRow } from '~~/shared/workspace-chat-home/schema';
import { narrowWorkspaceHomeCells, packWorkspaceHomeRow } from '~~/shared/workspace-chat-home/packing';

type Width = WorkspaceHomeColumns;

export function moveHomeRow(rows: WorkspaceHomeRow[], from: number, to: number) {
    if (!rows[from] || !rows[to] || from === to) return;
    rows.splice(to, 0, rows.splice(from, 1)[0]!);
}

// A drop is a gap between rows. Convert it to an index after removing the source.
export function rowDropIndex(from: number, gap: number) {
    return gap > from ? gap - 1 : gap;
}

export const splits = [
    { widths: [1, 1], label: 'Equal' },
    { widths: [2, 1], label: 'Wide left' },
    { widths: [1, 2], label: 'Wide right' },
] as const;

export function fitRow(row: WorkspaceHomeRow) {
    const occupied = row.cells.filter(cell => cell.blocks.length);
    if (!occupied.length || occupied.length > 4) return;
    row.columns = occupied.length as Width;
    row.cells = occupied.map(cell => ({ ...cell, span: 1 }));
}

export function splitColumns(row: WorkspaceHomeRow, widths: typeof splits[number]['widths']) {
    const occupied = row.cells.filter(cell => cell.blocks.length);
    if (occupied.length !== 2) return;
    row.columns = (widths[0] + widths[1]) as Width;
    row.cells = occupied.map((cell, i) => ({ ...cell, span: widths[i]! }));
}

// Switching track counts is an explicit layout change. Free unused tracks
// first, then narrow wide groups before wrapping any occupied groups.
export function changeColumns(row: WorkspaceHomeRow, columns: Width) {
    // Pinned widgets can occupy all tracks in a multi-column row. Clicking
    // that track count again should open the slots beside the widget.
    const singleWideCell = row.cells.length === 1 && row.cells[0]!.span > 1;
    if (columns === row.columns && !singleWideCell) return false;
    row.columns = columns;
    const cells = row.cells;
    for (let i = cells.length - 1; i >= 0 && cells.length > columns; i--) {
        if (!cells[i]!.blocks.length) cells.splice(i, 1);
    }
    if (cells.length === 1 || cells.length > columns) {
        for (const cell of cells) cell.span = 1;
    } else row.cells = narrowWorkspaceHomeCells(cells, columns);
    const used = row.cells.reduce((sum, cell) => sum + cell.span, 0);
    for (let i = used; i < columns; i++) row.cells.push({ id: crypto.randomUUID(), span: 1, blocks: [] });
    return true;
}

// Preview and commit use the same rule. Borrow spare tracks within the
// current line only. A resize never consumes a neighbour's last track.
export function applyWidth(row: WorkspaceHomeRow, cellId: string, width: Width) {
    const line = packWorkspaceHomeRow(row).find(line => line.some(cell => cell.id === cellId));
    if (!line || width > row.columns) return;
    const cells = row.cells;
    const cell = cells.find(item => item.id === cellId)!;
    cell.span = width;
    const neighbours = cells.filter(other => other !== cell && line.some(item => item.id === other.id));
    let overflow = neighbours.reduce<number>((sum, other) => sum + other.span, width) - row.columns;
    // Prefer the empty slot at the moving edge, then any unused tracks
    // on this line before taking space from another widget.
    const adjacent = cells[cells.indexOf(cell) + 1];
    const empty = neighbours.filter(other => !other.blocks.length);
    if (adjacent && empty.includes(adjacent)) {
        empty.splice(empty.indexOf(adjacent), 1);
        empty.unshift(adjacent);
    }
    for (const other of empty) {
        if (overflow <= 0) return;
        if (other.span > overflow) {
            other.span = (other.span - overflow) as Width;
            return;
        }
        overflow -= other.span;
        cells.splice(cells.indexOf(other), 1);
    }
    const occupied = neighbours.filter(other => other.blocks.length);
    if (overflow <= 0 || width + occupied.length > row.columns) return;
    for (const other of occupied) {
        const take = Math.min(other.span - 1, overflow);
        other.span = (other.span - take) as Width;
        overflow -= take;
        if (!overflow) break;
    }
}

export function blockDropTarget(top: number, height: number, pointerY: number, sameStack: boolean) {
    const offset = pointerY - top;
    if (sameStack) return offset < height / 2 ? 'before' : 'after';
    const edge = Math.min(36, height / 4);
    return offset < edge ? 'before' : offset > height - edge ? 'after' : 'swap';
}
