import { shallowReactive } from 'vue';
import type { MediaPlugin, MediaKind } from './types';

// The browser tracks live registrations only. Servers must use the selected
// package catalog and never infer authorization from this map.
const bindings = shallowReactive(new Map<string, MediaPlugin>());

export function bindMedia(plugin: MediaPlugin) {
    const name = plugin.tool.name;
    if (bindings.has(name)) throw new Error('Duplicate provider tool name.');
    bindings.set(name, plugin);
    return () => {
        if (bindings.get(name) === plugin) bindings.delete(name);
    };
}
export const registeredMedia = () => [...bindings.values()];
export const mediaKindForTool = (name?: string) => name ? bindings.get(name)?.kind : undefined;
export const mediaPlugin = (kind: MediaKind) => registeredMedia().find(binding => binding.kind === kind);
