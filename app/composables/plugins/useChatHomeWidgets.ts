import { computed, markRaw, shallowReactive, type Component } from 'vue';
import { useRuntimeConfig } from '#imports';
import type { PluginChatHomeWidgetDefinition } from '@or3/plugin-sdk';
import { getActiveWorkspaceId } from '~/db/client';
import { clientSources, clientSourcesReadyWorkspaceId } from './portable-client-sources';
import { trustedV2ReadyWorkspaceId } from './trusted-v2-manager';

interface TrustedWidget {
    readonly definition: PluginChatHomeWidgetDefinition;
    readonly pluginId: string;
    readonly pluginName: string;
    /** Left out for a widget that belongs to OR3 itself, which every workspace has. */
    readonly workspaceId?: string;
    /** Whether this person has any use for it. A shared layout may hold it for others, and then it takes no room here. */
    readonly available?: () => boolean;
}

const trustedWidgets = shallowReactive(new Map<string, TrustedWidget>());

/** Adds a trusted plugin's Vue widget to the start screen catalog until disposed. */
export function registerTrustedChatHomeWidget(widget: TrustedWidget): () => void {
    const key = widget.pluginId + '\n' + widget.definition.id;
    if (trustedWidgets.has(key)) throw new Error(`Chat home widget "${widget.definition.id}" is already registered`);
    const entry = { ...widget, definition: { ...widget.definition, component: markRaw(widget.definition.component as object) as Component } };
    trustedWidgets.set(key, entry);
    return () => {
        if (trustedWidgets.get(key) === entry) trustedWidgets.delete(key);
    };
}

export function useChatHomeWidgetSourcesReady() {
    const config = useRuntimeConfig();
    return computed(() => {
        if (config.public.ssrAuthEnabled !== true || config.public.admin.pluginRuntimeLoaderEnabled === false) return true;
        const workspaceId = getActiveWorkspaceId() ?? 'local';
        const trusted = trustedV2ReadyWorkspaceId();
        return clientSourcesReadyWorkspaceId.value === workspaceId && (trusted === undefined || trusted === workspaceId);
    });
}

/** Portable widgets from the workspace's verified runtime manifest, plus registered trusted widgets. */
export function useChatHomeWidgets() {
    return computed(() => {
        const workspaceId = getActiveWorkspaceId() ?? 'local';
        const portable = Array.from(clientSources.values()).flatMap(({ descriptor, workspaceId: sourceWorkspace }) => {
            if (sourceWorkspace !== workspaceId || !descriptor.effectiveGrants.includes('ui.pane.register')) return [];
            return (descriptor.chatHomeWidgets ?? []).map((widget) => ({
                ...widget,
                pluginId: descriptor.id,
                pluginName: descriptor.name,
                component: undefined,
                available: true,
            }));
        });
        const trusted = Array.from(trustedWidgets.values()).flatMap(({ definition, pluginId, pluginName, workspaceId: owner, available }) =>
            (owner ?? workspaceId) === workspaceId ? [{
                id: definition.id,
                label: definition.label,
                icon: definition.icon,
                preferredColumns: definition.preferredColumns ?? 1,
                settings: definition.settings,
                pluginId,
                pluginName,
                component: definition.component,
                available: available?.() ?? true,
            }] : []);
        return [...portable, ...trusted];
    });
}

/** The owner's saved choices that the widget still declares. */
export function chatHomeWidgetSettings(
    declared: PluginChatHomeWidgetDefinition['settings'],
    chosen: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
    return Object.fromEntries((declared ?? []).flatMap((field) => {
        const value = chosen?.[field.id];
        return value !== undefined && field.choices.some((choice) => choice.value === value) ? [[field.id, value]] : [];
    }));
}
