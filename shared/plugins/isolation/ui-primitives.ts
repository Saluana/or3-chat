/**
 * @module shared/plugins/isolation/ui-primitives
 *
 * Purpose:
 * The declarative, sanitized UI surface a portable plugin may hand to the host
 * for rendering. Publisher code never renders into the host document: it returns
 * data, and the host renders it with host components.
 *
 * Behavior:
 * - A closed set of primitives: layout, text, sanitized markdown, links,
 *   form fields, tables/lists, progress, buttons and open-document/open-pane.
 * - Visual primitives (`or3-portable-visual-v1`): color and range fields,
 *   swatches, gradient and shadow previews. They carry only hex colors and
 *   bounded numbers; the host builds the CSS from those validated values.
 * - Validation rejects functions, component handles, unknown node types and
 *   oversized values with actionable codes.
 * - Markdown is rendered through a first-party sanitizer that escapes every
 *   publisher-provided character before emitting HTML.
 *
 * Constraints:
 * - No arbitrary Vue components, no editor extensions, no raw HTML pass-through.
 * - Every value length is bounded so a tree cannot flood the renderer.
 *
 * Non-Goals:
 * - Layout/theming (host components own presentation).
 * - RPC transport (see `host-rpc-broker`).
 */

import {
    portableFileOperation, parsePortableKeypad, parsePortablePane, type PortableFileOperation, type PortableBadge,
    type PortableItem as SdkItem, type PortableUiNode as SdkNode,
} from '@or3/plugin-sdk';

export type { PortableBadge } from '@or3/plugin-sdk';

export const PORTABLE_UI_MAX_TEXT_BYTES = 8 * 1024;
export const PORTABLE_UI_MAX_ITEMS = 200;
export const PORTABLE_UI_MAX_COLUMNS = 12;
export const PORTABLE_UI_MAX_OPTIONS = 100;
/** Inline status pills one row may carry. */
export const PORTABLE_UI_MAX_BADGES = 4;
/** Rows nested under one item (for example the steps of a task). */
export const PORTABLE_UI_MAX_ITEM_CHILDREN = 50;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

/** Visual primitives draw only these validated values; nothing else reaches CSS. */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
export const PORTABLE_UI_MAX_GRADIENT_STOPS = 8;
export const PORTABLE_UI_MAX_SHADOW_LAYERS = 4;
/** Pixel bound for shadow offsets, blur and spread. */
export const PORTABLE_UI_MAX_SHADOW_PX = 500;
const RANGE_LIMIT = 1_000_000;

/**
 * Closed presentation tokens. A plugin names an intent ("warning") or an accent
 * ("violet"); the host decides the concrete color from its own theme, so a
 * publisher can never inject arbitrary CSS.
 */
export const PORTABLE_UI_TONES = ['neutral', 'info', 'success', 'warning', 'danger'] as const;
export type PortableUiTone = (typeof PORTABLE_UI_TONES)[number];
export const PORTABLE_UI_TEXT_TONES = [
    'default',
    'muted',
    'success',
    'warning',
    'danger',
] as const;
export type PortableUiTextTone = (typeof PORTABLE_UI_TEXT_TONES)[number];
export const PORTABLE_UI_ACCENTS = [
    'slate',
    'blue',
    'violet',
    'pink',
    'green',
    'amber',
    'orange',
    'red',
] as const;
export type PortableUiAccent = (typeof PORTABLE_UI_ACCENTS)[number];

// The host accepts nested nodes as input and checks the allowed children of
// forms and column bands at runtime. The standalone SDK narrows form children
// for authors; the rest of each node's shape comes from the same contract.
export interface PortableItem extends Omit<SdkItem, 'children'> {
    readonly children?: readonly PortableUiNode[];
}

interface HostChildren {
    readonly children: readonly PortableUiNode[];
}

type HostContainer<T> = T extends { readonly children: readonly unknown[] }
    ? Omit<T, 'children'> & HostChildren
    : never;

export type PortableUiNode =
    | Exclude<SdkNode, SdkItem | { readonly children: readonly unknown[] }>
    | HostContainer<SdkNode>
    | PortableItem;

export type PortableUiValidation =
    | { readonly ok: true; readonly node: PortableUiNode }
    | { readonly ok: false; readonly code: 'ui-invalid-node'; readonly message: string };

class InvalidUiNode extends Error {}

function invalid(message: string): never {
    throw new InvalidUiNode(message);
}

function utf8Bytes(value: string): number {
    return new TextEncoder().encode(value).byteLength;
}

function boundedString(
    value: unknown,
    field: string,
    maxBytes = PORTABLE_UI_MAX_TEXT_BYTES
): string {
    if (typeof value !== 'string') invalid(`${field} must be a string`);
    if (utf8Bytes(value) > maxBytes) {
        invalid(`${field} exceeds ${maxBytes} bytes`);
    }
    return value;
}

function boundedId(value: unknown, field: string): string {
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
        invalid(`${field} must match ${String(ID_PATTERN)}`);
    }
    return value;
}

function optionalString(
    value: unknown,
    field: string,
    maxBytes = PORTABLE_UI_MAX_TEXT_BYTES
): string | undefined {
    if (value === undefined) return undefined;
    return boundedString(value, field, maxBytes);
}

function optionalToken<T extends string>(
    value: unknown,
    field: string,
    choices: readonly T[]
): T | undefined {
    if (value === undefined) return undefined;
    const match = choices.find((choice) => choice === value);
    if (match === undefined) invalid(`${field} must be one of ${choices.join('|')}`);
    return match;
}

function hexColor(value: unknown, field: string): string {
    if (typeof value !== 'string' || !HEX_COLOR.test(value)) {
        invalid(`${field} must be a 6-digit hex color such as #3366cc`);
    }
    return value.toLowerCase();
}

function boundedNumber(value: unknown, field: string, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        invalid(`${field} must be a number from ${min} to ${max}`);
    }
    return value;
}

function fieldChangeAction(value: unknown, field: string): string | undefined {
    if (value === undefined) return;
    const action = boundedId(value, field);
    if (action.startsWith('host.')) invalid(`${field} must name a plugin action`);
    return action;
}

/** Rebuild the bounded inline pills of one row, dropping unknown keys. */
function badgesOf(raw: unknown): readonly PortableBadge[] | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) invalid('item.badges must be an array');
    if (raw.length > PORTABLE_UI_MAX_BADGES) {
        invalid(`item.badges exceeds ${PORTABLE_UI_MAX_BADGES} entries`);
    }
    const badges: PortableBadge[] = [];
    for (const entry of raw) {
        if (typeof entry !== 'object' || entry === null) {
            invalid('item.badges entries must be objects');
        }
        const record = entry as Record<string, unknown>;
        const label = boundedString(record.label, 'badge.label', 64);
        const tone = optionalToken(record.tone, 'badge.tone', PORTABLE_UI_TONES);
        badges.push({ label, ...(tone === undefined ? {} : { tone }) });
    }
    return badges.length === 0 ? undefined : badges;
}

/** Column bands are one level deep; nested bands are not a layout primitive. */
function columnsOf(raw: unknown): readonly unknown[] {
    if (!Array.isArray(raw) || raw.length === 0) invalid('columns requires column children');
    if (raw.length > PORTABLE_UI_MAX_COLUMNS) {
        invalid(`columns exceeds ${PORTABLE_UI_MAX_COLUMNS} columns`);
    }
    return raw;
}

function childrenOf(raw: unknown): readonly unknown[] {
    if (!Array.isArray(raw)) invalid('children must be an array');
    if (raw.length > PORTABLE_UI_MAX_ITEMS) {
        invalid(`children exceeds ${PORTABLE_UI_MAX_ITEMS} nodes`);
    }
    return raw;
}

/**
 * Validate one declarative UI node and rebuild it, dropping unknown keys.
 * Functions, component handles and unknown types are rejected.
 */
export function validatePortableUiNode(raw: unknown): PortableUiValidation {
    try {
        return { ok: true, node: parseUiNode(raw, true) };
    } catch (error) {
        if (!(error instanceof InvalidUiNode)) throw error;
        return { ok: false, code: 'ui-invalid-node', message: error.message };
    }
}

function parseUiNode(raw: unknown, root = false): PortableUiNode {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        invalid('UI node must be an object');
    }
    const value = raw as Record<string, unknown>;
    if ('onClick' in value || 'component' in value || 'render' in value) {
        invalid('function, component and render handles are not allowed');
    }

    switch (value.type) {
        case 'heading': {
            const text = boundedString(value.text, 'heading.text', 512);
            if (value.level !== undefined && value.level !== 2 && value.level !== 3) invalid('heading.level must be 2 or 3');
            const description = optionalString(value.description, 'heading.description', 1024);
            const meta = optionalString(value.meta, 'heading.meta', 256);
            return {
                type: 'heading', text, level: value.level ?? 2,
                ...(description === undefined ? {} : { description }),
                ...(meta === undefined ? {} : { meta }),
            };
        }
        case 'badge': {
            const label = boundedString(value.label, 'badge.label', 64);
            const tone = optionalToken(value.tone, 'badge.tone', PORTABLE_UI_TONES);
            return { type: 'badge', label, ...(tone === undefined ? {} : { tone }) };
        }
        case 'divider': {
            return { type: 'divider' };
        }
        case 'columns': {
            const rawChildren = columnsOf(value.children);
            const children: PortableUiNode[] = [];
            for (const child of rawChildren) {
                const nested = parseUiNode(child);
                if (nested.type !== 'column') {
                    invalid('columns children must be column nodes');
                }
                children.push(nested);
            }
            if (value.layout !== undefined && value.layout !== 'workspace') invalid('Invalid columns layout');
            return { type: 'columns', children, ...(value.layout === 'workspace' ? { layout: value.layout } : {}) };
        }
        case 'column': {
            if (
                value.width !== undefined &&
                value.width !== 'sm' &&
                value.width !== 'md' &&
                value.width !== 'lg' &&
                value.width !== 'fill'
            ) {
                invalid('column.width must be sm|md|lg|fill');
            }
            const children = Array.from(childrenOf(value.children), child => parseUiNode(child));
            return {
                type: 'column',
                ...(value.width === undefined ? {} : { width: value.width }),
                children,
            };
        }
        case 'item': {
            const id = boundedId(value.id, 'item.id');
            const label = boundedString(value.label, 'item.label', 512);
            const action = boundedString(value.action, 'item.action', 256);

            if (value.selected !== undefined && typeof value.selected !== 'boolean') invalid('item.selected must be boolean');
            if (value.checked !== undefined && typeof value.checked !== 'boolean') invalid('item.checked must be boolean');
            const description = optionalString(value.description, 'item.description', 1024);
            const meta = optionalString(value.meta, 'item.meta', 256);
            const color = optionalToken(value.color, 'item.color', PORTABLE_UI_ACCENTS);
            const badges = badgesOf(value.badges);
            const detailAction = optionalString(value.detailAction, 'item.detailAction', 256);
            const deleteAction = optionalString(value.deleteAction, 'item.deleteAction', 256);
            const expandAction = optionalString(value.expandAction, 'item.expandAction', 256);
            if (value.expanded !== undefined && typeof value.expanded !== 'boolean') {
                invalid('item.expanded must be boolean');
            }
            const children: PortableUiNode[] = [];
            if (value.children !== undefined) {
                if (!Array.isArray(value.children) || value.children.length > PORTABLE_UI_MAX_ITEM_CHILDREN) {
                    invalid(`item.children exceeds ${PORTABLE_UI_MAX_ITEM_CHILDREN} nodes`);
                }
                for (const child of value.children) {
                    children.push(parseUiNode(child));
                }
            }
            return {
                type: 'item', id, label, action,
                ...(description === undefined ? {} : { description }),
                ...(meta === undefined ? {} : { meta }),
                ...(color === undefined ? {} : { color }),
                ...(badges === undefined ? {} : { badges }),
                ...(detailAction === undefined ? {} : { detailAction }),
                ...(deleteAction === undefined ? {} : { deleteAction }),
                ...(expandAction === undefined ? {} : { expandAction }),
                ...(value.expanded === undefined ? {} : { expanded: value.expanded }),
                ...(value.selected === undefined ? {} : { selected: value.selected }),
                ...(value.checked === undefined ? {} : { checked: value.checked }),
                ...(children.length === 0 ? {} : { children }),
            };
        }
        case 'text': {
            const text = boundedString(value.text, 'text');
            const tone = optionalToken(value.tone, 'text.tone', PORTABLE_UI_TEXT_TONES);
            return { type: 'text', text, ...(tone === undefined ? {} : { tone }) };
        }
        case 'markdown': {
            const markdown = boundedString(value.markdown, 'markdown');
            return { type: 'markdown', markdown };
        }
        case 'link': {
            const label = boundedString(value.label, 'label', 512);
            const href = boundedString(value.href, 'href', 2048);
            if (!/^https:\/\//.test(href)) {
                invalid('link href must be an https URL');
            }
            return { type: 'link', label, href };
        }
        case 'stack': {
            if (value.direction !== 'row' && value.direction !== 'column') {
                invalid('stack.direction must be row|column');
            }
            const gridColumns = value.gridColumns;
            if (gridColumns !== undefined && (
                value.direction !== 'row' || typeof gridColumns !== 'number' ||
                !Number.isInteger(gridColumns) || gridColumns < 2 || gridColumns > 7
            )) {
                invalid('stack.gridColumns must be an integer between 2 and 7 on a row');
            }
            const children = Array.from(childrenOf(value.children), child => parseUiNode(child));
            return {
                type: 'stack', direction: value.direction, children,
                ...(gridColumns === undefined ? {} : { gridColumns }),
            };
        }
        case 'box': {
            const children = Array.from(childrenOf(value.children), child => parseUiNode(child));
            return { type: 'box', children };
        }
        case 'form': {
            const id = boundedId(value.id, 'form.id');
            if (
                value.layout !== undefined &&
                value.layout !== 'card' &&
                value.layout !== 'inline' &&
                value.layout !== 'plain'
            ) {
                invalid('form.layout must be card|inline|plain');
            }
            const rawChildren = childrenOf(value.children);
            const children: PortableUiNode[] = [];
            for (const child of rawChildren) {
                const nested = parseUiNode(child);
                if (!nested.type.startsWith('field.') && nested.type !== 'button') {
                    invalid('form children must be fields or buttons');
                }
                children.push(nested);
            }
            return {
                type: 'form',
                id,
                ...(value.layout === undefined ? {} : { layout: value.layout }),
                children,
            };
        }
        case 'field.text':
        case 'field.textarea': {
            const id = boundedId(value.id, 'field.id');
            const label = boundedString(value.label, 'field.label', 512);
            const fieldValue = optionalString(value.value, 'field.value');
            const description = optionalString(value.description, 'field.description');
            const required = value.required === undefined ? undefined : value.required === true;
            if (value.type === 'field.text') {
                const placeholder = optionalString(value.placeholder, 'field.placeholder');
                const onChange = fieldChangeAction(value.onChange, 'field.text.onChange');
                return {
                    type: 'field.text',
                    id,
                    label,
                    ...(fieldValue === undefined ? {} : { value: fieldValue }),
                    ...(placeholder === undefined ? {} : { placeholder }),
                    ...(description === undefined ? {} : { description }),
                    ...(required === undefined ? {} : { required }),
                    ...(value.search === true ? { search: true } : {}),
                    ...(value.date === true ? { date: true } : {}),
                    ...(onChange === undefined ? {} : { onChange }),
                };
            }
            const textareaChange = fieldChangeAction(value.onChange, 'field.textarea.onChange');
            const rows =
                value.rows === undefined
                    ? undefined
                    : Math.min(20, Math.max(1, Math.trunc(Number(value.rows) || 4)));
            return {
                type: 'field.textarea',
                id,
                label,
                ...(fieldValue === undefined ? {} : { value: fieldValue }),
                ...(description === undefined ? {} : { description }),
                ...(rows === undefined ? {} : { rows }),
                ...(required === undefined ? {} : { required }),
                ...(textareaChange === undefined ? {} : { onChange: textareaChange }),
            };
        }
        case 'field.color': {
            const id = boundedId(value.id, 'field.id');
            const label = boundedString(value.label, 'field.label', 512);
            // The typed value may be unfinished; the renderer only paints a valid hex.
            const fieldValue = optionalString(value.value, 'field.value', 64);
            const description = optionalString(value.description, 'field.description');
            const onChange = fieldChangeAction(value.onChange, 'field.color.onChange');
            return {
                type: 'field.color', id, label,
                ...(fieldValue === undefined ? {} : { value: fieldValue }),
                ...(description === undefined ? {} : { description }),
                ...(onChange === undefined ? {} : { onChange }),
            };
        }
        case 'field.range': {
            const id = boundedId(value.id, 'field.id');
            const label = boundedString(value.label, 'field.label', 512);
            const min = boundedNumber(value.min, 'field.range.min', -RANGE_LIMIT, RANGE_LIMIT);
            const max = boundedNumber(value.max, 'field.range.max', -RANGE_LIMIT, RANGE_LIMIT);
            if (max <= min) invalid('field.range.max must be greater than min');
            const step = value.step === undefined ? undefined : boundedNumber(value.step, 'field.range.step', Number.MIN_VALUE, max - min);
            const unit = optionalString(value.unit, 'field.range.unit', 8);
            const fieldValue = optionalString(value.value, 'field.value', 64);
            const description = optionalString(value.description, 'field.description');
            const onChange = fieldChangeAction(value.onChange, 'field.range.onChange');
            return {
                type: 'field.range', id, label, min, max,
                ...(step === undefined ? {} : { step }),
                ...(unit === undefined ? {} : { unit }),
                ...(fieldValue === undefined ? {} : { value: fieldValue }),
                ...(description === undefined ? {} : { description }),
                ...(onChange === undefined ? {} : { onChange }),
            };
        }
        case 'pane':
            if (!root) invalid('A pane must be the only root node in its view.');
            try { return parsePortablePane(value); }
            catch { return invalid('Invalid isolated pane description.'); }
        case 'audio.recorder': return { type: 'audio.recorder' };
        case 'keypad':
            try { return parsePortableKeypad(value); }
            catch (error) { return invalid(error instanceof Error ? error.message : 'Invalid keypad.'); }
        case 'swatch': {
            const color = hexColor(value.color, 'swatch.color');
            const label = boundedString(value.label, 'swatch.label', 256);
            const description = optionalString(value.description, 'swatch.description', 512);
            const textColor = value.textColor === undefined ? undefined : hexColor(value.textColor, 'swatch.textColor');
            return {
                type: 'swatch', color, label,
                ...(description === undefined ? {} : { description }),
                ...(textColor === undefined ? {} : { textColor }),
            };
        }
        case 'gradient': {
            const label = boundedString(value.label, 'gradient.label', 512);
            const angle = boundedNumber(value.angle, 'gradient.angle', -RANGE_LIMIT, RANGE_LIMIT);
            if (!Array.isArray(value.stops) || value.stops.length < 2 || value.stops.length > PORTABLE_UI_MAX_GRADIENT_STOPS) {
                invalid(`gradient.stops requires 2 to ${PORTABLE_UI_MAX_GRADIENT_STOPS} stops`);
            }
            const stops = value.stops.map((stop: unknown) => {
                if (typeof stop !== 'object' || stop === null) invalid('gradient.stops entries must be objects');
                const record = stop as Record<string, unknown>;
                const color = hexColor(record.color, 'gradient.stop.color');
                const position = record.position === undefined ? undefined : boundedNumber(record.position, 'gradient.stop.position', 0, 100);
                return { color, ...(position === undefined ? {} : { position }) };
            });
            return { type: 'gradient', label, angle: ((angle % 360) + 360) % 360, stops };
        }
        case 'shadow': {
            const label = boundedString(value.label, 'shadow.label', 256);
            const description = optionalString(value.description, 'shadow.description', 512);
            const surface = optionalToken(value.surface, 'shadow.surface', ['theme', 'light', 'dark'] as const);
            if (!Array.isArray(value.shadows) || value.shadows.length < 1 || value.shadows.length > PORTABLE_UI_MAX_SHADOW_LAYERS) {
                invalid(`shadow.shadows requires 1 to ${PORTABLE_UI_MAX_SHADOW_LAYERS} layers`);
            }
            const limit = PORTABLE_UI_MAX_SHADOW_PX;
            const shadows = value.shadows.map((layer: unknown) => {
                if (typeof layer !== 'object' || layer === null) invalid('shadow.shadows entries must be objects');
                const record = layer as Record<string, unknown>;
                if (record.inset !== undefined && typeof record.inset !== 'boolean') invalid('shadow.inset must be boolean');
                const opacity = record.opacity === undefined ? undefined : boundedNumber(record.opacity, 'shadow.opacity', 0, 1);
                return {
                    x: boundedNumber(record.x, 'shadow.x', -limit, limit),
                    y: boundedNumber(record.y, 'shadow.y', -limit, limit),
                    blur: boundedNumber(record.blur, 'shadow.blur', 0, limit),
                    spread: boundedNumber(record.spread, 'shadow.spread', -limit, limit),
                    color: hexColor(record.color, 'shadow.color'),
                    ...(opacity === undefined ? {} : { opacity }),
                    ...(record.inset === true ? { inset: true } : {}),
                };
            });
            return {
                type: 'shadow', label, shadows,
                ...(description === undefined ? {} : { description }),
                ...(surface === undefined ? {} : { surface }),
            };
        }
        case 'field.select': {
            const id = boundedId(value.id, 'field.id');
            const label = boundedString(value.label, 'field.label', 512);
            if (!Array.isArray(value.options) || value.options.length === 0) {
                invalid('field.select requires options');
            }
            if (value.options.length > PORTABLE_UI_MAX_OPTIONS) {
                invalid(`field.select options exceed ${PORTABLE_UI_MAX_OPTIONS}`);
            }
            const options: Array<{ value: string; label: string }> = [];
            for (const option of value.options) {
                if (typeof option !== 'object' || option === null) {
                    invalid('field.select options must be objects');
                }
                const record = option as Record<string, unknown>;
                const optionValue = boundedString(record.value, 'option.value', 512);
                const optionLabel = boundedString(record.label, 'option.label', 512);
                options.push({ value: optionValue, label: optionLabel });
            }
            const fieldValue = optionalString(value.value, 'field.value');
            const description = optionalString(value.description, 'field.description');
            const onChange = fieldChangeAction(value.onChange, 'field.select.onChange');
            return {
                type: 'field.select',
                id,
                label,
                options,
                ...(fieldValue === undefined ? {} : { value: fieldValue }),
                ...(description === undefined ? {} : { description }),
                ...(value.required === true ? { required: true } : {}),
                ...(onChange === undefined ? {} : { onChange }),
            };
        }
        case 'field.toggle': {
            const id = boundedId(value.id, 'field.id');
            const label = boundedString(value.label, 'field.label', 512);
            const description = optionalString(value.description, 'field.description');
            return {
                type: 'field.toggle',
                id,
                label,
                ...(value.value === undefined ? {} : { value: value.value === true }),
                ...(description === undefined ? {} : { description }),
            };
        }
        case 'table': {
            if (!Array.isArray(value.columns) || value.columns.length === 0) {
                invalid('table requires columns');
            }
            if (value.columns.length > PORTABLE_UI_MAX_COLUMNS) {
                invalid(`table columns exceed ${PORTABLE_UI_MAX_COLUMNS}`);
            }
            const columns: Array<{ key: string; label: string }> = [];
            for (const column of value.columns) {
                if (typeof column !== 'object' || column === null) {
                    invalid('table columns must be objects');
                }
                const record = column as Record<string, unknown>;
                const key = boundedString(record.key, 'column.key', 64);
                const label = boundedString(record.label, 'column.label', 512);
                columns.push({ key, label });
            }
            if (!Array.isArray(value.rows)) invalid('table requires rows');
            if (value.rows.length > PORTABLE_UI_MAX_ITEMS) {
                invalid(`table rows exceed ${PORTABLE_UI_MAX_ITEMS}`);
            }
            const rows: Array<Record<string, string>> = [];
            for (const row of value.rows) {
                if (typeof row !== 'object' || row === null) {
                    invalid('table rows must be objects');
                }
                const record = row as Record<string, unknown>;
                const projected: Record<string, string> = {};
                for (const column of columns) {
                    const cell = record[column.key];
                    if (cell === undefined || cell === null) {
                        projected[column.key] = '';
                        continue;
                    }
                    const text = String(cell);
                    if (utf8Bytes(text) > PORTABLE_UI_MAX_TEXT_BYTES) {
                        invalid(`table cell ${column.key} is too large`);
                    }
                    projected[column.key] = text;
                }
                rows.push(projected);
            }
            const caption = optionalString(value.caption, 'table.caption', 512);
            return {
                type: 'table',
                columns,
                rows,
                ...(caption === undefined ? {} : { caption }),
            };
        }
        case 'list': {
            if (!Array.isArray(value.items)) invalid('list requires items');
            if (value.items.length > PORTABLE_UI_MAX_ITEMS) {
                invalid(`list items exceed ${PORTABLE_UI_MAX_ITEMS}`);
            }
            const items: Array<{ label: string; description?: string }> = [];
            for (const item of value.items) {
                if (typeof item !== 'object' || item === null) {
                    invalid('list items must be objects');
                }
                const record = item as Record<string, unknown>;
                const label = boundedString(record.label, 'item.label', 512);
                const description = optionalString(record.description, 'item.description');
                items.push({
                    label,
                    ...(description === undefined ? {} : { description }),
                });
            }
            return {
                type: 'list',
                items,
                ...(value.ordered === true ? { ordered: true } : {}),
            };
        }
        case 'progress': {
            const numeric = Number(value.value);
            if (!Number.isFinite(numeric)) invalid('progress.value must be a number');
            const max = value.max === undefined ? 100 : Number(value.max);
            if (!Number.isFinite(max) || max <= 0) {
                invalid('progress.max must be a positive number');
            }
            const label = optionalString(value.label, 'progress.label', 512);
            return {
                type: 'progress',
                value: Math.max(0, Math.min(numeric, max)),
                max,
                ...(label === undefined ? {} : { label }),
            };
        }
        case 'file-picker': {
            try {
                return { type: 'file-picker', ...portableFileOperation(value) };
            } catch (error) {
                return invalid(error instanceof Error ? error.message : 'Invalid file picker.');
            }
        }
        case 'file-download':
            return { type: 'file-download', id: boundedId(value.id, 'file-download.id') };
        case 'button': {
            const icons = ['plus', 'search', 'settings', 'x', 'trash-2', 'check', 'undo-2', 'chevron-left', 'chevron-right'] as const;
            if (value.icon !== undefined && !icons.includes(value.icon as typeof icons[number])) invalid('Invalid button icon');
            const id = boundedId(value.id, 'button.id');
            const label = boundedString(value.label, 'button.label', 512);
            const action = boundedId(value.action, 'button.action');
            const variant =
                value.variant === 'primary' ||
                value.variant === 'secondary' ||
                value.variant === 'danger'
                    ? value.variant
                    : undefined;
            return {
                type: 'button',
                id,
                label,
                action,
                ...(variant === undefined ? {} : { variant }),
                ...(value.icon === undefined ? {} : { icon: value.icon as typeof icons[number] }),
                ...(value.iconOnly === true && value.icon ? { iconOnly: true } : {}),
                ...(value.submit === true ? { submit: true } : {}),
                ...(value.disabled === true ? { disabled: true } : {}),
            };
        }
        case 'result': {
            const label = boundedString(value.label, 'result.label', 512);
            const text = boundedString(value.text, 'result.text');
            return { type: 'result', label, text };
        }
        case 'open-document': {
            const label = boundedString(value.label, 'open-document.label', 512);
            const documentId = boundedId(value.documentId, 'open-document.documentId');
            return { type: 'open-document', label, documentId };
        }
        case 'open-pane': {
            const label = boundedString(value.label, 'open-pane.label', 512);
            const paneId = boundedId(value.paneId, 'open-pane.paneId');
            return { type: 'open-pane', label, paneId };
        }
        default:
            invalid(`Unsupported UI node type: ${String(value.type)}`);
    }
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Minimal, first-party markdown subset: paragraphs, line breaks, bold, italic,
 * inline code, `-`/`1.` lists and https links. Every publisher character is
 * escaped first, so the returned HTML cannot contain publisher markup.
 */
export function renderSanitizedMarkdown(markdown: string): string {
    const escaped = escapeHtml(markdown);
    const blocks = escaped.split(/\n{2,}/);

    const renderInline = (text: string): string =>
        text
            .replace(/`([^`]+)`/g, '<code>$1</code>')
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
            .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" rel="noopener noreferrer nofollow" target="_blank">$1</a>')
            .replace(/\n/g, '<br>');

    return blocks
        .map((block) => {
            const lines = block.split('\n');
            const isBullet = lines.every((line) => /^-\s+/.test(line));
            const isOrdered = lines.every((line) => /^\d+\.\s+/.test(line));
            if (isBullet) {
                return `<ul>${lines
                    .map((line) => `<li>${renderInline(line.replace(/^-\s+/, ''))}</li>`)
                    .join('')}</ul>`;
            }
            if (isOrdered) {
                return `<ol>${lines
                    .map((line) =>
                        `<li>${renderInline(line.replace(/^\d+\.\s+/, ''))}</li>`
                    )
                    .join('')}</ol>`;
            }
            return `<p>${renderInline(block)}</p>`;
        })
        .join('');
}

const cssNumber = (value: number): string => String(Math.round(value * 100) / 100);

/** `rgb()` for a validated hex color and opacity. */
function rgbCss(hex: string, opacity = 1): string {
    const [red, green, blue] = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
    return opacity >= 1 ? hex : `rgb(${red} ${green} ${blue} / ${cssNumber(opacity)})`;
}

/**
 * Host-built CSS for a validated gradient node. Every token comes from numbers
 * and hex colors the validator already checked, so nothing publisher-authored
 * reaches the style attribute verbatim.
 */
export function portableGradientCss(node: { readonly angle: number; readonly stops: readonly { readonly color: string; readonly position?: number }[] }): string {
    const stops = node.stops.map((stop) => (stop.position === undefined ? stop.color : `${stop.color} ${cssNumber(stop.position)}%`));
    return `linear-gradient(${cssNumber(node.angle)}deg, ${stops.join(', ')})`;
}

/** Host-built `box-shadow` value for validated shadow layers. */
export function portableShadowCss(layers: readonly { readonly x: number; readonly y: number; readonly blur: number; readonly spread: number; readonly color: string; readonly opacity?: number; readonly inset?: boolean }[]): string {
    return layers.map((layer) => [
        layer.inset ? 'inset' : '',
        `${cssNumber(layer.x)}px ${cssNumber(layer.y)}px ${cssNumber(layer.blur)}px ${cssNumber(layer.spread)}px`,
        rgbCss(layer.color, layer.opacity),
    ].filter(Boolean).join(' ')).join(', ');
}

/** The 6-digit lowercase form of a typed `#rgb`/`#rrggbb` value, or null. */
export function portableHexValue(value: unknown): string | null {
    const match = typeof value === 'string' ? /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim()) : null;
    if (!match) return null;
    const digits = match[1]!.toLowerCase();
    return `#${digits.length === 3 ? digits.replace(/./g, (digit) => digit.repeat(2)) : digits}`;
}

/** Host-mediated events a rendered tree can raise. */
export type PortableUiEvent =
    | {
          readonly kind: 'action';
          readonly action: string;
          readonly formId?: string;
          readonly values: Readonly<Record<string, string | boolean>>;
      }
    | { readonly kind: 'local-files'; readonly operation: PortableFileOperation; readonly files: readonly File[] }
    | { readonly kind: 'workspace-files'; readonly operation: PortableFileOperation }
    | { readonly kind: 'file-download'; readonly id: string }
    | { readonly kind: 'open-document'; readonly documentId: string }
    | { readonly kind: 'open-pane'; readonly paneId: string };
