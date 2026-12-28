import { SINGLE_AGENT_WIDGET } from '../agents/home-widget';
import { generatedBlock } from './generated';
import { z } from 'zod';
import { EMPTY_CHAT_ACTION_IDS } from '../../app/theme/_shared/chat-empty-state';

export const workspaceHomeMaxBytes = 64 * 1024;
export const workspaceHomeMaxRows = 12;
export const workspaceHomeMaxBlocks = 32;

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i);
const pluginId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);
const widgetId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const color = z.string().regex(/^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i);
const columns = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
const asset = z.strictObject({ assetId: z.uuid() });
const copyFields = { id, text: z.string().max(2000).optional(), color: color.optional() };
const settingKey = widgetId.refine(
    (key) => !Object.hasOwn(Object.prototype, key) && key !== 'prototype',
    'Use a display setting ID',
);

const block = z.discriminatedUnion('kind', [
    generatedBlock,
    z.strictObject({ kind: z.literal('heading'), ...copyFields }),
    z.strictObject({ kind: z.literal('text'), ...copyFields }),
    z.strictObject({
        id,
        kind: z.literal('artwork'),
        image: asset.nullable().optional(),
        alt: z.string().max(250).optional(),
        themeSlot: z.enum(['hero', 'accent']).optional(),
    }),
    z.strictObject({
        id,
        kind: z.literal('action'),
        actionId: z.enum(EMPTY_CHAT_ACTION_IDS),
        iconImage: asset.optional(),
        label: z.string().max(120).optional(),
        description: z.string().max(300).optional(),
        icon: z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,127}$/i).optional(),
    }),
    z.strictObject({
        id,
        kind: z.literal('widget'),
        pluginId,
        widgetId,
        settings: z.record(settingKey, widgetId)
            .refine((entries) => Object.keys(entries).length <= 5, 'Use at most five display settings')
            .optional(),
    }).refine(block => block.pluginId !== SINGLE_AGENT_WIDGET.pluginId ||
        block.widgetId !== SINGLE_AGENT_WIDGET.id || block.settings === undefined,
        'Choose a single agent on your own device'),
]);
const cell = z.strictObject({ id, span: columns, blocks: z.array(block).max(workspaceHomeMaxBlocks) });
/** Optional row look. Omitted fields follow the theme. */
const rowStyle = z.strictObject({
    surface: z.enum(['none', 'frosted', 'solid', 'tinted']).optional(),
    align: z.enum(['center', 'end']).optional(),
    spacing: z.enum(['compact', 'roomy']).optional(),
});
const row = z.strictObject({ id, columns, style: rowStyle.optional(), cells: z.array(cell).max(workspaceHomeMaxBlocks + 4) });
const backdrop = z.strictObject({
    light: asset.nullable().optional(),
    dark: asset.nullable().optional(),
    color: color.optional(),
    opacity: z.number().min(0).max(1).optional(),
});

// Placement is separate from block content. Old homes stay readable, and
// pinning a new design can append a block without rewriting the grid.
export const homeGridColumns = 12;
export const homeGridMinWidth = 3;
export const phoneTileWidth = homeGridColumns / 3;
export const homeGridMaxHeight = 24;
const tile = z.strictObject({
    id, x: z.number().int().min(0).max(homeGridColumns - 1),
    y: z.number().int().min(0).max(1024),
    w: z.number().int().min(homeGridMinWidth).max(homeGridColumns),
    h: z.number().int().min(1).max(homeGridMaxHeight),
    fixed: z.literal(true).optional(),
    style: rowStyle.optional(),
});
export type HomeTile = z.infer<typeof tile>;

export const WorkspaceHomeLayoutSchema = z.strictObject({
    version: z.literal(1),
    backdrop: backdrop.nullable().optional(),
    grid: z.array(tile).max(workspaceHomeMaxBlocks).optional(),
    compactColumns: z.literal(3).optional(),
    compactGrid: z.array(tile).max(workspaceHomeMaxBlocks).optional(),
    rows: z.array(row).max(workspaceHomeMaxRows),
}).superRefine((layout, context) => {
    const generated = generatedAssetIds(layout);
    const checkImage = (image?: { assetId: string } | null) => {
        if (image && generated.has(image.assetId)) context.addIssue({ code: 'custom', message: 'Widget assets cannot be artwork' });
    };
    checkImage(layout.backdrop?.light);
    checkImage(layout.backdrop?.dark);
    const ids = new Set<string>();
    const checkId = (value: string, path: (string | number)[]) => {
        if (ids.has(value)) {
            context.addIssue({ code: 'custom', path, message: 'Layout IDs must be unique' });
        }
        ids.add(value);
    };
    const blockIds = new Set<string>();
    let blockCount = 0;
    for (const [rowIndex, row] of layout.rows.entries()) {
        const rowPath = ['rows', rowIndex];
        checkId(row.id, [...rowPath, 'id']);
        for (const [cellIndex, cell] of row.cells.entries()) {
            const cellPath = [...rowPath, 'cells', cellIndex];
            checkId(cell.id, [...cellPath, 'id']);
            if (cell.span > row.columns) {
                context.addIssue({ code: 'custom', path: [...cellPath, 'span'], message: 'Cell span exceeds row columns' });
            }
            blockCount += cell.blocks.length;
            cell.blocks.forEach((block, blockIndex) => {
                if (block.kind === 'action') checkImage(block.iconImage);
                if (block.kind === 'artwork') checkImage(block.image);
                blockIds.add(block.id);
                checkId(block.id, [...cellPath, 'blocks', blockIndex, 'id']);
            });
        }
    }
    for (const key of ['grid', 'compactGrid'] as const) {
        const available = new Set(blockIds);
        for (const [index, item] of (layout[key] ?? []).entries()) {
            const invalidPhone = key === 'compactGrid' && (layout.compactColumns === 3
                ? item.x % phoneTileWidth !== 0 || item.w % phoneTileWidth !== 0 : item.w < 6);
            if (!available.delete(item.id) || item.x + item.w > homeGridColumns || invalidPhone) {
                context.addIssue({ code: 'custom', path: [key, index], message: 'Invalid widget position' });
            }
        }
    }
    if (blockCount > workspaceHomeMaxBlocks) {
        context.addIssue({ code: 'custom', path: ['rows'], message: 'Use at most 32 blocks' });
    }
    if (new TextEncoder().encode(JSON.stringify(layout)).length > workspaceHomeMaxBytes) {
        context.addIssue({ code: 'custom', message: 'The workspace home exceeds 64 KiB' });
    }
});

export type WorkspaceHomeLayout = z.infer<typeof WorkspaceHomeLayoutSchema>;
export type WorkspaceHomeRow = z.infer<typeof row>;
export type WorkspaceHomeCell = z.infer<typeof cell>;
export type WorkspaceHomeBlock = z.infer<typeof block>;
export type WorkspaceHomeColumns = z.infer<typeof columns>;
export type WorkspaceHomeRowStyle = z.infer<typeof rowStyle>;

export function workspaceHomeAssetIds(layout: WorkspaceHomeLayout): string[] {
    const ids = new Set<string>();
    const { light, dark } = layout.backdrop ?? {};
    if (light) ids.add(light.assetId);
    if (dark) ids.add(dark.assetId);
    for (const row of layout.rows) {
        for (const cell of row.cells) {
            for (const block of cell.blocks) {
                if (block.kind === 'action' && block.iconImage) ids.add(block.iconImage.assetId);
                if (block.kind === 'artwork' && block.image) ids.add(block.image.assetId);
                if (block.kind === 'generated') ids.add(block.assetId);
            }
        }
    }
    return [...ids];
}

export function workspaceHomeAssetPath(assetId: string): string {
    return `/api/workspaces/home-media/${encodeURIComponent(assetId)}`;
}

export function generatedAssetIds(layout: WorkspaceHomeLayout | null) {
    const ids = new Set<string>();
    for (const row of layout?.rows ?? []) for (const cell of row.cells) for (const block of cell.blocks) {
        if (block.kind === 'generated') ids.add(block.assetId);
    }
    return ids;
}
