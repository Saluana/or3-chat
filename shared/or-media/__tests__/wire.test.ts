import { expect, it } from 'vitest';
import { legacyFeatures, mediaFeatures, readMediaContribution } from '../contribution';
import { fixtures } from './fixtures';

it.each(fixtures)('admits only reviewed, typed $kind operations', plugin => {
    const definition = {
        operation: 'openrouter.' + plugin.kind, label: plugin.label, icon: plugin.icon,
        defaultModel: plugin.defaultModel, actions: plugin.actions,
        function: structuredClone(plugin.tool), execute: (args: unknown) => args,
    };
    const contribution = { kind: 'chat.tool.client', id: plugin.tool.name, definition };
    const features = [mediaFeatures[plugin.kind]];
    const read = (override = {}) => readMediaContribution({
        ...contribution, definition: { ...definition, ...override },
    }, features, () => true);
    expect(() => readMediaContribution(contribution, [...features, legacyFeatures[plugin.kind]], () => true)).toThrow();
    expect(() => readMediaContribution(contribution, [legacyFeatures[plugin.kind]], () => true)).toThrow();
    expect(read().plugin.tool).toEqual(plugin.tool);
    expect(() => readMediaContribution(contribution, [], () => true)).toThrow();
    expect(() => readMediaContribution(contribution, features, g => g !== 'ai.provider')).toThrow();
    expect(() => read({ endpoint: 'https://example.org' })).toThrow();
    expect(() => read({ actions: [{ target: 'unknown' }] })).toThrow();
    expect(() => read({ function: { ...plugin.tool, name: 'different' } })).toThrow();
    expect(() => readMediaContribution({ ...contribution, id: 'search_media_models', definition: {
        ...definition, function: { ...plugin.tool, name: 'search_media_models' },
    } }, features, () => true)).toThrow();
    const { properties } = definition.function.parameters;
    if (!properties) throw new Error('Expected the media tool fixture to define properties');
    properties.prompt = { type: 'string', pattern: '.*' };
    expect(() => read()).toThrow();
});
