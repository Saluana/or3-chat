import type { PortablePane } from './pane';
export { parsePortablePane, ISOLATED_PANE_FEATURE, type PortablePane, type PaneElement, type PaneMediaEvent } from './pane';
import type { PortableFileOperation } from './portable-files';

/**
 * Typed author wrapper for the portable host-rendered UI primitives.
 *
 * Plugins describe UI as data; the OR3 host renders it with its own components.
 * There is no DOM access, no Vue/component transfer and no event-handler
 * closure: interactions are declared as actions the host mediates.
 *
 * Node shapes mirror `shared/plugins/isolation/ui-primitives.ts` in the host.
 */

export interface PortableTextField {
    readonly type: 'field.text';
    readonly id: string;
    readonly label: string;
    readonly value?: string;
    readonly placeholder?: string;
    readonly description?: string;
    readonly required?: boolean;
    /** Renders as a search input (search icon, `search` semantics). */
    readonly search?: boolean;
    readonly date?: boolean;
    /**
     * Action raised once typing settles, carrying the enclosing form's current
     * values. Use it for a live search box; omit it when the value is only read
     * when the user submits the form.
     */
    readonly onChange?: string;
}

export interface PortableTextareaField {
    readonly type: 'field.textarea';
    readonly id: string;
    readonly label: string;
    readonly value?: string;
    readonly description?: string;
    readonly rows?: number;
    readonly required?: boolean;
    /** Action raised once typing settles, carrying the current values (live results). */
    readonly onChange?: string;
}

/**
 * Host feature that renders the visual primitives below: `field.color`,
 * `field.range`, `swatch`, `gradient` and `shadow`. Require it in the authoring
 * profile and call `context.features.require()` before rendering them.
 */
export const PORTABLE_VISUAL_FEATURE = 'or3-portable-visual-v1';
export const PORTABLE_KEYPAD_FEATURE = 'or3-portable-keypad-v1';
export const PORTABLE_AUDIO_RECORDER_FEATURE = 'or3-portable-audio-recorder-v1';

export interface PortableKey {
    readonly text: string;
    readonly label: string;
    readonly insert?: string;
    readonly edit?: 'clear' | 'backspace' | 'submit';
    readonly tone?: 'operator' | 'utility';
}

export interface PortableKeypad {
    readonly type: 'keypad';
    readonly id: string;
    readonly label: string;
    readonly value?: string;
    readonly result: string;
    readonly error?: string;
    readonly onChange: string;
    readonly onSubmit: string;
    readonly columns: number;
    readonly keys: readonly PortableKey[];
    readonly extra?: { readonly label: string; readonly keys: readonly PortableKey[] };
    readonly option?: { readonly text: string; readonly label: string; readonly action: string };
}

/** Parse publisher data once for both host rendering and the portable test host. */
export function parsePortableKeypad(node: Record<string, unknown>): PortableKeypad {
    function text(value: unknown, length: number, field: string): string {
        if (typeof value !== 'string' || value.length > length) throw new Error(`Invalid keypad ${field}.`);
        return value;
    }
    function id(value: unknown): string {
        if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/.test(value) || value.startsWith('host.')) {
            throw new Error('Invalid keypad identifier or action.');
        }
        return value;
    }
    function record(value: unknown): Record<string, unknown> {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid keypad control.');
        return value as Record<string, unknown>;
    }
    function keys(value: unknown, max: number): PortableKey[] {
        if (!Array.isArray(value) || !value.length || value.length > max) throw new Error('Invalid keypad key count.');
        return value.map(raw => {
            const key = record(raw);
            const face = { text: text(key.text, 16, 'key text'), label: text(key.label, 96, 'key label') };
            if (!face.text.trim() || !face.label.trim()) throw new Error('A keypad key needs a label.');
            const tone = key.tone;
            if (tone !== undefined && tone !== 'operator' && tone !== 'utility') throw new Error('Invalid keypad key tone.');
            const styled = tone ? { ...face, tone } as const : face;
            if (key.insert !== undefined && key.edit === undefined && key.insert !== '') {
                return { ...styled, insert: text(key.insert, 24, 'insertion') };
            }
            if (key.insert === undefined && (key.edit === 'clear' || key.edit === 'backspace' || key.edit === 'submit')) {
                return { ...styled, edit: key.edit };
            }
            throw new Error('Each keypad key needs one edit or insertion.');
        });
    }
    const columns = node.columns;
    if (typeof columns !== 'number' || !Number.isInteger(columns) || columns < 2 || columns > 6) throw new Error('Invalid keypad columns.');
    const extra = node.extra === undefined ? undefined : record(node.extra);
    const option = node.option === undefined ? undefined : record(node.option);
    return { type: 'keypad', id: id(node.id), label: text(node.label, 96, 'label'), columns,
        keys: keys(node.keys, 36), result: text(node.result, 80, 'result'), onChange: id(node.onChange), onSubmit: id(node.onSubmit),
        ...(node.value === undefined ? {} : { value: text(node.value, 512, 'value') }),
        ...(node.error === undefined ? {} : { error: text(node.error, 180, 'error') }),
        ...(extra ? { extra: { label: text(extra.label, 96, 'extra label'), keys: keys(extra.keys, 24) } } : {}),
        ...(option ? { option: { text: text(option.text, 16, 'option text'), label: text(option.label, 96, 'option label'), action: id(option.action) } } : {}),
    };
}

/** A 6-digit sRGB hex color such as `#3366cc`. The host rejects anything else. */
export type PortableHexColor = string;

/**
 * A native color picker beside an editable hex value. The field value is the
 * string the user typed; the picker writes lowercase `#rrggbb`.
 */
export interface PortableColorField {
    readonly type: 'field.color';
    readonly id: string;
    readonly label: string;
    readonly value?: string;
    readonly description?: string;
    /** Action raised while picking and once typing settles. */
    readonly onChange?: string;
}

/** A slider paired with an exact number input. The value is a numeric string. */
export interface PortableRangeField {
    readonly type: 'field.range';
    readonly id: string;
    readonly label: string;
    readonly value?: string;
    readonly min: number;
    readonly max: number;
    readonly step?: number;
    /** Short unit shown after the number, such as `px`, `%` or `°`. */
    readonly unit?: string;
    readonly description?: string;
    readonly onChange?: string;
}

/**
 * An exact color chip; selecting it copies the hex value. With `textColor` it
 * becomes a text sample (label in that color on this background).
 */
export interface PortableSwatch {
    readonly type: 'swatch';
    readonly color: PortableHexColor;
    readonly label: string;
    readonly description?: string;
    readonly textColor?: PortableHexColor;
}

/** A host-drawn linear-gradient preview. Positions are percentages. */
export interface PortableGradient {
    readonly type: 'gradient';
    readonly label: string;
    readonly angle: number;
    readonly stops: readonly { readonly color: PortableHexColor; readonly position?: number }[];
}

/** One box-shadow layer in pixels; `opacity` is 0–1 (default 1). */
export interface PortableShadowLayer {
    readonly x: number;
    readonly y: number;
    readonly blur: number;
    readonly spread: number;
    readonly color: PortableHexColor;
    readonly opacity?: number;
    readonly inset?: boolean;
}

/**
 * A host-drawn example card wearing the given shadow. `surface` picks the
 * backdrop: the active theme, or a fixed light or dark stage.
 */
export interface PortableShadow {
    readonly type: 'shadow';
    readonly label: string;
    readonly description?: string;
    readonly shadows: readonly PortableShadowLayer[];
    readonly surface?: 'theme' | 'light' | 'dark';
}

export interface PortableSelectField {
    readonly type: 'field.select';
    readonly id: string;
    readonly label: string;
    readonly value?: string;
    readonly options: readonly { readonly value: string; readonly label: string }[];
    readonly description?: string;
    readonly required?: boolean;
    /**
     * Action raised when the choice changes, carrying the enclosing form's
     * current values. Use it for filters and sorts.
     */
    readonly onChange?: string;
}

export interface PortableToggleField {
    readonly type: 'field.toggle';
    readonly id: string;
    readonly label: string;
    readonly value?: boolean;
    readonly description?: string;
}

export type PortableFormField =
    | PortableTextField
    | PortableTextareaField
    | PortableSelectField
    | PortableToggleField
    | PortableColorField
    | PortableRangeField;

export interface PortableButton {
    readonly type: 'button';
    readonly id: string;
    readonly label: string;
    readonly action: string;
    readonly variant?: 'primary' | 'secondary' | 'danger';
    readonly icon?: 'plus' | 'search' | 'settings' | 'x' | 'trash-2' | 'check' | 'undo-2' | 'chevron-left' | 'chevron-right';
    readonly iconOnly?: boolean;
    /** Makes this button the native submitter of its enclosing form. */
    readonly submit?: boolean;
    readonly disabled?: boolean;
}

export interface PortableProgress {
    readonly type: 'progress';
    readonly value: number;
    readonly max?: number;
    readonly label?: string;
}

export interface PortableItem {
    readonly type: 'item';
    readonly id: string;
    readonly label: string;
    readonly description?: string;
    /** Trailing muted value in the row, such as a time or a due date. */
    readonly meta?: string;
    readonly checked?: boolean;
    readonly selected?: boolean;
    /** Leading dot color, used by navigation rows to group lists visually. */
    readonly color?: PortableUiAccent;
    readonly badges?: readonly PortableBadge[];
    readonly action: string;
    readonly detailAction?: string;
    readonly deleteAction?: string;
    /**
     * Draws an expand/collapse chevron that raises `expandAction`, so a row can
     * reveal its children (subtasks) without also selecting itself.
     */
    readonly expandAction?: string;
    readonly expanded?: boolean;
    /** Nested rows rendered under this one (for example subtasks). */
    readonly children?: readonly PortableUiNode[];
}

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

export interface PortableBadge {
    readonly label: string;
    readonly tone?: PortableUiTone;
}

export interface PortableHeading {
    readonly type: 'heading';
    readonly text: string;
    readonly level?: 2 | 3;
    readonly description?: string;
    readonly meta?: string;
}

export interface PortableColumns {
    readonly type: 'columns';
    readonly layout?: 'workspace';
    readonly children: readonly PortableUiNode[];
}

export interface PortableColumn {
    readonly type: 'column';
    readonly width?: 'sm' | 'md' | 'lg' | 'fill';
    readonly children: readonly PortableUiNode[];
}

export type PortableUiNode =
    | PortableHeading
    | (PortableBadge & { readonly type: 'badge' })
    | PortableItem
    | { readonly type: 'text'; readonly text: string; readonly tone?: PortableUiTextTone }
    | { readonly type: 'markdown'; readonly markdown: string }
    | { readonly type: 'link'; readonly label: string; readonly href: string }
    | { readonly type: 'divider' }
    | PortableColumns
    | PortableColumn
    | {
          readonly type: 'stack';
          readonly direction: 'row' | 'column';
          /** Align a row on 2–7 equal-width tracks. Omit for flexible wrapping. */
          readonly gridColumns?: number;
          readonly children: readonly PortableUiNode[];
      }
    | { readonly type: 'box'; readonly children: readonly PortableUiNode[] }
    | {
          readonly type: 'form';
          readonly id: string;
          /**
           * Form chrome: `card` is a framed block, `plain` an unframed vertical
           * stack, and `inline` a single row whose first control grows (a search
           * box with its submit button).
           */
          readonly layout?: 'card' | 'inline' | 'plain';
          readonly children: readonly (PortableFormField | PortableButton)[];
      }
    | PortableFormField
    | PortableButton
    | ({ readonly type: 'file-picker' } & PortableFileOperation)
    | { readonly type: 'file-download'; readonly id: string }
    | PortableProgress
    | {
          readonly type: 'table';
          readonly columns: readonly { readonly key: string; readonly label: string }[];
          readonly rows: readonly Readonly<Record<string, string>>[];
          readonly caption?: string;
      }
    | {
          readonly type: 'list';
          readonly items: readonly {
              readonly label: string;
              readonly description?: string;
          }[];
          readonly ordered?: boolean;
      }
    | { readonly type: 'result'; readonly label: string; readonly text: string }
    | PortablePane
    | PortableKeypad
    | { readonly type: 'audio.recorder' }
    | PortableSwatch
    | PortableGradient
    | PortableShadow
    | {
          readonly type: 'open-document';
          readonly label: string;
          readonly documentId: string;
      }
    | { readonly type: 'open-pane'; readonly label: string; readonly paneId: string };

export interface PortableUiView {
    readonly key?: string;
    readonly navigation?: readonly PortableUiNode[];
    readonly title?: string;
    readonly nodes: readonly PortableUiNode[];
}

/** Declare the host-rendered view a portable plugin contributes or returns. */
export function definePortableUi(view: PortableUiView): PortableUiView {
    return Object.freeze({ ...view, nodes: Object.freeze([...view.nodes]) });
}

export const ui = {
    pane: (options: Omit<PortablePane, 'type'>): PortablePane => ({ ...options, type: 'pane' }),
    keypad: (options: Omit<PortableKeypad, 'type'>): PortableKeypad => ({ type: 'keypad', ...options }),
    audioRecorder: (): PortableUiNode => ({ type: 'audio.recorder' }),
    text: (text: string): PortableUiNode => ({ type: 'text', text }),
    heading: (
        text: string,
        options: Omit<PortableHeading, 'type' | 'text'> = {}
    ): PortableHeading => ({ type: 'heading', text, level: options.level ?? 2, ...options }),
    badge: (label: string, tone?: PortableUiTone): PortableUiNode => ({
        type: 'badge',
        label,
        ...(tone === undefined ? {} : { tone }),
    }),
    divider: (): PortableUiNode => ({ type: 'divider' }),
    item: (item: Omit<PortableItem, 'type'>): PortableItem => ({ type: 'item', ...item }),
    /**
     * Multi-column band. `ui.column` is a vertical stack; `ui.cols`/`ui.col`
     * build the responsive layout bands a workspace surface needs.
     */
    cols: (
        ...children: readonly PortableUiNode[]
    ): PortableColumns => ({ type: 'columns', children }),
    col: (
        width: PortableColumn['width'],
        ...children: readonly PortableUiNode[]
    ): PortableColumn => ({ type: 'column', ...(width === undefined ? {} : { width }), children }),
    markdown: (markdown: string): PortableUiNode => ({ type: 'markdown', markdown }),
    link: (label: string, href: string): PortableUiNode => ({ type: 'link', label, href }),
    column: (...children: readonly PortableUiNode[]): PortableUiNode => ({
        type: 'stack',
        direction: 'column',
        children,
    }),
    row: (...children: readonly PortableUiNode[]): PortableUiNode => ({
        type: 'stack',
        direction: 'row',
        children,
    }),
    box: (...children: readonly PortableUiNode[]): PortableUiNode => ({ type: 'box', children }),
    textField: (
        id: string,
        label: string,
        options: Omit<PortableTextField, 'type' | 'id' | 'label'> = {}
    ): PortableTextField => ({ type: 'field.text', id, label, ...options }),
    textarea: (
        id: string,
        label: string,
        options: Omit<PortableTextareaField, 'type' | 'id' | 'label'> = {}
    ): PortableTextareaField => ({ type: 'field.textarea', id, label, ...options }),
    select: (
        id: string,
        label: string,
        options: readonly { readonly value: string; readonly label: string }[],
        extra: Omit<PortableSelectField, 'type' | 'id' | 'label' | 'options'> = {}
    ): PortableSelectField => ({ type: 'field.select', id, label, options, ...extra }),
    toggle: (
        id: string,
        label: string,
        options: Omit<PortableToggleField, 'type' | 'id' | 'label'> = {}
    ): PortableToggleField => ({ type: 'field.toggle', id, label, ...options }),
    /** Requires `or3-portable-visual-v1`. */
    colorField: (
        id: string,
        label: string,
        options: Omit<PortableColorField, 'type' | 'id' | 'label'> = {}
    ): PortableColorField => ({ type: 'field.color', id, label, ...options }),
    /** Requires `or3-portable-visual-v1`. */
    range: (
        id: string,
        label: string,
        options: Omit<PortableRangeField, 'type' | 'id' | 'label'>
    ): PortableRangeField => ({ type: 'field.range', id, label, ...options }),
    /** Requires `or3-portable-visual-v1`. */
    swatch: (
        color: PortableHexColor,
        label: string,
        options: Omit<PortableSwatch, 'type' | 'color' | 'label'> = {}
    ): PortableSwatch => ({ type: 'swatch', color, label, ...options }),
    /** Requires `or3-portable-visual-v1`. */
    gradient: (
        label: string,
        angle: number,
        stops: PortableGradient['stops']
    ): PortableGradient => ({ type: 'gradient', label, angle, stops }),
    /** Requires `or3-portable-visual-v1`. */
    shadow: (
        label: string,
        shadows: readonly PortableShadowLayer[],
        options: Omit<PortableShadow, 'type' | 'label' | 'shadows'> = {}
    ): PortableShadow => ({ type: 'shadow', label, shadows, ...options }),
    form: (
        id: string,
        children: readonly (PortableFormField | PortableButton)[],
        options: { readonly layout?: 'card' | 'inline' | 'plain' } = {}
    ): PortableUiNode => ({ type: 'form', id, ...options, children }),
    button: (
        id: string,
        label: string,
        action: string,
        options: Omit<PortableButton, 'type' | 'id' | 'label' | 'action'> = {}
    ): PortableButton => ({ type: 'button', id, label, action, ...options }),
    filePicker: (options: PortableFileOperation): PortableUiNode => ({ type: 'file-picker', ...options }),
    fileDownload: (id: string): PortableUiNode => ({ type: 'file-download', id }),
    progress: (value: number, options: { readonly max?: number; readonly label?: string } = {}): PortableProgress => ({
        type: 'progress',
        value,
        ...options,
    }),
    table: (
        columns: readonly { readonly key: string; readonly label: string }[],
        rows: readonly Readonly<Record<string, string>>[],
        caption?: string
    ): PortableUiNode => ({ type: 'table', columns, rows, ...(caption ? { caption } : {}) }),
    list: (
        items: readonly { readonly label: string; readonly description?: string }[],
        ordered = false
    ): PortableUiNode => ({ type: 'list', items, ...(ordered ? { ordered: true } : {}) }),
    result: (label: string, text: string): PortableUiNode => ({ type: 'result', label, text }),
    /**
     * Host-owned navigation to a document. The host verifies the live
     * activation, its read authority and the document's presence in that
     * workspace before it navigates; it never lets the plugin navigate itself.
     */
    openDocument: (label: string, documentId: string): PortableUiNode => ({
        type: 'open-document',
        label,
        documentId,
    }),
    /**
     * Refused by the portable renderer: no host registry maps a portable pane
     * id to a navigable surface, so the host renders the control disabled with
     * an explanation instead of an enabled control that does nothing.
     */
    openPane: (label: string, paneId: string): PortableUiNode => ({
        type: 'open-pane',
        label,
        paneId,
    }),
} as const;
