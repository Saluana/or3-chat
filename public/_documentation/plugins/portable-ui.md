# Portable UI reference

Portable plugins describe their interface as data. `context.render(view)` sends a tree of nodes, OR3 validates it, and OR3 draws it with its own components in the active theme. The same tree format powers dashboard pages, panes, and [chat home widgets](/documentation/plugins/chat-home-widgets).

The `ui` helpers from `@or3/plugin-sdk` build each node. You can also write the object by hand, for example `{ type: 'badge', label: 'Live', tone: 'success' }`.

```ts
import { ui } from '@or3/plugin-sdk';

context.render({
    title: 'Release status',
    nodes: [
        ui.heading('Version 2.4', { meta: 'Shipping Friday', description: 'Two checks left.' }),
        ui.row(ui.badge('Tests passing', 'success'), ui.badge('Docs pending', 'warning')),
        ui.progress(8, { max: 10, label: 'Checklist' }),
        ui.item({ id: 'qa', label: 'QA sign-off', meta: 'Today', color: 'violet', action: 'open:qa' }),
        ui.button('ship', 'Ship it', 'ship', { variant: 'primary', icon: 'check' }),
    ],
});
```

## What you can and cannot style

A plugin chooses structure, content, and *intent*. The theme chooses colors, type, spacing, radius, and motion. A portable plugin cannot send CSS, HTML, class names, style attributes, or components. OR3 rejects a tree that contains functions, `component`, `render`, or `onClick` values.

| Option | Values | Used by |
| --- | --- | --- |
| Tone | `neutral`, `info`, `success`, `warning`, `danger` | `badge` |
| Text tone | `default`, `muted`, `success`, `warning`, `danger` | `text` |
| Accent | `slate`, `blue`, `violet`, `pink`, `green`, `amber`, `orange`, `red` | `item.color` |
| Button variant | `primary`, `secondary`, `danger` | `button` |
| Button icon | `plus`, `search`, `settings`, `x`, `trash-2`, `check`, `undo-2`, `chevron-left`, `chevron-right` | `button` |

For a pane with its own layout and stylesheet, use an [isolated pane](/documentation/plugins/add-features#package-owned-isolated-panes). For a start screen widget with its own Vue component, use a [trusted widget](/documentation/plugins/chat-home-widgets#trusted-vue-widgets).

## Layout

| Node | Helper | Fields |
| --- | --- | --- |
| `stack` | `ui.row(...children)`, `ui.column(...children)` | `direction` (`row` or `column`), `children`. A row may set `gridColumns` (2–7) for equal-width tracks; an ordinary row wraps. |
| `box` | `ui.box(...children)` | `children`, grouped in one container. |
| `columns` / `column` | `ui.cols(...)`, `ui.col(width, ...children)` | A responsive band of columns. `column.width` is `sm`, `md`, `lg`, or `fill`. `columns.layout: 'workspace'` uses the workspace page layout. |
| `divider` | `ui.divider()` | None. |

## Content

| Node | Helper | Fields |
| --- | --- | --- |
| `heading` | `ui.heading(text, options)` | `text`, `level` (2 or 3), `description`, `meta`. |
| `text` | `ui.text(text)` | `text`, `tone`. |
| `markdown` | `ui.markdown(markdown)` | Sanitized Markdown. Raw HTML is escaped. |
| `link` | `ui.link(label, href)` | An `https://` URL. |
| `badge` | `ui.badge(label, tone)` | `label` (64 characters), `tone`. |
| `item` | `ui.item(item)` | `id`, `label`, `action`, plus optional `description`, `meta`, `color`, `badges` (up to 4), `selected`, `checked`, `detailAction`, `deleteAction`, `expandAction`, `expanded`, and up to 50 nested `children`. |
| `list` | `ui.list(items, ordered)` | `items` of `{ label, description? }`. |
| `table` | `ui.table(columns, rows, caption)` | `columns` of `{ key, label }` (up to 12) and `rows` of strings keyed by column. |
| `progress` | `ui.progress(value, { max, label })` | `value` is clamped to 0…`max` (default 100). |
| `result` | `ui.result(label, text)` | A labeled output value. |

## Input

Fields and buttons belong in a `form`. A submit button sends `runtime.ui-event` with the form's values. A field's `onChange` action fires once typing settles.

| Node | Helper | Fields |
| --- | --- | --- |
| `form` | `ui.form(id, children, { layout })` | Fields and buttons only. `layout` is `card`, `inline`, or `plain`. |
| `button` | `ui.button(id, label, action, options)` | `variant`, `icon`, `iconOnly` (needs an icon), `submit`, `disabled`. |
| `field.text` | `ui.textField(id, label, options)` | `value`, `placeholder`, `description`, `required`, `search`, `date`, `onChange`. |
| `field.textarea` | `ui.textarea(id, label, options)` | `value`, `description`, `required`, `rows` (1–20), `onChange`. |
| `field.select` | `ui.select(id, label, options, extra)` | Up to 100 `{ value, label }` options, `value`, `description`, `onChange`. |
| `field.toggle` | `ui.toggle(id, label, options)` | `value` (boolean), `description`. |

## Visual

Require the `or3-portable-visual-v1` feature before rendering these. Colors are 6-digit hex values, and OR3 builds the CSS from validated numbers.

| Node | Helper | Fields |
| --- | --- | --- |
| `field.color` | `ui.colorField(id, label, options)` | `value`, `description`, `onChange`. |
| `field.range` | `ui.range(id, label, options)` | `min`, `max`, `step`, `unit`, `value`, `description`, `onChange`. |
| `swatch` | `ui.swatch(color, label, options)` | `description`, `textColor`. |
| `gradient` | `ui.gradient(label, angle, stops)` | 2–8 stops of `{ color, position? }`. |
| `shadow` | `ui.shadow(label, shadows, options)` | 1–4 layers of `{ x, y, blur, spread, color, opacity?, inset? }`; `surface` is `theme`, `light`, or `dark`. |

## Navigation and files

| Node | Helper | Notes |
| --- | --- | --- |
| `open-document` | `ui.openDocument(label, documentId)` | OR3 checks access before it opens the document. |
| `open-pane` | `ui.openPane(label, paneId)` | Not rendered yet: OR3 has no portable pane ID mapping. A chat home widget opens its plugin's pane with a `chat-home.open-pane` action instead. |
| `file-picker`, `file-download` | `ui.filePicker(options)`, `ui.fileDownload(id)` | Require `or3-portable-files-v1`; see [portable file controls](/documentation/plugins/plugin-sdk#portable-file-controls). |
| `keypad`, `audio.recorder`, `pane` | `ui.keypad`, `ui.audioRecorder`, `ui.pane` | Feature-gated; see [Add features](/documentation/plugins/add-features). |

## Limits

- Text values are limited to 8 KiB and IDs to 64 characters (`A–Z`, `a–z`, `0–9`, `_`, `.`, `:`, `-`).
- Tables and lists hold up to 200 rows.
- Unknown node types and out-of-range values are rejected with a message naming the field.
