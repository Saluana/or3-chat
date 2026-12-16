import { describe, expect, it } from 'vitest';
import { WorkspaceHomeLayoutSchema, type WorkspaceHomeColumns, type WorkspaceHomeRow, type HomeTile, type WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';
import { packWorkspaceHomeRow } from '~~/shared/workspace-chat-home/packing';
import {
    appendHomeBlock, bounds, firstOpening, fitTiles, gridBands, homeTiles, measureTiles,
    resizePhoneTile, moveBand, overlaps, phoneBoxes, phoneDrop, phoneStep, placeTile, pruneGrid, screenTiles, insertPhoneTile,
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
    it('reflows hidden tiles only in automatic phone layouts', () => {
        const home = layout();
        const visible = (id: string) => id !== 'block0';
        const saved = screenTiles(home, true);
        expect(screenTiles(home, true, visible)).toEqual([tile('block1', 0, 0, 8)]);
        home.compactGrid = saved;
        home.compactColumns = 3;
        expect(screenTiles(home, true, visible)).toEqual([tile('block1', 4, 0, 8)]);
        expect(screenTiles(home, false, visible)).toEqual([tile('block1', 4, 0, 8)]);
    });
    it('keeps a compact arrangement independent, with new pins on both screens', () => {
        const home = layout();
        const desktop = homeTiles(home);
        home.compactGrid = screenTiles(home, true);
        home.compactColumns = 3;
        home.compactGrid[0]!.x = 8;
        home.compactGrid[1]!.x = 0;
        appendHomeBlock(home, { id: 'new', kind: 'heading' });
        expect(homeTiles(home)).toEqual([...desktop, tile('new', 0, 1, 12)]);
        expect(screenTiles(home, true)).toEqual([tile('block0', 8, 0, 4), tile('block1', 0, 0, 8), tile('new', 0, 1, 12)]);
        expect(WorkspaceHomeLayoutSchema.safeParse(home).success).toBe(true);
    });
    it('allows a pin after twelve legacy rows, and prunes removed block references', () => {
        const home = layout();
        while (home.rows.length < 12) home.rows.push({ id: 'row' + home.rows.length, columns: 1, cells: [] });
        appendHomeBlock(home, { id: 'new', kind: 'heading' });
        home.compactGrid = screenTiles(home, true);
        home.compactColumns = 3;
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

describe('phone layout', () => {
    it('fits three squares across a phone with equal gutters and no cumulative rounding', () => {
        const home: WorkspaceHomeLayout = { version: 1, rows: [makeRow(3, 1, 1, 1, 1, 1, 1)] };
        const base = screenTiles(home, true);
        expect(base.map(t => [t.x, t.y])).toEqual([[0, 0], [4, 0], [8, 0], [0, 1], [4, 1], [8, 1]]);
        for (const width of [288, 360, 372.5, 430]) {
            const boxes = phoneBoxes(base, phoneStep(width));
            expect(boxes[0]!.h * 3 + 24).toBeCloseTo(width);
            expect(boxes[3]!.y - boxes[0]!.h).toBeCloseTo(12);
        }
        expect(WorkspaceHomeLayoutSchema.safeParse({ ...home, compactColumns: 3, compactGrid: base }).success).toBe(true);
        for (const invalid of [{ ...base[0]!, x: 2 }, { ...base[0]!, w: 5 }]) {
            expect(WorkspaceHomeLayoutSchema.safeParse({ ...home, compactColumns: 3, compactGrid: [invalid] }).success).toBe(false);
        }
        const resized = resizePhoneTile(base, { ...base[0]!, w: 8 });
        const tall = resizePhoneTile(resized, { ...resized[0]!, h: 2, fixed: true });
        expect(tall.map(t => [t.x, t.y])).toEqual([[0, 0], [8, 0], [8, 1], [0, 2], [4, 2], [4, 3]]);
        const right = resizePhoneTile(base, { ...base[2]!, x: 4, w: 8 });
        expect(right.find(t => t.id === base[2]!.id)).toMatchObject({ x: 4, y: 0, w: 8 });
        expect(resized.map(t => [t.x, t.y])).toEqual([[0, 0], [8, 0], [0, 1], [4, 1], [8, 1], [4, 2]]);
    });
    it('projects older phone grids without mutating saved sizes or reading order', () => {
        const home = layout();
        home.compactGrid = [tile('block0', 6, 0), { ...tile('block1', 0, 0, 6, 4), fixed: true }];
        const original = structuredClone(home);
        expect(WorkspaceHomeLayoutSchema.safeParse(home).success).toBe(true);
        expect(screenTiles(home, true)).toEqual([{ ...tile('block1', 0, 0, 4, 2), fixed: true }, tile('block0', 4, 0, 4)]);
        expect(home).toEqual(original);
    });
    it('inherits order but never desktop height locks, and retains phone size overrides', () => {
        const home = layout();
        home.grid = [{ ...tile('block0', 0, 0, 6, 12), fixed: true }, tile('block1', 6, 0)];
        const phone = screenTiles(home, true);
        expect(phone).toEqual([tile('block0', 0, 0, 4), tile('block1', 4, 0, 4)]);
        home.compactColumns = 3;
        home.compactGrid = [{ ...phone[0]!, fixed: true, h: 3 }, phone[1]!];
        expect(screenTiles(home, true)[0]).toMatchObject({ fixed: true, h: 3 });
        expect(screenTiles(home, false)[0]).toMatchObject({ fixed: true, h: 12 });
    });
    it('swaps cards by their real target, leaving drops in place unchanged', () => {
        const base = [tile('a', 0, 0, 4), tile('b', 8, 0, 4, 2), tile('c', 0, 1, 4)];
        expect(phoneDrop(base, 110, base[0]!, 2, 40).tiles).toBe(base);
        expect(phoneDrop(base, 110, base[0]!, 10, 40).tiles).toEqual([
            tile('a', 8, 0, 4), tile('b', 8, 1, 4, 2), tile('c', 0, 1, 4),
        ]);
        expect(phoneDrop(base, 110, base[0]!, 2, 150).swapped).toBe('c');
    });
    it('preserves empty rows in individual lanes through drop, save and reload', () => {
        const home: WorkspaceHomeLayout = { version: 1, rows: [makeRow(3, 1, 1, 1, 1, 1, 1)] };
        const base = screenTiles(home, true);
        for (const width of [288, 370.5, 430]) {
            const step = phoneStep(width);
            for (const x of [0, 4, 8]) {
                const dropped = phoneDrop(base, step, base[x / 4]!, x + 2, step * 2.5 - 6).tiles;
                const published = WorkspaceHomeLayoutSchema.parse({ ...home, compactColumns: 3, compactGrid: dropped });
                expect(measureTiles(screenTiles(published, true), new Map())).toContainEqual({ ...base[x / 4]!, y: 2 });
                expect(screenTiles(published, false)).toEqual(screenTiles(home, false));
            }
        }
    });
    it('places new items in the chosen opening and preserves neighboring gaps on resize', () => {
        const base = [tile('a', 0, 0, 4), tile('b', 8, 2, 4)];
        const inserted = insertPhoneTile(base, tile('c', 0, 0, 4), 4, 2);
        expect(inserted).toEqual([...base, tile('c', 4, 2, 4)]);
        expect(resizePhoneTile(inserted, { ...base[0]!, w: 8 })).toContainEqual(base[1]);
    });
});
