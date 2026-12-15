import {
    homeGridColumns as columns, homeGridMaxHeight, homeGridMinWidth, phoneTileWidth, workspaceHomeMaxRows,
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
export function firstOpening(placed: HomeTile[], tile: HomeTile, minY = 0) {
    const edges = [...new Set([minY, ...placed.map(t => t.y + t.h)])].sort((a, b) => a - b);
    for (const y of edges) {
        if (y < minY) continue;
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

// A phone unit is one third of the pane, including its trailing gutter.
export function phoneStep(width: number) {
    return (width + gridGap) / 3;
}

export function phoneBoxes(tiles: HomeTile[], step: number) {
    return tiles.map(t => ({ ...t, y: t.y * step, h: t.h * step - gridGap }));
}

export function phoneTile(block: WorkspaceHomeBlock, width = columns): HomeTile {
    const w = block.kind === 'action' ? phoneTileWidth : width <= 6 ? phoneTileWidth : width <= 8 ? 2 * phoneTileWidth : columns;
    const h = block.kind === 'artwork' || block.kind === 'generated' || block.kind === 'widget' ? 2 : 1;
    return { id: block.id, x: 0, y: 0, w, h };
}

// Keep the resized tile under the finger. Its neighbors fill the free
// cells from this row onwards, without disturbing the rows above.
export function resizePhoneTile(base: HomeTile[], target: HomeTile) {
    const original = base.find(t => t.id === target.id)!;
    if (original.w === target.w && original.h === target.h) return stackPhoneTiles(base.map(t => t.id === target.id ? target : t));
    const placed = base.filter(t => t.y < original.y);
    placed.push({ ...target, y: original.y });
    for (const tile of base) {
        if (tile.id !== original.id && tile.y >= original.y) {
            placed.push(firstOpening(placed, tile, original.y));
        }
    }
    return stackPhoneTiles(placed.sort(gridOrder));
}

// Start new layouts in reading order, with wide items wrapping intact.
export function flowPhoneTiles(ordered: HomeTile[]) {
    const placed: HomeTile[] = [];
    for (const tile of ordered) {
        const last = placed.at(-1);
        // Search only forward, including the free space alongside a tall widget.
        const next = firstOpening(placed, tile, last?.y);
        if (last && next.y === last.y && next.x < last.x) {
            placed.push(firstOpening(placed, tile, last.y + 1));
        } else placed.push(next);
    }
    return placed;
}

export function screenTiles(layout: WorkspaceHomeLayout, compact: boolean) {
    if (!compact) return homeTiles(layout);
    const blocks = new Map(blocksOf(layout).map(block => [block.id, block]));
    const saved = layout.compactGrid;
    if (saved && layout.compactColumns === 3) {
        const placed = saved.filter(t => blocks.delete(t.id));
        for (const block of blocks.values()) placed.push(firstOpening(placed, phoneTile(block)));
        return placed;
    }
    // Project older two-column homes lazily. Keep phone order and styles,
    // approximate locked heights in square units, and never rewrite desktop.
    const original = saved ? homeTiles({ ...layout, grid: saved }) : homeTiles(layout);
    return flowPhoneTiles(original.sort(gridOrder).map(tile => {
        const initial = phoneTile(blocks.get(tile.id)!, tile.w);
        if (saved && tile.w > 6) initial.w = tile.w <= 8 ? 8 : columns;
        if (saved && tile.fixed) {
            initial.fixed = true;
            initial.h = Math.ceil(tile.h / 2);
        }
        if (tile.style) initial.style = tile.style;
        return initial;
    }));
}

// Collapse gaps above a tile while retaining the user's chosen column.
export function stackPhoneTiles(ordered: HomeTile[]) {
    const bottoms = Array<number>(columns).fill(0);
    return ordered.map(tile => {
        const y = Math.max(...bottoms.slice(tile.x, tile.x + tile.w));
        bottoms.fill(y + tile.h, tile.x, tile.x + tile.w);
        return { ...tile, y };
    });
}

// Hit-test against the original boxes throughout a drag. A neighbor moving
// out of the way must not change the target under a stationary finger.
export function phoneDrop(base: HomeTile[], boxes: HomeTile[], from: HomeTile, x: number, y: number) {
    const left = bounds({ ...from, x: Math.round((x - from.w / 2) / phoneTileWidth) * phoneTileWidth }).x;
    const moved = { ...from, x: left };
    const lane = boxes.filter(t => t.x < left + from.w && left < t.x + t.w);
    const hit = lane.find(t => y >= t.y - gridGap / 2 && y < t.y + t.h + gridGap / 2);
    if (hit?.id === from.id && left === from.x) return { tiles: base };
    if (hit && hit.id !== from.id && hit.x === left && hit.w === from.w) {
        const peer = base.find(t => t.id === hit.id)!;
        const order = base.map(t => t.id === from.id ? { ...peer, x: from.x } : t.id === peer.id ? moved : t);
        return { tiles: stackPhoneTiles(order), swapped: peer.id };
    }
    const before = lane.find(t => t.id !== from.id && y < t.y + t.h / 2);
    const order = base.filter(t => t.id !== from.id);
    order.splice(before ? order.findIndex(t => t.id === before.id) : order.length, 0, moved);
    return { tiles: stackPhoneTiles(order) };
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
