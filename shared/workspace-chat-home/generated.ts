import { toolDesign, widgetTools } from './tools';
import { connectorDesign, widgetConnector } from './connector';
import { designSource, widgetSource } from './source';
import { z } from 'zod';

export const widgetHtml = z.string().trim().min(1).max(65536)
    .refine(html => new TextEncoder().encode(html).length <= 65536, 'Widget exceeds 64 KiB');
export const widgetKey = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .refine(key => !Object.hasOwn(Object.prototype, key) && key !== 'prototype');
const field = z.strictObject({
    key: widgetKey,
    label: z.string().trim().min(1).max(50),
    type: z.enum(['text', 'date', 'color', 'number']),
    value: z.string().max(250),
}).refine(({ type, value }) => {
    switch (type) {
        case 'date': return z.iso.date().safeParse(value).success;
        case 'color': return /^#[a-f0-9]{6}$/i.test(value);
        case 'number': return value.trim() !== '' && Number.isFinite(Number(value));
        default: return true;
    }
}, 'Check the widget setting value');
export const widgetFields = {
    tools: widgetTools.optional(),
    source: widgetSource.optional(),
    connector: widgetConnector.optional(),
    title: z.string().trim().min(1).max(80),
    fields: z.array(field).max(8).refine(items => new Set(items.map(item => item.key)).size === items.length),
    action: z.strictObject({
        label: z.string().trim().min(1).max(60),
        prompt: z.string().trim().min(1).max(1000),
    }).optional(),
};
export const widgetDesign = z.strictObject({ ...widgetFields, tools: toolDesign.optional(), connector: connectorDesign.optional(), source: designSource.optional(), html: widgetHtml });
export const generatedBlock = z.strictObject({
    kind: z.literal('generated'), id: z.uuid(), assetId: z.uuid(), ...widgetFields,
}).refine(block => !(block.tools && (block.connector || block.source || block.action)), 'Keep tool widgets separate from other sources and chat actions.')
    .refine(block => !(block.connector && (block.source || block.action)), 'Keep connector data separate from external sources and chat actions.');
export type GeneratedBlock = z.infer<typeof generatedBlock>;
export const widgetPreview = z.strictObject({
    workspaceId: z.string().min(1), revision: z.number().int().nonnegative(),
    replace: z.boolean(), block: generatedBlock, status: z.string().max(120).optional(),
});

export function widgetPrompt(block: GeneratedBlock) {
    return block.action?.prompt.replace(/\{\{([a-z0-9_-]+)\}\}/g, (match, key) =>
        block.fields.find(field => field.key === key)?.value ?? match);
}
