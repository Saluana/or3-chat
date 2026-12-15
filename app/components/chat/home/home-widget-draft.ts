import { draftWidgetHtml } from './widget-library';
import { appendHomeBlock, pruneGrid } from '~~/shared/workspace-chat-home/grid';
import { WorkspaceHomeLayoutSchema, type WorkspaceHomeBlock, type WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';

// Work on a copy so declining a replacement or hitting a layout limit leaves
// the local draft, its revision and its undo history intact.
export function reconcileHomeWidgets(draft: WorkspaceHomeLayout, published: WorkspaceHomeLayout | null, uploads: Record<string, string> = {}) {
    const next = WorkspaceHomeLayoutSchema.parse(draft);
    const remaining = new Map(published?.rows.flatMap(row => row.cells.flatMap(cell =>
        cell.blocks.filter(block => block.kind === 'generated').map(block => [block.id, block] as const))));
    // A local duplicate has a new block id but still uses a live asset.
    const liveAssets = new Set(Array.from(remaining.values(), block => block.assetId));
    const retired: string[] = [];
    const settings: string[] = [];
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
                if (JSON.stringify(current.fields) !== JSON.stringify(block.fields)) settings.push(block.title);
                blocks.push(block);
            } else if (!current && (liveAssets.has(block.assetId) || draftWidgetHtml(uploads[block.assetId]))) {
                blocks.push(block);
            } else {
                retired.push(block.title);
                if (current) blocks.push(current);
            }
        }
        cell.blocks = blocks;
    }
    for (const block of remaining.values()) appendHomeBlock(next, block);
    pruneGrid(next);
    return { layout: WorkspaceHomeLayoutSchema.safeParse(next).data, retired, settings, added: remaining.size };
}

export function timerFields(html: string) {
    const template = document.createElement('template');
    template.innerHTML = html;
    return new Set(Array.from(template.content.querySelectorAll('button[data-timer][data-minutes]'),
        button => button.getAttribute('data-minutes')!));
}
