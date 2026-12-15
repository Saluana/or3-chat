import {
    homeGridColumns as columns, homeGridMaxHeight, homeGridMinWidth, workspaceHomeMaxRows,
    type HomeTile, type WorkspaceHomeBlock, type WorkspaceHomeLayout,
} from './schema';
import { packWorkspaceHomeRow } from './packing';

export const gridGap = 12;
export const gridStep = 56;
export const gridOrder = (a: HomeTile, b: HomeTile) => a.y - b.y || a.x - b.x;
export const gridBottom = (tiles: HomeTile[]) => Math.max(0, ...tiles.map(t => t.y + t.h));
export const blocksOf = (layout: WorkspaceHomeLayout) => layout.rows.flatMap(row => row.cells.flatMap(cell => cell.blocks));
export const overlaps = (a: HomeTile, b: HomeTile) =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export function newTile(block: WorkspaceHomeBlock, y: number, w = columns): HomeTile {
    const h = { action: 2, text: 1, heading: 1, artwork: 4, widget: 3, generated: 4 }[block.kind];
    return { id: block.id, x: 0, y, w, h };
}

// A read-only projection until the first layout edit. Retain block IDs,
// original stacks, widths and appearance without touching the saved rows.
export function homeTiles(layout: WorkspaceHomeLayout): HomeTile[] {
    if (layout.grid) {
        const blocks = new Map(blocksOf(layout).map(b => [b.id, b]));
        const tiles = layout.grid.filter(tile => blocks.delete(tile.id));
        for (const block of blocks.values()) tiles.push(newTile(block, gridBottom(tiles)));
        return tiles;
    }
    const tiles: HomeTile[] = [];
    for (const row of layout.rows) {
        for (const line of packWorkspaceHomeRow(row)) {
            const top = gridBottom(tiles);
            let x = 0;
            for (const cell of line) {
                const w = columns * cell.span / row.columns;
                let y = top;
                for (const block of cell.blocks) {
                    const tile = { ...newTile(block, y, w), x };
                    if (row.style) tile.style = row.style;
                    tiles.push(tile);
                    y += tile.h;
                }
                x += w;
            }
        }
    }
    return tiles;
}

export function bounds(tile: HomeTile): HomeTile {
    const w = Math.max(homeGridMinWidth, Math.min(columns, tile.w));
    return {
        ...tile, w, x: Math.max(0, Math.min(columns - w, tile.x)),
        y: Math.max(0, Math.min(1024, tile.y)), h: Math.max(1, Math.min(homeGridMaxHeight, tile.h)),
    };
}

function clearBelow(tile: HomeTile, placed: HomeTile[]) {
    let hit;
    while ((hit = placed.find(other => overlaps(other, tile)))) tile.y = hit.y + hit.h;
    return tile;
}

// The selected tile owns the target. Equal-sized occupied slots swap on
// an exact drop. Otherwise, push only intersecting tiles down. Keep DOM
// order stable during gestures so embedded documents keep their state.
export function placeTile(tiles: HomeTile[], target: HomeTile, swap = true) {
    const before = tiles.find(t => t.id === target.id);
    const destination = bounds(target);
    const peer = swap && before && before.w === target.w && before.h === target.h
        ? tiles.find(t => t.id !== target.id && t.x === destination.x && t.y === destination.y &&
            t.w === destination.w && t.h === destination.h) : undefined;
    const placed = [destination];
    if (peer && before) placed.push({ ...peer, x: before.x, y: before.y });
    for (const tile of [...tiles].sort(gridOrder)) {
        if (tile.id === destination.id || tile.id === peer?.id) continue;
        placed.push(clearBelow({ ...tile }, placed));
    }
    const result = new Map(placed.map(tile => [tile.id, tile]));
    return { tiles: tiles.map(t => result.get(t.id)!), swapped: peer?.id };
}

// Only bottom edges can introduce new free space, even on a sparse grid.
export function firstOpening(placed: HomeTile[], tile: HomeTile) {
    const edges = [...new Set([0, ...placed.map(t => t.y + t.h)])].sort((a, b) => a - b);
    for (const y of edges) {
        for (let x = 0; x + tile.w <= columns; x++) {
            const candidate = { ...tile, x, y };
            if (!placed.some(t => overlaps(t, candidate))) return candidate;
        }
    }
    return { ...tile, x: 0, y: gridBottom(placed) };
}

export function fitTiles(tiles: HomeTile[]) {
    const placed: HomeTile[] = [];
    for (const tile of [...tiles].sort(gridOrder)) placed.push(firstOpening(placed, tile));
    return placed;
}

// Auto-sized tiles follow the measured content. A dependent tile moves
// with the one above it while intentional gaps and other columns survive.
export function measureTiles(tiles: HomeTile[], heights: ReadonlyMap<string, number>) {
    const sorted = [...tiles].sort(gridOrder);
    const placed: HomeTile[] = [];
    for (const [index, tile] of sorted.entries()) {
        let oldBottom = 0;
        let bottom = 0;
        for (let i = 0; i < index; i++) {
            const prior = sorted[i]!;
            if (prior.x + prior.w <= tile.x || tile.x + tile.w <= prior.x) continue;
            const above = placed[i]!;
            oldBottom = Math.max(oldBottom, prior.y + prior.h);
            bottom = Math.max(bottom, above.y + above.h);
        }
        const h = tile.fixed ? tile.h : heights.get(tile.id) ?? tile.h;
        placed.push({ ...tile, y: bottom + Math.max(0, tile.y - oldBottom), h });
    }
    return placed;
}

// A row is the visible band between two horizontal gaps. Widgets spanning
// more than one line travel together so a reorder never splits a tall tile.
export function gridBands(tiles: HomeTile[]) {
    const bands: { y: number; end: number; ids: string[] }[] = [];
    for (const tile of [...tiles].sort(gridOrder)) {
        const band = bands.at(-1);
        if (!band || band.end <= tile.y) bands.push({ y: tile.y, end: tile.y + tile.h, ids: [tile.id] });
        else {
            band.ids.push(tile.id);
            band.end = Math.max(band.end, tile.y + tile.h);
        }
    }
    return bands;
}

export function moveBand(tiles: HomeTile[], from: number, to: number) {
    const bands = gridBands(tiles);
    const source = bands[from], destination = bands[to];
    if (!source || !destination || from === to) return tiles;
    const height = source.end - source.y;
    return tiles.map(tile => {
        if (source.ids.includes(tile.id)) {
            const top = from < to ? destination.end - height : destination.y;
            return { ...tile, y: top + tile.y - source.y };
        }
        if (tile.y >= source.end && tile.y < destination.end) return { ...tile, y: tile.y - height };
        if (tile.y >= destination.y && tile.y < source.y) return { ...tile, y: tile.y + height };
        return tile;
    });
}

// Narrow panes start with a two-column arrangement. Moving a widget on
// a phone can then be saved without disturbing the desktop arrangement.
export function screenTiles(layout: WorkspaceHomeLayout, compact: boolean) {
    if (!compact) return homeTiles(layout);
    if (layout.compactGrid) return homeTiles({ ...layout, grid: layout.compactGrid });
    const placed: HomeTile[] = [];
    for (const tile of homeTiles(layout).sort(gridOrder)) {
        const w = tile.w > 6 ? columns : 6;
        const last = placed.at(-1);
        const pair = w === 6 && last?.w === 6 && last.x === 0;
        placed.push({ ...tile, w, x: pair ? 6 : 0, y: pair ? last.y : gridBottom(placed) });
    }
    return placed;
}

export function pruneGrid(layout: WorkspaceHomeLayout) {
    const ids = new Set(blocksOf(layout).map(block => block.id));
    if (layout.grid) layout.grid = layout.grid.filter(tile => ids.has(tile.id));
    if (layout.compactGrid) layout.compactGrid = layout.compactGrid.filter(tile => ids.has(tile.id));
}

export function appendHomeBlock(layout: WorkspaceHomeLayout, block: WorkspaceHomeBlock) {
    if (!layout.grid && (layout.compactGrid || layout.rows.length >= workspaceHomeMaxRows)) {
        layout.grid = homeTiles(layout);
    }
    if (layout.grid) {
        const cell = layout.rows.flatMap(row => row.cells).at(-1);
        if (cell) {
            cell.blocks.push(block);
            return;
        }
    }
    if (layout.rows.length >= workspaceHomeMaxRows) {
        const row = layout.rows.at(-1)!;
        row.cells.push({ id: crypto.randomUUID(), span: row.columns, blocks: [block] });
        return;
    }
    layout.rows.push({ id: crypto.randomUUID(), columns: 3,
        cells: [{ id: crypto.randomUUID(), span: 3, blocks: [block] }] });
}
