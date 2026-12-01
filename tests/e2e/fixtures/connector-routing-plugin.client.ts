import { defineNuxtPlugin } from '#app';
import { useToolRegistry } from '~/utils/chat/tool-registry';

/** A client plugin installed only in the disposable Cloud routing harness. */
export default defineNuxtPlugin(() => {
    const handle = useToolRegistry().registerTool({
        type: 'function',
        function: {
            name: 'fixture_plugin_calculate',
            description: 'Multiply two numbers',
            parameters: {
                type: 'object',
                properties: { a: { type: 'number' }, b: { type: 'number' } },
                required: ['a', 'b'],
                additionalProperties: false,
            },
        },
        ui: { label: 'Fixture calculator', category: 'Routing fixture' },
    }, (args) => String(Number(args.a) * Number(args.b)), {
        runtime: 'client',
        ownerPluginId: 'routing-fixture',
    });
    if (import.meta.hot) import.meta.hot.dispose(() => handle.dispose());
});
