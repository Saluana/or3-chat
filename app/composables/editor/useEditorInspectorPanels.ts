import type { Component } from 'vue';
import { createSelectedRegistry } from '~/utils/plugins/selected-registry';
import type { PluginGatePolicy } from '~~/shared/plugins/access-policy';

export interface EditorInspectorPanel {
    id: string;
    label: string;
    icon?: string;
    component: Component;
    order?: number;
    pluginId?: string;
    access?: PluginGatePolicy;
}

const registry = createSelectedRegistry<EditorInspectorPanel>(
    'editor-inspector-panels', '__or3EditorInspectorPanelsRegistry',
);

export function registerEditorInspectorPanel(panel: EditorInspectorPanel) {
    return registry.register(panel);
}

export function unregisterEditorInspectorPanel(id: string) {
    registry.unregister(id);
}

export function useEditorInspectorPanels() {
    return registry.useAllowedItems();
}
