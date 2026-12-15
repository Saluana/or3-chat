import { describe, expect, it } from 'vitest';
import { WorkspaceHomeLayoutSchema, type WorkspaceHomeColumns, type WorkspaceHomeRow, type HomeTile, type WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';
import { packWorkspaceHomeRow } from '~~/shared/workspace-chat-home/packing';
import {
    appendHomeBlock, bounds, firstOpening, fitTiles, gridBands, homeTiles, measureTiles,
    moveBand, overlaps, placeTile, pruneGrid, screenTiles,
} from '~~/shared/workspace-chat-home/grid';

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
    it('keeps unequal pairs together in two-track panes without overriding the saved design', () => {
        const row = makeRow(3, 1, 2);
        for (const editing of [true, false]) {
            expect(packWorkspaceHomeRow(row, 2, editing).map(line => line.map(c => c.span))).toEqual([[1, 1]]);
        }
        expect(widths(row)).toEqual([[1, 2]]);
        const multi = makeRow(3, 3, 2);
        expect(packWorkspaceHomeRow(multi, 2).map(line => line.map(c => c.span))).toEqual([[2], [2]]);
    });


});

function tile(id: string, x: number, y: number, w = 6, h = 1): HomeTile {
    return { id, x, y, w, h };
}
function layout(): WorkspaceHomeLayout {
    return { version: 1, rows: [makeRow(3, 1, 2)] };
}

describe('home grid', () => {
    it('preserves legacy stacks and styling without rewriting the layout', () => {
        const home = layout();
        home.rows[0]!.style = { surface: 'solid' };
        home.rows[0]!.cells[0]!.blocks.push({ id: 'extra', kind: 'text' });
        const prior = structuredClone(home);
        expect(homeTiles(home)).toEqual([
            tile('block0', 0, 0, 4), tile('extra', 0, 1, 4), tile('block1', 4, 0, 8),
        ].map(t => ({ ...t, style: { surface: 'solid' } })));
        expect(home).toEqual(prior);
    });
    it('keeps a compact arrangement independent, with new pins on both screens', () => {
        const home = layout();
        const desktop = homeTiles(home);
        home.compactGrid = screenTiles(home, true);
        home.compactGrid[0]!.x = 6;
        appendHomeBlock(home, { id: 'new', kind: 'heading' });
        expect(homeTiles(home)).toEqual([...desktop, tile('new', 0, 1, 12)]);
        expect(screenTiles(home, true)).toEqual([tile('block0', 6, 0), tile('block1', 0, 1, 12), tile('new', 0, 2, 12)]);
        expect(WorkspaceHomeLayoutSchema.safeParse(home).success).toBe(true);
    });
    it('allows a pin after twelve legacy rows, and prunes removed block references', () => {
        const home = layout();
        while (home.rows.length < 12) home.rows.push({ id: 'row' + home.rows.length, columns: 1, cells: [] });
        appendHomeBlock(home, { id: 'new', kind: 'heading' });
        home.compactGrid = screenTiles(home, true);
        home.rows[0]!.cells.shift();
        pruneGrid(home);
        expect(home.grid?.map(t => t.id)).toEqual(['block1']);
        expect(home.compactGrid?.map(t => t.id)).toEqual(['block1', 'new']);
        expect(WorkspaceHomeLayoutSchema.safeParse(home).success).toBe(true);
    });
    it('rejects duplicate, missing, out-of-range and invalid compact positions', () => {
        const home = layout();
        const first = homeTiles(home)[0]!;
        for (const grid of [[first, first], [tile('missing', 0, 0)], [tile('block0', 7, 0)], [tile('block0', 0, -1)]]) {
            expect(WorkspaceHomeLayoutSchema.safeParse({ ...home, grid }).success).toBe(false);
        }
        expect(WorkspaceHomeLayoutSchema.safeParse({ ...home, compactGrid: [first] }).success).toBe(false);
    });
    it('moves a tall tile and the neighboring stack together in either direction', () => {
        const tiles = [tile('a', 0, 0, 6, 3), tile('b', 6, 0), tile('c', 6, 1), tile('d', 0, 3, 12)];
        expect(gridBands(tiles).map(b => b.ids)).toEqual([['a', 'b', 'c'], ['d']]);
        const reordered = moveBand(tiles, 0, 1);
        expect(reordered.map(t => t.y)).toEqual([1, 1, 2, 0]);
        expect(moveBand(reordered, 1, 0)).toEqual(tiles);
    });
    it('follows growth and shrinkage without leaving stale space or losing intentional gaps', () => {
        const tiles = [tile('a', 0, 0), tile('b', 0, 1, 6, 4), tile('c', 0, 6), { ...tile('d', 6, 0), fixed: true as const }];
        const next = measureTiles(tiles, new Map([['a', 2], ['b', 1], ['d', 5]]));
        expect(next.map(t => [t.id, t.y, t.h])).toEqual([['a', 0, 2], ['d', 0, 1], ['b', 2, 1], ['c', 4, 1]]);
    });
    it('fits free spaces and preserves neighbor dimensions through a sequence of resizes and moves', () => {
        let tiles = [tile('a', 0, 0), tile('b', 0, 4), tile('c', 0, 6)];
        expect(firstOpening(tiles, tile('new', 0, 0))).toEqual(tile('new', 6, 0));
        tiles = fitTiles(tiles);
        expect(tiles.map(t => t.y)).toEqual([0, 0, 1]);
        for (let i = 0; i < 100; i++) {
            const active = i % tiles.length;
            const target = bounds({ ...tiles[active]!, w: i % 13, x: i % 9, h: i % 8, y: i % 6 });
            const next = placeTile(tiles, target).tiles;
            expect(next[active]).toEqual(target);
            for (const [j, value] of next.entries()) {
                if (j !== active) expect(value).toMatchObject({ w: tiles[j]!.w, h: tiles[j]!.h });
                expect(next.some(other => other.id !== value.id && overlaps(value, other))).toBe(false);
            }
            tiles = next;
        }
    });
});
