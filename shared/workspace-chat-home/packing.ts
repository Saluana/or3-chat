import type { WorkspaceHomeCell, WorkspaceHomeColumns, WorkspaceHomeRow } from './schema';

const minimumTrackWidth = 168;
const trackGap = 16;

export function workspaceHomeTrackCapacity(width: number): WorkspaceHomeColumns {
    if (width >= minimumTrackWidth * 4 + trackGap * 3) return 4;
    if (width >= minimumTrackWidth * 3 + trackGap * 2) return 3;
    if (width >= minimumTrackWidth * 2 + trackGap) return 2;
    return 1;
}

/** Project an ordered row into lines without modifying its stored spans or order. */
export function packWorkspaceHomeRow(
    row: WorkspaceHomeRow,
    columns: WorkspaceHomeColumns = row.columns,
): WorkspaceHomeCell[][] {
    const available: WorkspaceHomeColumns = columns < row.columns ? columns : row.columns;
    const lines: WorkspaceHomeCell[][] = [];
    let line: WorkspaceHomeCell[] = [];
    let used = 0;
    for (const cell of row.cells) {
        if (available < row.columns && cell.blocks.length === 0) continue;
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
