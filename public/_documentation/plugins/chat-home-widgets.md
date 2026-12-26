# Chat home widgets

Workspace owners arrange the start screen of new chats with headings, artwork, shortcuts, and widgets from installed plugins. A widget is a tile that a plugin supplies. Owners add it from **Customize start screen**, choose its width and settings, and publish it for every member of the workspace.

There are two kinds of widget:

| | Portable widget | Trusted Vue widget |
| --- | --- | --- |
| Package | `isolated-client` | `trusted-host` (reviewed code) |
| Declared in | `chatHomeWidgets` in the manifest | `context.ui.registerChatHomeWidget()` during setup |
| Drawn by | OR3, from a [portable UI](/documentation/plugins/portable-ui) tree | Your Vue component |
| Look | The active theme; you choose structure and intent | Fully yours: layout, CSS, motion, any component |
| Runs in | A contained runtime with no access to the page | The host page, with the host's trust |
| Editor preview | The manifest's static `preview` tree | Your component with `preview: true` |

Start with a portable widget. Choose a trusted Vue widget only when the portable building blocks cannot express the design, such as charts, custom drawing, or animation, and the package can go through trusted-host review.

Trusted Vue widget registration requires SDK 2.3.0 or later and an OR3 host that supports it. Both kinds require the `ui.pane.register` permission. Keep widget IDs stable: published layouts store the plugin ID and widget ID, and a removed ID leaves an unavailable tile.

## Portable widgets

### 1. Declare the widget

Add up to 16 entries to `chatHomeWidgets` in `or3.manifest.json`:

```json
{
  "trust": "isolated-client",
  "requestedGrants": ["ui.pane.register"],
  "chatHomeWidgets": [
    {
      "id": "team-status",
      "label": "Team status",
      "icon": "lucide:users",
      "preferredColumns": 1,
      "kind": "view",
      "preview": {
        "title": "Team status",
        "nodes": [
          { "type": "heading", "text": "Today", "meta": "3 people" },
          { "type": "text", "text": "Who's around and what they're on." }
        ]
      },
      "settings": [
        {
          "id": "scope",
          "label": "Show",
          "choices": [
            { "value": "everyone", "label": "Everyone" },
            { "value": "online", "label": "Online only" }
          ]
        }
      ]
    }
  ]
}
```

| Field | Rules |
| --- | --- |
| `id` | Starts with a lowercase letter, then lowercase letters, digits, `-`, or `_`; up to 64 characters. |
| `label` | Up to 100 characters. Shown in the widget picker. |
| `icon` | A Lucide icon such as `lucide:users`. |
| `preferredColumns` | `1` or `2`: the columns the widget takes when an owner adds it. |
| `kind` | `view` renders live UI. `action` is a card that runs your code when clicked. |
| `preview` | A static tree with optional `title` and `nodes`, using only `text`, `heading`, `badge`, `divider`, `table`, `list`, `progress`, `stack`, `box`, `columns`, and `column`. |
| `settings` | Up to 5 owner choices, each with up to 12 `{ value, label }` choices. IDs and values follow the `id` rules. |

OR3 shows the preview in the widget picker, in the start screen editor, in **Preview**, and while the live view loads. Opening Customize keeps the live widget mounted behind the editor. The sample sends no plugin requests. Closing Customize returns to the same live view unless the placement or its access changed.

Run `or3-plugin validate dist` before sharing a package. The SDK and host check the same node fields and UI tree limits. A text node, for example, needs a string in `text` even in a static preview.

### 2. Render each placement

OR3 sends `runtime.chat-home-widget` requests to your worker. A layout can place the same widget several times, and each placement gets its own `viewId`.

```js
import { createPortablePlugin, defineOr3Plugin, ui } from '@or3/plugin-sdk';
import manifest from './or3.manifest.json';

const people = [
    { name: 'Ana', online: true, task: 'Billing review' },
    { name: 'Sam', online: false, task: 'Design sync' },
    { name: 'Lee', online: true, task: 'Release notes' },
];

function viewFor(state) {
    const shown = state.scope === 'online' ? people.filter(person => person.online) : people;
    return {
        title: 'Team status',
        nodes: [
            ui.heading('Today', { meta: shown.length + ' people' }),
            ...shown.map((person, index) => ui.item({
                id: 'person-' + index,
                label: person.name,
                description: state.compact ? undefined : person.task,
                badges: person.online ? [{ label: 'Online', tone: 'success' }] : [],
                action: 'ping:' + index,
            })),
            ui.button('open', 'Open team', 'chat-home.open-pane'),
        ],
    };
}

export default createPortablePlugin(defineOr3Plugin({
    manifest,
    setup(context) {
        const views = new Map();

        context.onRequest('runtime.chat-home-widget', ({ phase, viewId, width, settings }) => {
            if (phase === 'unmount') { views.delete(viewId); return { ok: true }; }
            if (phase === 'action') return { openPane: true }; // `kind: "action"` widgets only
            const state = views.get(viewId) ?? {};
            state.compact = width === 'compact';
            state.scope = settings?.scope ?? 'everyone';
            views.set(viewId, state);
            context.render(viewFor(state), viewId);
            return { ok: true };
        });

        context.onRequest('runtime.ui-event', ({ action, viewId }) => {
            const state = views.get(viewId);
            if (!state || typeof action !== 'string') return { ok: false };
            if (action.startsWith('ping:')) { /* update state */ }
            context.render(viewFor(state), viewId);
            return { ok: true };
        });
    },
}));
```

| Phase | When | Your response |
| --- | --- | --- |
| `mount` | A placement appears, or its width or settings change. | Store state by `viewId`, call `context.render(view, viewId)`, and return `{ ok: true }`. |
| `unmount` | The placement leaves the screen. | Release that view's state. |
| `action` | A member clicks a `kind: "action"` widget. | Return `{ openPane: true }` to open the plugin's registered pane. |

`width` is `compact` when the tile is narrower than 360px; otherwise it is `regular`. `settings` holds only the owner's choices that your manifest still declares.

An event action named `chat-home.open-pane`, or starting with `chat-home.open-pane:`, opens your plugin's pane after the event succeeds. Use the suffix to tell the pane what to show. `context.render(view)` without a `viewId` updates the pane.

The [Workspace Calendar example](https://github.com/Saluana/or3-chat/tree/or3-cloud/examples/plugins/workspace-calendar) shows two independent placements, a compact agenda chosen by width or setting, and a pane that opens on the selected day.

## Trusted Vue widgets

A trusted-host package can register its own Vue component as a widget. OR3 mounts the component inside the start screen tile and passes it four props. Everything inside the tile is yours.

### 1. Request the permission

```json
{
  "trust": "trusted-host",
  "runtime": { "client": { "entry": "client.mjs", "format": "esm", "isolation": "host" } },
  "requestedGrants": ["ui.pane.register"]
}
```

Trusted widgets are not listed in `chatHomeWidgets`; that manifest field is for portable packages only.

### 2. Register the component during setup

```js
import { defineOr3Plugin } from '@or3/plugin-sdk';
import manifest from './or3.manifest.json';
import TeamPulse from './TeamPulse.vue';

export default defineOr3Plugin({
    manifest,
    setup(context) {
        const widget = context.ui.registerChatHomeWidget({
            id: 'team-pulse',
            label: 'Team pulse',
            icon: 'lucide:activity',
            preferredColumns: 2,
            settings: [{
                id: 'goal',
                label: 'Daily goal',
                choices: [
                    { value: 'normal', label: '10 check-ins' },
                    { value: 'high', label: '20 check-ins' },
                ],
            }],
            component: TeamPulse,
        });
        context.onCleanup(() => widget.dispose());
    },
});
```

`id`, `label`, `icon`, `preferredColumns` (optional, default `1`), and `settings` follow the same rules as portable widgets. The call throws if the package lacks `ui.pane.register`, if a field is invalid, or if the plugin already registered that ID. The widget appears only in the workspace where the plugin is active and disappears when the plugin is disabled.

### 3. Build the component

```vue
<script setup lang="ts">
import { computed, ref } from 'vue';
import type { PluginChatHomeWidgetProps } from '@or3/plugin-sdk';

const props = defineProps<PluginChatHomeWidgetProps>();
const checkIns = ref(props.preview ? 12 : 3);
const goal = computed(() => props.settings.goal === 'high' ? 20 : 10);
</script>

<template>
    <section class="pulse" :data-width="width" aria-label="Team pulse">
        <h3>{{ preview ? 'Team pulse (sample)' : 'Team pulse' }}</h3>
        <p><strong>{{ checkIns }}</strong> of {{ goal }} check-ins</p>
        <button v-if="!preview" type="button" @click="checkIns++">Check in</button>
    </section>
</template>

<style scoped>
.pulse {
    padding: 18px;
    border-radius: calc(var(--md-border-radius, 10px) * 2);
    color: var(--md-on-primary-container);
    background: linear-gradient(135deg, var(--md-primary-container), var(--md-surface));
}
.pulse[data-width='compact'] strong { font-size: 22px; }
</style>
```

| Prop | Type | Meaning |
| --- | --- | --- |
| `placementId` | `string` | Stable for one placement. Key any per-placement state by it. |
| `width` | `'compact' \| 'regular'` | `compact` when the tile is narrower than 360px. |
| `settings` | `Record<string, string>` | The owner's choices, limited to the settings and choices you declared. |
| `preview` | `boolean` | `true` in the editor and its **Preview**. Show sample content and make no changes. |

The trusted build bundles Vue single-file components and their styles. OR3 attaches the stylesheet with the activation and removes it on cleanup. Import `vue` and `@or3/plugin-sdk` as host singletons, never app aliases or Nuxt auto-imports. A shared [trusted UI kit](/documentation/plugins/plugin-sdk#trusted-sdk-21-capabilities) is available for OR3's own buttons, inputs and icons.

### Keep it at home in every theme

A trusted widget can look like anything, which means it can also clash with the theme an owner picked. To fit in:

- Use theme tokens such as `--md-surface`, `--md-primary`, `--md-on-surface`, and `--md-border-radius` instead of fixed colors and radii, so the widget follows light and dark mode and square themes.
- Fill the tile's width and let your content set the height. Handle `compact`.
- Keep keyboard focus visible, label controls, and respect `prefers-reduced-motion`.
- Never write data while `preview` is `true`.
- Read and write workspace data only through `context` clients, so permissions and workspace scope still apply.

## What members and owners see

- **Loading** — While OR3 checks widget availability, placeholder bars appear and screen readers announce “Loading widget…”. A portable view then shows its dimmed, inactive manifest preview until the plugin renders the live view.
- **Errors:** a portable widget that fails to start shows "The widget could not start.", and a Vue component that throws shows "This widget could not load." Both offer **Try again**.
- **Unavailable:** if the plugin is disabled or removed, members no longer see the tile. Owners see "This app is no longer available." with **Replace** and **Remove**.
- **Access:** every activation uses the viewing member's permissions, so a widget never shows data that member cannot read.

## Test a widget

- Use `createPortableTestHost` from `@or3/plugin-sdk/testing` to activate a portable package and call its request handlers, including `runtime.chat-home-widget`.
- `PluginTestHost` records a trusted `registerChatHomeWidget` call and validates its definition.
- Before publishing, install the package in a disposable workspace: add the widget, change its width and settings, publish, and check it as a member, in light and dark mode, and on a phone.
