import { z } from 'zod';

// Only literal public URLs. Never interpolate user settings, memory or chat text.
export function publicWidgetUrl(input: string): string | undefined {
    if (input.length > 1024 || /[\s\\{}#\u0000-\u001f\u007f]/u.test(input)) return;
    try {
        const url = new URL(input);
        if (url.protocol !== 'https:' || url.port || url.username || url.password ||
            !/^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/.test(url.hostname) ||
            /\.(local|internal|localhost|home|lan|invalid|test)$/.test(url.hostname)) return;
        for (const key of url.searchParams.keys()) {
            // Match credential names and compound keys, not words like
            // "author" or "keyword". URLSearchParams has already decoded them.
            const name = key.replace(/([a-z])([A-Z])/g, '$1_$2');
            if (/(?:^|[^a-z0-9])(?:token|secret|key|sig|signature|password|passwd|auth|authorization|credentials?|(?:api|access|private|secret|public)key|(?:api|access|refresh|auth|id|bearer)token|clientsecret)(?:$|[^a-z0-9])/i.test(name)) return;
        }
        return url.href;
    } catch { return; }
}

const path = z.string().max(100).regex(/^[\w-]+(?:\.[\w-]+){0,9}$/);
export const bindingPath = z.string().max(100).regex(/^(?:\$|[\w-]+(?:\.[\w-]+){0,9})$/)
    .refine(value => !value.split('.').some(part => ['__proto__', 'prototype', 'constructor'].includes(part)));
export const projections = z.array(z.strictObject({
    path: bindingPath, repeat: bindingPath.optional(),
})).min(1).max(32).refine(value => JSON.stringify(value).length <= 2048, 'Use shorter or fewer binding paths.');
export type BindingValues = Record<string, (string | number | boolean | null)[]>;
export type WidgetPayload = { rows: WidgetRow[]; values?: BindingValues };

export const designSource = z.strictObject({
    url: z.string().max(1024).refine(value => publicWidgetUrl(value) === value,
        'Use a canonical public HTTPS URL without credentials, fragments or custom ports.'),
    format: z.enum(['feed', 'json']),
    limit: z.number().int().min(1).max(8).optional(),
    itemsPath: path.optional(),
    titlePath: path.optional(),
    detailPath: path.optional(),
    linkPath: path.optional(),
}).refine(s => s.format === 'json' || !(s.itemsPath || s.titlePath || s.detailPath || s.linkPath),
    'Only JSON sources use paths.');
// Projection is derived from the validated markup, never supplied by the model.
export const widgetSource = designSource.safeExtend({ bindings: projections.optional() });
export type WidgetSource = z.infer<typeof widgetSource>;
export type WidgetRow = { title: string; detail?: string; link?: string };
