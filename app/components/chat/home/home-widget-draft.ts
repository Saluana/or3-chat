import { draftWidgetHtml } from './widget-library';
import { appendHomeBlock, pruneGrid } from '~~/shared/workspace-chat-home/grid';
import { WorkspaceHomeLayoutSchema, type WorkspaceHomeBlock, type WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';

// Work on a copy so declining a replacement or hitting a layout limit leaves
// the local draft, its revision and its undo history intact.
export function reconcileHomeWidgets(draft: WorkspaceHomeLayout, published: WorkspaceHomeLayout | null, uploads: Record<string, string> = {}, base?: WorkspaceHomeLayout | null) {
    const next = WorkspaceHomeLayoutSchema.parse(draft);
    const original = new Map(base?.rows.flatMap(row => row.cells.flatMap(cell =>
        cell.blocks.filter(block => block.kind === 'generated').map(block => [block.id, block] as const))));
    const remaining = new Map(published?.rows.flatMap(row => row.cells.flatMap(cell =>
        cell.blocks.filter(block => block.kind === 'generated').map(block => [block.id, block] as const))));
    // A local duplicate has a new block id but still uses a live asset.
    const liveAssets = new Set(Array.from(remaining.values(), block => block.assetId));
    const retired: string[] = [];
    const settings: string[] = [];
    const deleted: string[] = [];
    let updated = false;
    for (const row of next.rows) for (const cell of row.cells) {
        const blocks: WorkspaceHomeBlock[] = [];
        for (const block of cell.blocks) {
            if (block.kind !== 'generated') {
                blocks.push(block);
                continue;
            }
            const current = remaining.get(block.id);
            remaining.delete(block.id);
            if (current?.assetId === block.assetId) {
                const before = original.get(block.id);
                const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
                if (before && same(before, block) && !same(current, before)) {
                    blocks.push(current);
                    updated = true;
                } else {
                    if (!same(current, block) && !same(current, before)) settings.push(block.title);
                    blocks.push(block);
                }
            } else if (!current && !original.has(block.id) && (liveAssets.has(block.assetId) || draftWidgetHtml(uploads[block.assetId]))) {
                blocks.push(block);
            } else {
                retired.push(block.title);
                if (current) blocks.push(current);
            }
        }
        cell.blocks = blocks;
    }
    let added = 0;
    for (const block of remaining.values()) {
        const before = original.get(block.id);
        if (before) {
            if (JSON.stringify(before) !== JSON.stringify(block)) deleted.push(block.title);
            continue;
        }
        appendHomeBlock(next, block);
        added++;
    }
    pruneGrid(next);
    return { layout: WorkspaceHomeLayoutSchema.safeParse(next).data, retired, settings, added, deleted, updated };
}

export function timerFields(html: string) {
    const template = document.createElement('template');
    template.innerHTML = html;
    return new Set(Array.from(template.content.querySelectorAll('button[data-timer][data-minutes]'),
        button => button.getAttribute('data-minutes')!));
}
