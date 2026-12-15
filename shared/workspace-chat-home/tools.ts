import { z } from 'zod';
import { connectorDesign, widgetConnector } from './connector';
import { bindingPath } from './source';

// Host registration metadata only. Never take the mode or output allowlist
// from a generated design. "tasks[].id" names a field in a repeated row.
export const widgetToolPolicy = z.discriminatedUnion('mode', [
    z.strictObject({
        mode: z.literal('read'),
        outputSchema: z.record(z.string().max(110).refine(key => {
            const parts = key.split('[]');
            return parts.length === 1 ? bindingPath.safeParse(key).success :
                parts.length === 2 && bindingPath.safeParse(parts[0]).success &&
                (!parts[1] || (parts[1].startsWith('.') && bindingPath.safeParse(parts[1].slice(1)).success));
        }), z.enum(['string', 'number', 'boolean'])).refine(map =>
            Object.keys(map).length > 0 && Object.keys(map).length <= 64),
    }),
    z.strictObject({ mode: z.literal('interactive') }),
    z.strictObject({ mode: z.literal('confirm') }),
]);
export type WidgetToolPolicy = z.infer<typeof widgetToolPolicy>;

export const widgetCall = connectorDesign.pick({ tool: true, args: true }).extend({
    pluginId: z.string().min(1).max(128).optional(),
});
const read = widgetCall.extend({
    limit: connectorDesign.shape.limit,
    refreshMinutes: connectorDesign.shape.refreshMinutes,
});
const row = z.strictObject({
    repeat: bindingPath, path: bindingPath, label: bindingPath,
    argument: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/).refine(name =>
        !Object.hasOwn(Object.prototype, name) && name !== 'prototype'),
});
const action = widgetCall.extend({ row: row.optional() });

type ReadCall = z.infer<typeof read>;
function validTools({ read, actions }: { read?: ReadCall; actions?: z.infer<typeof action>[] }) {
    return !!(read || actions?.length) && !actions?.some(a => a.row &&
        (!read?.pluginId || read.pluginId !== a.pluginId || Object.hasOwn(a.args, a.row.argument)));
}
export const toolDesign = z.strictObject({
    read: read.optional(), actions: z.array(action).min(1).max(4).optional(),
}).refine(validTools, 'Specify a read or actions. Row actions require the same plugin and a free argument.');
export const widgetTools = toolDesign.safeExtend({
    read: read.extend({ bindings: widgetConnector.shape.bindings }).optional(),
});
export type WidgetTools = z.infer<typeof widgetTools>;
export type WidgetCall = z.infer<typeof widgetCall>;
