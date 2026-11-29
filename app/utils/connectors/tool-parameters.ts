import type { JsonSchemaObject } from '~~/shared/chat/tool-schema';
import { asConnectorRecord } from './mcp-client';

const draft2020 = 'https://json-schema.org/draft/2020-12/schema';
const draft2020Scalar = new Set([
    'type', 'title', 'description', '$comment', 'default', 'examples',
    'readOnly', 'writeOnly', 'enum', 'const', 'format', 'required',
    'minLength', 'maxLength', 'pattern', 'minimum', 'maximum',
    'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
    'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties',
]);

/** Only lower the common subset whose validation is identical in draft-07.
 * Unsupported keywords fail closed rather than dropping a remote tool constraint. */
export function connectorToolParameters(value: unknown): JsonSchemaObject | undefined {
    const schema = asConnectorRecord(value);
    if (schema?.type !== 'object') return;
    const dialect = schema.$schema;
    if (dialect !== draft2020 && dialect !== draft2020 + '#') return schema as JsonSchemaObject;
    const parameters = { ...schema };
    delete parameters.$schema;

    let nodes = 0;
    function compatible(data: unknown, depth: number): boolean {
        if (++nodes > 512 || depth > 32) return false;
        if (typeof data === 'boolean') return true;
        const entry = asConnectorRecord(data);
        if (!entry) return false;
        return Object.entries(entry).every(([key, child]) => {
            if (key === 'properties') {
                const properties = asConnectorRecord(child);
                return !!properties && Object.values(properties).every(property => compatible(property, depth + 1));
            }
            if (key === 'items' || key === 'additionalProperties') return compatible(child, depth + 1);
            if (draft2020Scalar.has(key)) return true;
            // In particular: no references, tuple schemas, or evaluation-dependent constraints.
            return false;
        });
    }
    if (!compatible(parameters, 0)) return;
    return parameters as JsonSchemaObject;
}
