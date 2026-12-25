import {
    homeGridColumns as columns, homeGridMaxHeight, homeGridMinWidth, phoneTileWidth, workspaceHomeMaxRows,
    type HomeTile, type WorkspaceHomeBlock, type WorkspaceHomeLayout,
} from './schema';
import { packWorkspaceHomeRow } from './packing';

export const gridGap = 12;
export const gridStep = 56;
export const desktopCanvasWidth = 780;
const shortcutMinimum = 130;
const minimumWidth = {
    action: shortcutMinimum, widget: 256, generated: 256, heading: 160, text: 160, artwork: 112,
};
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
export function homeTiles(layout: WorkspaceHomeLayout, visible?: (id: string) => boolean, closed?: (id: string) => boolean): HomeTile[] {
    if (layout.grid) {
        const blocks = new Map(blocksOf(layout).map(b => [b.id, b]));
        const tiles = layout.grid.filter(tile => blocks.delete(tile.id));
        for (const block of blocks.values()) tiles.push(newTile(block, gridBottom(tiles)));
        // Explicit coordinates describe intentional holes, even for hidden tiles.
        const open = closed ? closeTiles(tiles, closed) : tiles;
        return visible ? open.filter(t => visible(t.id)) : open;
    }
    const tiles: HomeTile[] = [];
    for (const row of layout.rows) {
        // Automatic rows must pack only visible content. Keep deliberately empty
        // cells, but don't leave a hole for hidden art or an unavailable plugin.
        const cells = visible ? row.cells.flatMap(cell => {
            const blocks = cell.blocks.filter(block => visible(block.id));
            return blocks.length || !cell.blocks.length ? [{ ...cell, blocks }] : [];
        }) : row.cells;
        for (const line of packWorkspaceHomeRow({ ...row, cells })) {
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

/**
 * Takes out the tiles this person has no use for, such as agents they don't have, and gives their room
 * to the rest. Other hidden tiles keep their place. Never saved.
 */
export function closeTiles(tiles: HomeTile[], closed: (id: string) => boolean, phone = false) {
    const gone = tiles.filter(t => closed(t.id));
    if (!gone.length) return tiles;
    let next = tiles;
    for (const { id } of gone) {
        const tile = next.find(t => t.id === id)!;
        const band = gridBands(next).find(b => b.ids.includes(id))!;
        const beside = next.filter(t => t.id !== id && band.ids.includes(t.id));
        // One that also sits above or below it only moves up.
        if (!beside.length || beside.some(t => t.x < tile.x + tile.w && tile.x < t.x + t.w)) continue;
        const edge = (x: number) => {
            const packed = x > tile.x ? x - tile.w : x;
            // Phone shortcuts stay square. Elsewhere the neighbors fill the row.
            return phone ? packed : Math.round(packed * columns / (columns - tile.w));
        };
        next = next.map(t => beside.includes(t) ? { ...t, x: edge(t.x), w: edge(t.x + t.w) - edge(t.x) } : t);
    }
    // Without a height of their own, whatever is below them moves up.
    const flat = next.map(t => closed(t.id) ? { ...t, fixed: undefined } : t);
    return measureTiles(flat, new Map(gone.map(t => [t.id, 0]))).filter(t => !closed(t.id));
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

// A shorter, full-width row is an insertion boundary. Once crossed, keep
// its bottom as a floor until the pointer moves back over the same boundary.
export function desktopDropY(base: HomeTile[], from: HomeTile, travel: number) {
    const top = from.y + travel;
    let y = Math.round(top);
    if (from.h === 1) return y;
    // Between adjacent matching rows, swap at their midpoint. Previewing
    // a half-row insertion here would briefly shove every later row down.
    if (from.w === columns) {
        const matches = base.filter(t => t.w === columns && t.h === from.h);
        const above = matches.find(t => t.y <= top && top < t.y + t.h);
        if (above && matches.some(t => t.y === above.y + above.h)) {
            return top < above.y + above.h / 2 ? above.y : above.y + above.h;
        }
    }
    if (travel <= 0) return y;
    const center = from.y + from.h / 2 + travel;
    for (const t of base) {
        if (t.w === columns && t.h < from.h && t.y >= from.y + from.h && center >= t.y) {
            y = Math.max(y, t.y + t.h);
        }
    }
    return y;
}

// Only lend tracks within a single continuous row. Start at the saved
// widths and take from the sibling with the most spare tracks first.
function fitBand(group: HomeTile[], required: number[]) {
    if (group.every((t, i) => t.w >= required[i]!)) return group;
    if (group.at(-1)!.x + group.at(-1)!.w !== columns ||
        !group.every((t, i) => t.y === group[0]!.y &&
            t.x === (i ? group[i - 1]!.x + group[i - 1]!.w : 0))) return;

    const widths = group.map((t, i) => Math.max(t.w, required[i]!));
    let excess = widths.reduce((sum, w) => sum + w, 0) - columns;
    while (excess-- > 0) {
        let donor = -1;
        let spare = 0;
        for (const [i, w] of widths.entries()) {
            if (w - required[i]! > spare) {
                spare = w - required[i]!;
                donor = i;
            }
        }
        if (donor < 0) return;
        widths[donor] = widths[donor]! - 1;
    }
    let x = 0;
    return group.map((tile, i) => {
        const next = { ...tile, x, w: widths[i]! };
        x += next.w;
        return next;
    });
}

// Derive every band from the saved desktop grid. Never persist a projection.
export function desktopProjection(tiles: HomeTile[], width: number, kind: (id: string) => WorkspaceHomeBlock['kind']) {
    const original = new Map(tiles.map(t => [t.id, t]));
    const projected: HomeTile[] = [];
    const stacked = new Set<string>();
    const track = (width + gridGap) / columns;
    const wideTrack = (desktopCanvasWidth + gridGap) / columns;
    let offset = 0;
    for (const band of gridBands(tiles)) {
        const group = band.ids.map(id => original.get(id)!);
        const required = group.map(t => {
            // A deliberately small widget gets a gutter of tolerance so
            // zoom rounding or a scrollbar won't break the full-width layout.
            const min = Math.min(minimumWidth[kind(t.id)], wideTrack * t.w - 2 * gridGap);
            return Math.ceil((min + gridGap) / track);
        });
        const fitted = fitBand(group, required);
        if (fitted) {
            for (const tile of fitted) {
                if (width < (shortcutMinimum + gridGap) * 3 - gridGap && tile.w === columns &&
                    kind(tile.id) === 'action') stacked.add(tile.id);
                projected.push({ ...tile, y: tile.y + offset });
            }
            continue;
        }

        let y = band.y + offset;
        for (const tile of group) {
            const row = kind(tile.id) === 'action';
            if (row) stacked.add(tile.id);
            const h = row && !tile.fixed ? 1 : tile.h;
            projected.push({ ...tile, x: 0, w: columns, y, h });
            y += h;
        }
        offset = y - band.end;
    }
    return { tiles: projected, stacked };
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

// Moving or resizing owns exactly the requested cells. Only intersecting
// neighbors move. A gap may have been left intentionally for a future tile.
export function resizePhoneTile(base: HomeTile[], target: HomeTile) {
    return placeTile(base, target, false).tiles.sort(gridOrder);
}

export function insertPhoneTile(base: HomeTile[], tile: HomeTile, x?: number, y?: number) {
    if (x == null || y == null) return [...base, firstOpening(base, tile)];
    return placeTile([...base, tile], { ...tile, x, y }, false).tiles;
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

export function screenTiles(
    layout: WorkspaceHomeLayout, compact: boolean, visible?: (id: string) => boolean, closed?: (id: string) => boolean,
) {
    const shown = (tile: HomeTile) => !visible || visible(tile.id);
    if (!compact) return homeTiles(layout, visible, closed);
    const blocks = new Map(blocksOf(layout).map(block => [block.id, block]));
    const saved = layout.compactGrid;
    if (saved && layout.compactColumns === 3) {
        const placed = saved.filter(t => blocks.delete(t.id));
        for (const block of blocks.values()) placed.push(firstOpening(placed, phoneTile(block)));
        return (closed ? closeTiles(placed, closed, true) : placed).filter(shown);
    }
    // Project older two-column homes lazily. Keep phone order and styles,
    // approximate locked heights in square units, and never rewrite desktop.
    const original = saved ? homeTiles({ ...layout, grid: saved }) : homeTiles(layout);
    return flowPhoneTiles(original.filter(shown).sort(gridOrder).map(tile => {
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

// The pointer tracks the centre of the lifted tile. Snap its top-left
// corner on both axes against the original grid throughout the gesture.
export function phoneDrop(base: HomeTile[], step: number, from: HomeTile, x: number, y: number) {
    const moved = bounds({
        ...from,
        x: Math.round((x - from.w / 2) / phoneTileWidth) * phoneTileWidth,
        y: Math.min(gridBottom(base), Math.round((y + gridGap / 2) / step - from.h / 2)),
    });
    if (moved.x === from.x && moved.y === from.y) return { tiles: base, swapped: undefined };
    return placeTile(base, moved);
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
