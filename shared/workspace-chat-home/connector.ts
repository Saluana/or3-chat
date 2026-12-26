import { z } from 'zod';
import { connectorPermission, isConnectorRead, type CloudConnectorAction } from '../chat/cloud-connectors';
import { bindingPath, projections, type BindingValues } from './source';

// Only fixed JSON arguments are shared with the layout. Credentials and
// personal grants must never be serialized into the widget or chat.
export const connectorDesign = z.strictObject({
    id: z.uuid(),
    tool: z.string().regex(/^[\w.-]{1,128}$/),
    args: z.record(z.string(), z.unknown()).refine(args => {
        const json = JSON.stringify(args);
        return json.length <= 4096 && !/"(?:__proto__|prototype|constructor|authorization|password|secret|(?:access[_-]?|refresh[_-]?)?token|api[_-]?key)"\s*:/i.test(json);
    }, 'Use short, public arguments without credentials.'),
    refreshMinutes: z.number().int().min(1).max(1440).optional(),
    limit: z.number().int().min(1).max(8).optional(),
    itemsPath: bindingPath.optional(),
});
export const widgetConnector = connectorDesign.extend({
    bindings: projections.refine(items => items.every(item => !item.image && !item.link)),
});
export type WidgetConnector = z.infer<typeof widgetConnector>;

export function widgetReadAllowed(entry: Parameters<typeof connectorPermission>[0], action: CloudConnectorAction) {
    return action.readOnly === true && !action.upload && !action.calendar && isConnectorRead(action)
        && connectorPermission(entry, action) === 'auto';
}

// Project only explicitly bound scalar fields. Never forward raw MCP content,
// resource links or embedded files into the widget or the model.
export function connectorValues(spec: WidgetConnector, reply: Record<string, unknown>,
    guard: (value: unknown) => void): BindingValues {
    if (reply.isError) throw Error('Connector read failed');
    let data = reply.structuredContent;
    if (data == null) {
        const text: unknown = Array.isArray(reply.content) && reply.content.find(b => b?.type === 'text')?.text;
        if (typeof text !== 'string' || text.length > 524288) throw Error('Expected a JSON result');
        try { data = JSON.parse(text); } catch { data = { text }; }
    }
    // JSON text can hide credentials in Unicode escapes. Check before
    // truncation as well as after projection.
    guard(data);
    const values = projectPrivateValues(spec, data);
    guard(values);
    return values;
}

export function projectPrivateValues(spec: Pick<WidgetConnector, 'itemsPath' | 'limit' | 'bindings'>, data: unknown): BindingValues {
    const read = (obj: unknown, path?: string) => {
        if (path && path !== '$') for (const part of path.split('.')) {
            if (!obj || typeof obj !== 'object' || !Object.hasOwn(obj, part)) return;
            obj = (obj as Record<string, unknown>)[part];
        }
        return obj;
    };
    const root = read(data, spec.itemsPath);
    const values: BindingValues = {};
    for (const { repeat, path } of spec.bindings) {
        const list = repeat ? read(root, repeat) : [root];
        values[(repeat ?? '') + ':' + path] = (Array.isArray(list) ? list.slice(0, spec.limit ?? 4) : []).map(item => {
            const value = read(item, path);
            if (typeof value === 'string') return value.slice(0, 512);
            return typeof value === 'number' || typeof value === 'boolean' ? value : null;
        });
    }
    if (new TextEncoder().encode(JSON.stringify(values)).length > 65536) throw Error('Widget result too large');
    return values;
}
