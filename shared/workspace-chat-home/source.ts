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
    path: bindingPath, repeat: bindingPath.optional(), image: z.literal(true).optional(), link: z.literal(true).optional(),
})).min(1).max(32).refine(value => JSON.stringify(value).length <= 2048, 'Use shorter or fewer binding paths.');
export type BindingValues = Record<string, (string | number | boolean | null)[]>;
export type WidgetPayload = { rows: WidgetRow[]; values?: BindingValues };

export const designSource = z.strictObject({
    url: z.string().max(1024).refine(value => publicWidgetUrl(value) === value,
        'Use a canonical public HTTPS URL without credentials, fragments or custom ports.'),
    format: z.enum(['feed', 'json']),
    refreshMinutes: z.number().int().min(1).max(1440).optional(),
    imageHost: z.string().max(253).refine(host => /^[a-z0-9.-]+$/.test(host) &&
        publicWidgetUrl('https://' + host + '/') === 'https://' + host + '/', 'Use one public image hostname.').describe(
            'Required for img data-src. Hostname of the PNG or JPEG returned by the bound API field, without https:// or path.'
        ).optional(),
    parameter: z.strictObject({
        label: z.string().trim().min(1).max(36),
        key: z.union([z.literal('$last'), z.string().regex(/^[a-zA-Z][\w-]{0,39}$/)]),
        options: z.array(z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N} _.-]+$/u)
            .refine(v => !/^\.+$/.test(v))).min(2).max(24),
    }).optional(),
    alert: z.strictObject({
        path: bindingPath, when: z.enum(['change', 'above', 'below']), value: z.number().optional(),
    }).refine(a => a.when === 'change' || a.value !== undefined, 'Supply an alert threshold.').optional(),
    limit: z.number().int().min(1).max(8).optional(),
    itemsPath: path.optional(),
    titlePath: path.optional(),
    detailPath: path.optional(),
    linkPath: path.optional(),
}).refine(s => s.format === 'json' || !(s.itemsPath || s.titlePath || s.detailPath || s.linkPath),
    'Only JSON sources use paths.').refine(s =>
        !s.parameter || s.parameter.options.every((_, i) => !!sourceAddress(s, i)),
        'Check parameter values, key and URL length.');

export function sourceAddress(source: { url: string; parameter?: { key: string; options: string[] } }, index = 0) {
    if (!publicWidgetUrl(source.url)) return;
    const param = source.parameter;
    if (!param) return index === 0 ? source.url : undefined;
    const value = param.options[index];
    if (!value) return;
    const url = new URL(source.url);
    if (param.key === '$last') {
        if (!/[^/]/.test(url.pathname)) return;
        url.pathname = url.pathname.replace(/[^/]+(?=\/?$)/, () => encodeURIComponent(value));
    } else url.searchParams.set(param.key, value);
    return publicWidgetUrl(url.href);
}
// Projection is derived from the validated markup, never supplied by the model.
export const widgetSource = designSource.safeExtend({ bindings: projections.optional() });
export type WidgetSource = z.infer<typeof widgetSource>;
export type WidgetRow = { title: string; detail?: string; link?: string };
