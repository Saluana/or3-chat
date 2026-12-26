# Add features to your plugin

Start with [Build your first plugin](/documentation/plugins/first-plugin). The recipes below extend
its portable app; the last section covers trusted-host integrations. Before
adding a capability, declare its permission in the authoring configuration,
regenerate descriptors, and review the new access in the local host.

## Build a workspace interface

Use `definePortableUi()` and `ui` from `@or3/plugin-sdk`. The host renders text,
Markdown, forms, lists, tables, progress, and buttons with its own theme. It does
not accept plugin HTML, CSS, Vue components, or DOM handlers in portable views.

Inside `setup(context)`, render a list with a matching navigation view:

```js
context.features.require('or3-portable-workspace-v1');
context.render(definePortableUi({
    key: 'inbox',
    title: 'My list',
    navigation: [
        ui.item({ id: 'inbox', label: 'Inbox', action: 'navigation.open:inbox' }),
    ],
    nodes: [
        ui.heading('Inbox'),
        ui.item({ id: 'first', label: 'My first item', action: 'select:first' }),
    ],
}));
context.onRequest('runtime.ui-event', async ({ action }) => {
    // Handle navigation.open:inbox or select:first here, then render the new view.
    return { ok: true };
});
```

Add `or3-portable-workspace-v1` to `authoringConfig.features`. Navigation is
shown in the sidebar; `nodes` is the workspace content. The host supplies the
pane, sidebar registration, and dashboard entry. `navigation.open:` actions
also open or focus the plugin's workspace tab after the plugin handles them.
Installed plugins are listed in the plugin library (the rail's Plugins button,
or More → Plugins on phones) and appear on the side rail only when the user pins
them. When the navigation has exactly one entry, the sidebar would only repeat
that link, so opening the plugin from the library or its pin opens or focuses
its tab directly. Two or more entries, or no navigation, open the plugin's
sidebar; the library marks such plugins with a chevron. Set `libraryCategory`
in the manifest to choose the plugin's library group.

For a main view and inspector, use a `columns` node with `layout: 'workspace'`
and `column` children. The content and inspector scroll separately; on a narrow
pane the inspector becomes a drawer. Split views currently share the activation's
selection, rather than providing independent per-list tabs.

Use stable field IDs. A render preserves typed values; return `fieldValues` from
an interaction to replace them intentionally. Changing the view `key` resets
field state. Text fields and text areas can declare `onChange` for debounced live
results. Select fields dispatch their declared action immediately. Field actions
must name a plugin handler. Use an explicit button for reserved `host.*` actions.
Pending edits stop dispatching when the activation ends. Keep lists and
results bounded. Every `result` block gets a host **Copy** button with visible and
announced feedback.

### Show colors, gradients and shadows

Hosts that advertise `or3-portable-visual-v1` render exact color previews and
two extra fields. Add the feature to `authoringConfig.features` and call
`context.features.require('or3-portable-visual-v1')` before rendering them;
older hosts then refuse the package instead of dropping the controls.

```js
ui.colorField('start', 'Start color', { value: '#ef4444', onChange: 'change' });
ui.range('blur', 'Blur radius', { min: 0, max: 100, step: 1, unit: 'px', value: '24', onChange: 'change' });
ui.gradient('Red to blue', 90, [{ color: '#ef4444' }, { color: '#3b82f6', position: 100 }]);
ui.shadow('Example card', [{ x: 0, y: 8, blur: 24, spread: -4, color: '#0f172a', opacity: 0.18 }], { surface: 'light' });
ui.swatch('#3366cc', 'Base', { description: 'Primary' });
ui.swatch('#ffffff', 'Large sample text', { textColor: '#1e293b', description: 'Body text sample' });
```

- `field.color` pairs a native color picker with an editable hex field. The field
  value is the typed string; the picker writes `#rrggbb`. While dragging, the
  declared action is raised about every 40 ms.
- `field.range` pairs a slider with an exact number input. Typed values outside
  `min`–`max` are kept; only the slider is clamped.
- `swatch` is a color chip that copies its hex value. With `textColor` it is a
  text sample (label at 24 px, description at 16 px) for contrast previews.
- `gradient` draws a linear-gradient preview from 2–8 stops; `shadow` draws an
  example card wearing 1–4 box-shadow layers on the theme, a light or a dark stage.

Colors must be 6-digit hex values. Shadow values are bounded to ±500 px (blur
0–500) and opacity 0–1. The host builds the CSS from these validated values; a
plugin cannot pass CSS text, HTML or style attributes.

## Save application data

Use settings for configuration declared by your setup schema, and storage for
app data such as items or presets. Add `storage.read` to `dataScopes`,
`storage.write` to `writes`, and both to `baseManifest.requestedGrants`.

```js
const record = await context.storage.getRecord('draft');
if (!record.ok) throw new Error(record.error.message);

const saved = await context.storage.set('draft', { text: 'My draft' }, {
    ifRevision: record.value.revision,
});
if (!saved.ok) {
    // Show the refusal. A conflict means another writer changed the record.
    context.render(definePortableUi({ nodes: [ui.text(saved.error.message)] }));
}
```

`getRecord()` includes a revision even for an absent/deleted value. Use that
revision for a conditional update; use `ifRevision: null` only for a new name
that has no retained revision. Re-read after a conflict instead of overwriting
another writer. [SDK storage reference](/documentation/plugins/plugin-sdk#storage) documents quotas
and paging. Saved values belong to the plugin and workspace. Do not import Dexie
or use browser storage directly from the sandbox.

## Expose a chat tool

Add `tools.register.client` to `requestedGrants`. In `setup(context)`:

```js
const name = `${context.pluginId.replace(/[^a-z0-9]/g, '_')}_count_words`;
context.onRequest('runtime.tools', () => [{
    type: 'function',
    function: {
        name,
        description: 'Count words in supplied text.',
        parameters: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false,
        },
    },
}]);
context.onRequest('runtime.tool', (params) => {
    if (params.name !== name) throw new Error('Unknown tool');
    const text = typeof params.args?.text === 'string' ? params.args.text.trim() : '';
    return { words: text ? text.split(/\s+/).length : 0 };
});
```

Open chat settings, enter the plugin's tool group, and enable the tool before
asking the model to use it. Tools start disabled. The host chooses their group
from the reviewed plugin name. A catalog has at most 32 tools; names use the
normalized plugin prefix, contain letters/digits/underscores, and are at most
64 characters. Disable, update, and workspace teardown remove the registrations.
This recipe counts supplied text; it does not grant access to arbitrary documents.

For trusted host `chat.tool.client` contributions, the host reserves `definition.operation` for supported integrations such as [managed media tools](/documentation/plugins/or-media#integration). Omit this field for ordinary chat tools.

### Offer a tool to Home

An eligible `runtime.tools` entry can include a top-level `widget` policy. For example, the counter above can declare `widget: { mode: 'read', outputSchema: { words: 'number' } }`. Portable tools still need an enabled host registration and the current workspace grant. Selecting a tool for one chat alone does not enable a disabled registration on Home. File transfers, recording metadata and tools requiring explicit chat opt-in are excluded. Portable reads and actions require individual confirmation on published Home by an owner or editor. A portable read never runs on a timer. See [Home tool registration](/documentation/utils/tool-runtime#home-tool-registration).

## Work with a document

Add `documents.read` to `dataScopes` and `requestedGrants` for selected context.
Add `documents.write` to `writes` and `requestedGrants` only if you also offer a
host-approved write. In the profile configuration, add a first action such as:

```js
firstAction: {
    operationId: 'documents.read',
    label: 'Count selected words',
    usesSampleContext: true,
    samplePath: 'samples/example.md',
},
```

Create that sample file in the package. A real selection takes precedence;
the sample is used when there is no selection. Without `samplePath`, an action
requiring context needs a selection. Missing declared samples fail validation.

Handle the first action through the same UI request channel:

```js
context.onRequest('runtime.ui-event', (params) => {
    if (params.action !== 'host.first-action.run') return { ok: true };
    const text = typeof params.context?.content === 'string' ? params.context.content : '';
    const words = text.trim() ? text.trim().split(/\s+/).length : 0;
    context.render(definePortableUi({ nodes: [ui.result('Word count', String(words))] }));
    return { ok: true };
});
```

Use one `runtime.ui-event` handler that branches on action if your plugin also
has forms; a second registration for the same method replaces the first.
Open the plugin and use its first-action control. Configure checks readiness
and prepares the handoff; the running plugin surface executes the interaction.
The host validates the selected context against the live activation and approved
read permission before passing text to the worker.

To offer **Create new document**, add the write permission described above and
replace the word-count handler with this one:

```js
let output = null;
context.onRequest('runtime.ui-event', (params) => {
    if (params.action === 'host.document.create') {
        return output ?? { title: '', content: '' };
    }
    if (params.action !== 'host.first-action.run') return { ok: true };
    const text = typeof params.context?.content === 'string' ? params.context.content : '';
    const words = text.trim() ? text.trim().split(/\s+/).length : 0;
    output = { title: 'Word count', content: `Word count: ${words}` };
    context.render(definePortableUi({ nodes: [
        ui.result(output.title, output.content),
        ui.button('create', 'Create new document', 'host.document.create'),
    ] }));
    return { ok: true };
});
```

The reserved button action starts a host-owned write. The host asks your handler
for `{ title, content }`, validates it, and performs the write after the user
clicks. Return the same content you previewed, rather than recomputing it during
the write. An empty payload is refused.

`host.document.replace` uses the same payload shape, but requires a selected
document and a confirmation of the frozen content. `host.chat.continue` creates
a chat handoff and also requires `documents.write` on this host. Study
`official-plugins/or3-document-utilities/client.mjs` for a complete transformation
and preview flow.

A `documents.write` permission does not expose a general document database or
allow a plugin to choose an arbitrary replacement target. Test both the sample
and a selected document, and confirm that canceling a replacement leaves the
document unchanged.

## Call an approved model

Portable model calls currently use the `network.http` permission. There must
also be host-configured models, prices, and a provider credential. The dedicated
local host does not require a key until you test a model-backed feature.

```js
const catalog = await context.ai.models();
if (!catalog.ok) throw new Error(catalog.error.message);
const model = catalog.value.models.find((entry) => entry.priced);
if (!model) throw new Error('No priced model is available.');

// Run this after an explicit user action, with prices shown in your view.
const completion = await context.ai.complete({
    model: model.id,
    prompt: 'Suggest a concise document title.',
    maxOutputTokens: 64,
});
if (!completion.ok) throw new Error(completion.error.message);
```

The host enforces allowlists, output limits, concurrency, and plugin-attributed
spend. Display refusals and provider costs. Never retry an uncertain paid call
without an explicit user action. [Connections](/documentation/plugins/connections) explains why a
connection cannot bypass this policy, and [Runtime and security](/documentation/plugins/runtime-and-security)
explains operator model configuration.

## Use trusted-host integrations

Choose `minimal-v2` with the [CLI](/documentation/plugins/plugin-sdk-cli) when custom Vue or host
integrations are required. Set `trust: 'trusted-host'` and client
`isolation: 'host'`. These packages run with the host's trust boundary and require
reviewed permissions and the host Vue import-map check.

For a useful command-palette command, request `commands.register` and register
the handler through the SDK inside `setup(context)`:

```js
const command = context.commands.register({
    id: `${context.pluginId}.hello`,
    label: 'Log a greeting',
    keywords: ['greeting'],
}, async () => {
    context.logger.info('Hello from my plugin');
    return { ok: true, value: null };
});
context.onCleanup(() => command.dispose());
```

Use `context.contributions.register()` with `ui.command-palette.post-source`
for searchable, non-deleted shared posts of your app's type. It requires
`ui.command-palette.register`; post aliases and indexed metadata are bounded.
The SDK [command-palette example](/documentation/plugins/plugin-sdk#command-palette) shows the shape.
Registering declarative command metadata alone does not supply a business-logic
handler. The current portable `createPortablePlugin()` adapter renders dashboard
card contributions only; do not copy trusted-host contribution examples into it.

For a Vue sidebar, request `ui.sidebar.register`, call
`context.ui.registerSidebar({ id, label, component })`, and dispose the returned
handle on cleanup. For a start screen widget with your own Vue component, request
`ui.pane.register` and call `context.ui.registerChatHomeWidget()`; see
[Chat home widgets](/documentation/plugins/chat-home-widgets#trusted-vue-widgets). Chat renderers use `chat.message.renderer`; editor extensions
use `chat.editor.extension`. Packages import `vue` and `@or3/plugin-sdk` as host
singletons, never app aliases or Nuxt auto-imports. Rebuild before packing and
verify that disabling removes every registration while retaining saved data.

See [Interactive tool cards](/documentation/plugins/tool-cards) for cards attached to tool calls, state, chat actions, embeds and browser qualification.

## Package-owned isolated panes

Choose an isolated pane when a package needs its own responsive layout, controls, and keyboard interactions. Add `or3-isolated-pane-v1` to the portable profile's required features and use the same isolated worker entry point as an ordinary portable plugin. The worker owns UI state, emits a tree of elements and a stylesheet, and handles named actions. OR3 patches the validated elements inside a script-disabled frame. Changing the layout or behavior requires rebuilding only your package.

This counter is a complete setup callback. Its only dependency is the public SDK.

```ts
import { ISOLATED_PANE_FEATURE, ui, type PortablePluginContext } from '@or3/plugin-sdk';

export function setup(context: PortablePluginContext) {
    context.features.require(ISOLATED_PANE_FEATURE);
    let count = 0;
    function render() {
        context.render({ title: 'Counter', nodes: [ui.pane({
            id: 'counter',
            stylesheet: 'main { padding: 1rem; color: var(--ui-text) } button { color: var(--ui-primary) }',
            tree: { tag: 'main', children: [
                { tag: 'h2', text: 'Counter' },
                { tag: 'output', attrs: { 'aria-live': 'polite' }, text: String(count) },
                { tag: 'button', text: 'Add one', events: { click: 'increment' } },
            ] },
        })] });
    }
    context.onRequest('runtime.pane', ({ id, action }) => {
        if (id !== 'counter' || action !== 'increment') throw new Error('Unknown action');
        count++;
        render();
    });
    render();
}
```

Use one pane node as the complete view. Supply sidebar navigation separately through the existing `navigation` array. Each element has a `tag`, optional stable sibling `key`, plain `attrs`, and either `text` or `children`. Use keys for reorderable rows and editable fields. The validator supports structural elements, headings, lists, labels, native buttons and single-line inputs. It rejects executable elements, HTML strings as markup, event-handler attributes, and resource URLs. Styles apply only to the frame. Use semantic `--ui-*` and `--md-*` tokens, and use media queries against the pane width, including split-screen layouts. Stylesheets are limited to 24,576 characters, trees to 256 elements and 10 nested levels. The existing whole-view wire budgets also apply.

Bind `events.click`, `events.input`, or a key such as `events.keys.Enter` to a worker action name. The `runtime.pane` handler receives `{ id, action, payload }`. The payload includes `fields` and `selections` indexed by input name (or ID). An input event also carries `field`, `value`, `selectionStart`, and `selectionEnd`. A mapped key sends `key` and consumes the native key event. A worker can set a text input's numeric `caret` attribute when inserting text, or set `select: true` on a newly displayed input to let the user copy its contents.

### Saving audio and playing workspace captures

The worker requests permission in its manifest. Its pane attaches a media operation to a control. Start, open for playback, and download also ask for confirmation from the host when the user clicks. The browser may separately prompt for microphone access. Capture requires HTTPS or localhost and a writable workspace. The host owns the device, file transactions, and playback stream. The plugin owns its buttons, timer, recording library, names, error display, and chat tools.

```ts
const record = {
    tag: 'button', text: 'Record interview',
    events: { media: {
        action: 'capture.start',
        payload: { maxDurationMs: 90000, saveMode: 'automatic' },
        fields: { filename: 'interviewName' },
        then: 'capture.result',
    } },
};
```

The host sends the named completion action to `runtime.pane` with a `PluginResult` in `payload.result`. Check `result.ok` and surface refusals to the user. With `media.microphone.record`, a pane can start, pause, resume, stop and inspect a capture. In review mode the user can save or discard the take. A failed save can be retried or downloaded. In automatic mode, stopping or reaching the configured limit saves the file. The maximum is five minutes. With `media.captures.play`, use `playback.open` with a capture ID, then pause, resume, seek, check status or close. The SDK exports `PaneMediaOperations`, `PaneCaptureStatus`, and `PanePlaybackStatus` for the payloads and responses. Closing the pane releases its device and playback resources.

For live progress add `events.poll: { action: 'capture.status', intervalMs: 250, then: 'capture.tick' }` to a visible element while active. Removing it cancels the timer. Only capture and playback status can be polled. With `media.captures.metadata.read`, the worker can also call `context.media.listCaptures({ limit: 10 })` or look up one workspace file with `{ id }`. Results contain file ID, name, MIME type, byte size, creation time and duration in milliseconds. The default and maximum list size is 20. The same call works inside an explicitly enabled chat tool. A user shares audio with a compatible model by attaching the saved file from Files.

Use `createPortableTestHost` from `@or3/plugin-sdk/testing` to validate a rendered tree and invoke its worker handlers. Use an installed browser fixture to verify focus, mobile layout, theme changes, actual permissions, Files persistence and playback. Custom Vue components that require executing in the host page still use the separate reviewed trusted-host contract.

## Keypads and microphone recording

For a calculator-style editor, require `or3-portable-keypad-v1` and return `ui.keypad(options)` from your pane. The host renders the expression, result, accessible keys and optional secondary layout. The worker owns evaluation and history. Use the same evaluator in your chat tool so keyboard input, buttons and model calls agree. Declare `requiresChatOptIn: true` on a tool to require an explicit selection in each chat.

For recording, require `or3-portable-audio-recorder-v1`, request `media.microphone.record`, and render `ui.audioRecorder()`. The host requests the microphone on a user gesture, captures a maximum of five minutes per clip, and saves a mono WAV in the current writable workspace. Serve the host over HTTPS or localhost. Closing the pane ends an unfinished capture. The recorder offers retry and download if saving fails.

A client tool can declare `recordingMetadata: true` with the `recordings.metadata.read` and `tools.register.client` grants. The host enforces chat opt-in and returns up to 20 recent active recordings, or one by workspace file ID. The result contains ID, name, creation time, duration, MIME type and size. To share the sound itself, the user selects **Ask in chat** on the recording in Files and chooses a model with audio input.
