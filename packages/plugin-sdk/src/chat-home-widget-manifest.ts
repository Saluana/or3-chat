import { validateRenderPayload } from './ui-validation';
import { PLUGIN_ICON_NAME_PATTERN } from './manifest';

const ID = /^[a-z][a-z0-9_-]{0,63}$/;
const STATIC_LEAVES = new Set(['text', 'heading', 'badge', 'divider', 'table', 'list', 'progress']);
const STATIC_CONTAINERS = new Set(['stack', 'box', 'columns', 'column']);

export function validStaticChatHomeWidgetNodes(nodes: unknown, depth = 0): boolean {
    return depth < 12 && Array.isArray(nodes) && nodes.length <= 50 && nodes.every((node) =>
        record(node) && typeof node.type === 'string' &&
        (STATIC_LEAVES.has(node.type) ||
            (STATIC_CONTAINERS.has(node.type) && validStaticChatHomeWidgetNodes(node.children, depth + 1))),
    );
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, length: number): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= length;
}

function id(value: unknown): value is string {
    return typeof value === 'string' && ID.test(value);
}

function unique(values: readonly unknown[], key: string): boolean {
    return new Set(values.map((value) => record(value) ? value[key] : undefined)).size === values.length;
}

function validSettings(settings: unknown): boolean {
    return settings === undefined || (
        Array.isArray(settings) && settings.length <= 5 && unique(settings, 'id') &&
        settings.every((setting) => record(setting) && Object.keys(setting).every(key => ['id', 'label', 'choices'].includes(key)) && id(setting.id) &&
            !Object.hasOwn(Object.prototype, setting.id) && setting.id !== 'prototype' && text(setting.label, 100) &&
            Array.isArray(setting.choices) && setting.choices.length > 0 &&
            setting.choices.length <= 12 && unique(setting.choices, 'value') &&
            setting.choices.every((choice) => record(choice) && Object.keys(choice).every(key => key === 'value' || key === 'label') && id(choice.value) && text(choice.label, 100)))
    );
}

/** A trusted-host widget follows the manifest rules, with a Vue component instead of a preview. */
export function validTrustedChatHomeWidget(widget: unknown): boolean {
    return record(widget) && id(widget.id) && text(widget.label, 100) &&
        text(widget.icon, 80) && PLUGIN_ICON_NAME_PATTERN.test(widget.icon) &&
        (widget.preferredColumns === undefined || widget.preferredColumns === 1 || widget.preferredColumns === 2) &&
        (typeof widget.component === 'function' || record(widget.component)) &&
        validSettings(widget.settings);
}

export function validChatHomeWidgetManifest(manifest: {
    chatHomeWidgets?: unknown;
    trust?: unknown;
    requestedGrants?: unknown;
}): boolean {
    const widgets = manifest.chatHomeWidgets;
    if (widgets === undefined) return true;
    if (
        manifest.trust !== 'isolated-client' ||
        !Array.isArray(manifest.requestedGrants) ||
        !manifest.requestedGrants.includes('ui.pane.register') ||
        !Array.isArray(widgets) || widgets.length > 16 ||
        !unique(widgets, 'id') || JSON.stringify(widgets).length > 65536
    ) return false;
    return widgets.every((widget) => {
        if (
            !record(widget) || !id(widget.id) || !text(widget.label, 100) ||
            Object.keys(widget).some(key => !['id', 'label', 'icon', 'preferredColumns', 'kind', 'preview', 'settings'].includes(key)) ||
            !text(widget.icon, 80) || !PLUGIN_ICON_NAME_PATTERN.test(widget.icon) ||
            (widget.preferredColumns !== 1 && widget.preferredColumns !== 2) ||
            (widget.kind !== 'view' && widget.kind !== 'action') ||
            !record(widget.preview) || !validStaticChatHomeWidgetNodes(widget.preview.nodes) ||
            !validateRenderPayload(widget.preview).ok ||
            (widget.preview.title !== undefined && !text(widget.preview.title, 100)) ||
            Object.keys(widget.preview).some((key) => key !== 'title' && key !== 'nodes')
        ) return false;
        return validSettings(widget.settings);
    });
}
