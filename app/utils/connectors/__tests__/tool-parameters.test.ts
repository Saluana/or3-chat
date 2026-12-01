import { expect, it } from 'vitest';
import { validateToolArguments, validateToolDefinition } from '~~/shared/chat/tool-schema';
import { connectorToolParameters } from '../tool-parameters';

const dialect = 'https://json-schema.org/draft/2020-12/schema';
function definition(parameters: unknown) {
    return { type: 'function', function: { name: 'docs_lookup', description: 'Look up public documentation', parameters } };
}

it('keeps declared draft-2020-12 types and bounds for a read tool with common schema keywords', () => {
    const remote = {
        $schema: dialect, type: 'object', required: ['query', 'options'], additionalProperties: false,
        $defs: { query: { type: 'string', minLength: 2 } },
        properties: {
            query: { $ref: '#/$defs/query' },
            options: {
                type: 'object', required: ['tags'], additionalProperties: false,
                properties: { tags: { type: 'array', minItems: 1, items: { type: 'string', enum: ['guide', 'api'] } } },
            },
        },
    };
    const parameters = connectorToolParameters(remote);
    const result = validateToolDefinition(definition(parameters));
    expect(result.valid).toBe(true);
    if (!result.valid) throw new Error(result.error);
    expect(validateToolArguments('{"query":"Nuxt","options":{"tags":["api"]}}', result.value.function.parameters).valid).toBe(true);
    for (const invalid of [
        '{"query":"x","options":{"tags":["api"]}}',
        '{"query":"Nuxt","options":{"tags":[]}}',
        '{"query":"Nuxt","options":{"tags":["invalid"]}}',
        '{"query":"Nuxt","options":{"tags":["api"],"unexpected":true}}',
    ]) expect(validateToolArguments(invalid, result.value.function.parameters).valid).toBe(false);
    expect(remote.$schema).toBe(dialect);
});

it.each([
    { unevaluatedProperties: false },
    { properties: { query: { $ref: 'https://example.test/schema' } } },
    { properties: { terms: { type: 'array', prefixItems: [{ type: 'string' }] } } },
    { properties: { query: { $ref: '#/$defs/query', minLength: 2 } }, $defs: { query: { type: 'string' } } },
    { properties: { query: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'string' } } },
])('does not lower unsupported dialect features: %j', constraints => {
    expect(connectorToolParameters({ $schema: dialect, type: 'object', ...constraints })).toBeUndefined();
});

it('leaves existing draft-07 definitions and unsupported dialect rejection unchanged', () => {
    const supported = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' };
    expect(connectorToolParameters(supported)).toBe(supported);
    const unsupported = { $schema: 'https://json-schema.org/draft/2019-09/schema', type: 'object' };
    expect(validateToolDefinition(definition(connectorToolParameters(unsupported))).valid).toBe(false);
});
