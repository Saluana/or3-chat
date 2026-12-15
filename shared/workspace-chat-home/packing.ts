import type { WorkspaceHomeCell, WorkspaceHomeColumns, WorkspaceHomeRow } from './schema';

const minimumTrackWidth = 168;
const trackGap = 16;

export function workspaceHomeTrackCapacity(width: number): WorkspaceHomeColumns {
    if (width >= minimumTrackWidth * 4 + trackGap * 3) return 4;
    if (width >= minimumTrackWidth * 3 + trackGap * 2) return 3;
    if (width >= minimumTrackWidth * 2 + trackGap) return 2;
    return 1;
}

/** Shorten the widest groups first when a single line can still fit. */
export function narrowWorkspaceHomeCells(cells: WorkspaceHomeCell[], columns: WorkspaceHomeColumns) {
    const result = cells.map(cell => ({ ...cell }));
    if (result.length > columns) return result;
    let excess = result.reduce((sum, cell) => sum + cell.span, 0) - columns;
    while (excess-- > 0) {
        const widest = result.reduce((a, b) => a.span > b.span ? a : b);
        widest.span = (widest.span - 1) as WorkspaceHomeColumns;
    }
    return result;
}

/** Project an ordered row into lines without modifying its stored spans or order. */
export function packWorkspaceHomeRow(
    row: WorkspaceHomeRow,
    columns: WorkspaceHomeColumns = row.columns,
    keepEmpty = false,
): WorkspaceHomeCell[][] {
    const available: WorkspaceHomeColumns = columns < row.columns ? columns : row.columns;
    const cells = available < row.columns && !keepEmpty
        ? row.cells.filter(cell => cell.blocks.length) : row.cells;
    // A 2:1 pair becomes 1:1 in a two-track pane. Don't collapse a layout
    // that already used multiple lines at its saved width.
    if (available < row.columns && cells.length && cells.length <= available &&
        cells.reduce((sum, cell) => sum + cell.span, 0) <= row.columns) {
        return [narrowWorkspaceHomeCells(cells, available)];
    }
    const lines: WorkspaceHomeCell[][] = [];
    let line: WorkspaceHomeCell[] = [];
    let used = 0;
    for (const cell of cells) {
        const span = cell.span < available ? cell.span : available;
        if (used + span > available) {
            lines.push(line);
            line = [];
            used = 0;
        }
        line.push({ ...cell, span });
        used += span;
    }
    if (line.length) lines.push(line);
    return lines;
}
