# SDK reference

`@or3/plugin-sdk` is the authoring package for installable workspace plugins.
Start with [Build your first plugin](/documentation/plugins/first-plugin) for a running example.
This page describes methods supported by the current host, their permissions,
and how to handle results.

Existing External Agents 0.1.1 data needs the Cloud 0.1.77 cutover migration before upgrading to a host where that migration is retired. Activate External Agents 0.2.0 on the cutover host first; new installations use scoped storage directly.

## Define and activate

`defineOr3Plugin({ manifest, setup })` defines a package. Trusted-host entries
export that definition; the reviewed host supplies `setup(context)`. Portable
entries can pass `{ manifest, setup }` directly to `createPortablePlugin()`. Its setup callback receives the typed `PortablePluginContext` after the host bootstraps the worker.

```js
import { createPortablePlugin, definePortableUi, ui } from '@or3/plugin-sdk';
// manifest is your complete exported package manifest.
export default createPortablePlugin({
    manifest,
    setup(context) {
        context.render(definePortableUi({ nodes: [ui.text('Hello')] }));
    },
});
```

Identity, workspace, generation, features, and grants come from the host.
Do not construct a production context or set identity on outbound requests.
`context.features.has(id)` checks a feature; `require(id)` throws if it is missing.
The host supplies the portable release version and fixes trust to
`isolated-client`. Older hosts without a version report `unknown`. Use
`onCleanup()` for local teardown. Disabling, restarting or unloading a portable
worker can terminate it immediately, even during an ordinary shutdown. Save
important state before shutdown. The host removes portable registrations.

The portable log panel keeps the latest 50 messages. It accepts up to 20 per
second and retains the level and first 2,000 characters. Extra context objects
are discarded. Keep credentials and private data out of messages.

## Supported operations

Permissions listed here still require workspace approval and runtime eligibility.
A namespace in the SDK type definitions does not prove the operation is supported.

| Operation | Required permission | Portable | Trusted host |
| --- | --- | --- | --- |
| `settings.get(key)`, `list()` | `settings.read` | Yes | Yes |
| `settings.set(key, value)`, `delete(key)` | `settings.write` | Yes | Yes |
| `storage.get(key)`, `getRecord(key)`, `list(prefix?)`, `listPage(options?)` | `storage.read` | Yes | Yes |
| `storage.set(key, value, options?)`, `delete(key)` | `storage.write` | Yes | Yes |
| `render(view)`, `onRequest(method, handler)` | Live portable activation; downstream actions enforce their own grants | Yes | Use Vue/host registrations |
| `ui.pane({ id, tree, stylesheet? })` | Feature `or3-isolated-pane-v1` | Package-defined UI and worker actions | Use Vue pane registrations |
| Pane `events.media` capture / playback operations | `media.microphone.record` / `media.captures.play` | User controls in a mounted pane | — |
| `media.listCaptures({ id?, limit? })` | `media.captures.metadata.read` | Yes, current workspace | — |
| Dashboard `contributions.register()` with `ui.dashboard.card` | `ui.dashboard.register` | Host-rendered view only | Use a qualified host surface |
| `ui.registerSidebar()`, `ui.registerPane()` | `ui.sidebar.register` / `ui.pane.register` | No generic adapter; host registers portable surfaces automatically | Yes |
| `workspace.id` | Activation identity | Yes | Yes |
| `workspace.onChange(listener)` | `workspace.read` | No | Yes |
| `workspace.connections.status/list`, `events.on('connections.changed', listener)` | `workspace.connections.read` | No | Yes, list includes access tokens |
| `workspace.connections.remove` | `workspace.connections.manage` | No | Yes, where Connect is enabled |
| Chat reads and scoped message writes | `chat.read`, `chat.message.write` | No | Yes, see below |
| Toast notifications | `ui.toast` | No | Yes |
| `files.pick()` | `files.pick` admitted for older trusted packages | No | Returns `unsupported` |
| `panes.open(input)` | `panes.open` | No generic adapter | Yes |
| `commands.register(definition, handler)` | `commands.register` | No generic adapter | Yes |
| Post-source contribution | `ui.command-palette.register` | Not via `createPortablePlugin().contributions` | Yes |
| Chat tools via `runtime.tools` / `runtime.tool` | `tools.register.client` | Yes | Use the package's qualified tool surface |
| `ai.models()`, `ai.complete({ model, prompt, maxOutputTokens? })` | Portable `network.http`; trusted catalog `ai.models`, completion `ai.provider` | Yes, governed calls | Cloud completion uses server-selected billing; local trusted code uses `ai.provider()` |
| `hooks.onAction()` / `onFilter()`, including [tool calls and async MCP job completion](/documentation/hooks/reference#tool-calls-and-asynchronous-results) | `hooks.register` | No | Yes |
| `activity.registerSource()` | `activity.register` | No | Yes |
| Chat renderer / editor contribution | `chat.message.renderer` / `chat.editor.extension` | No Vue objects | Yes |
| Secret, file, HTTP, and SSE clients | Corresponding `secrets.*`, `files.*`, `network.http`, `network.stream` | Use connection/host action protocols | Qualified trusted adapters |
| `files.catalog.list/get` | `files.catalog.read` | No | Yes |
| `files.catalog.save/update/enableText/remove` | `files.catalog.write` | No | Yes |
| `files.registerAction()` | `files.actions.register` + `files.catalog.read` | No | Yes |

The current host does not qualify `chat.create`, `workspace.switch`,
`events.register`, `commands.run.public`, `ui.card.register`, `ui.action.register`,
`ui.confirm`, `ui.progress` or the standalone `ai.complete` grant. Portable
workers can receive the host's `settings.changed` event through the lower-level
client. Generic `context.events.on()` subscriptions are unavailable there.
Portable document writes and chat handoffs use host UI actions.
An unqualified requested grant blocks review instead of enabling a typed method.

The qualification registry is maintained in
`server/admin/plugins/v2-host-capabilities.ts`. Host-specific integrations in
first-party trusted packages do not establish public support for other packages.

## Results and refusals

Asynchronous SDK methods return a result:

```ts
type Result<T> =
    | { ok: true; value: T }
    | { ok: false; error: { code: string; message: string; retryable: boolean } };
```

```js
const saved = await context.settings.set('greeting', 'Hello');
if (!saved.ok) {
    context.logger.warn(saved.error.message, { code: saved.error.code });
    return;
}
```

Use `pluginOk(value)` and `pluginError(code, message)` for your own SDK handlers.
Synchronous registrations return a handle with `dispose()` and throw on refusal;
wrap optional registrations in `try/catch`. Unsupported default adapters throw
an error with code `unsupported`; unsupported asynchronous methods return that
code in their result. Namespace presence is not a capability check.

The lower-level `PortableClient.call()` has a wire result of
`{ ok: true, result }` or `{ ok: false, code, message }`. Do not confuse it with
SDK `value`/`error`. SDK wrappers map transport refusal codes to SDK error codes;
for example `grant-denied` becomes `permission-denied` and `budget-exceeded`
becomes `quota-exceeded`. Preserve actionable errors in the UI. Never
automatically retry an uncertain paid call or external write.

Network failures return retryable `network-error` and deadlines return
`timeout`. Backpressure maps to retryable `host-unavailable`. Unknown failures
return `internal`. Safe refusal details such as a conflicting revision can
appear in `error.details`. Unknown trusted model limits are omitted.

The portable SDK sends up to eight calls at a time per transport and queues
up to 1,000 more in arrival order. Pass `{ signal, deadlineMs }` as the third
argument to `client.call()` to cancel a request or limit its total wait,
including queue time. An expired queued call never reaches the host.

## Settings

```ts
get(key): Promise<Result<JsonValue | null>>
list(): Promise<Result<Record<string, JsonValue>>>
set(key, value): Promise<Result<void>>
delete(key): Promise<Result<void>>
```

Values are JSON and scoped to the plugin's workspace configuration. Setup saves
validate against declared fields/schema. Required values must be supplied before
readiness; optional fields remain configurable. User-scoped setup fields are
currently refused. Secret fields do not belong in ordinary settings.

Setup settings are associated with the selected package digest. Staged updates
use a separate candidate configuration; runtime writes resolve the running
version and validate its live activation. A conflict or stale activation must
be surfaced rather than treated as a successful save.

## Storage

Trusted and portable runtimes use separate storage namespaces and settings
stores. A trust change leaves the previous records in place. The new runtime
cannot see them and there is no automatic migration. Plan an explicit export
and import before switching. In trusted storage, when dotted plugin IDs
overlap, the most specific installed plugin owns its namespace.

```ts
get(key): Promise<Result<JsonValue | null>>
getRecord(key): Promise<Result<{ value: JsonValue | null; revision: number;
    sizeBytes: number; updatedAt: number }>>
set(key, value, { ifRevision? }?): Promise<Result<void>>
delete(key): Promise<Result<void>>
list(prefix?): Promise<Result<readonly StorageListEntry[]>>
listPage({ prefix?, cursor?, limit? }?): Promise<Result<StoragePage>>
```

`StorageListEntry` contains `key`, `sizeBytes`, `updatedAt`, and optional
`revision`. A page contains `entries` and optional `nextCursor`. Continue with
that opaque cursor until it is absent. A page and the older `list()` are capped
at 200 entries; use pages for larger collections.

`ifRevision` is an optional non-negative safe integer or `null` for creation
when no record exists. Deleted keys retain revisions. `getRecord()` returns
that revision even when the value is absent, so a stale pre-delete write cannot
match a recreated value. Re-read after conflicts and decide how to merge.

Each portable stored value is capped at 32 KiB. Aggregate limits are 1000 live
keys and 1 MiB of live values per plugin/workspace,
enforced atomically. A separate 10,000 retained-name cap includes tombstones.
Deleting releases live-value usage, but retains the name/revision; existing
names remain reusable at that cap. These are local admission limits across
materialized and synced rows, not a global reservation across offline devices.
Storage is host-mediated; plugin code should not import database tables.

## Portable UI and requests

A portable stack with `direction: 'row'` can set `gridColumns` to an integer
from 2 to 7 for aligned, equal-width tracks. The calendar example uses seven
tracks for weekday headers and dates. An ordinary `ui.row()` wraps its contents.

`context.render(definePortableUi({ title?, key?, navigation?, nodes }))` sends
validated UI data to the host, which draws it in the active theme. The
[portable UI reference](/documentation/plugins/portable-ui) lists every node,
helper, field, and styling option. `ui.openDocument()` performs authorized
document navigation. The `ui.openPane()` node is not rendered yet because the
portable renderer has no pane-ID mapping; a chat home widget opens its plugin's
pane with a `chat-home.open-pane` action instead.

`context.onRequest('runtime.ui-event', handler)` receives actions and form values.
Return `{ ok: true, fieldValues: { fieldId: newValue } }` to explicitly replace
fields. One handler should dispatch your actions. `runtime.tools` returns the
chat-tool catalog; `runtime.tool` handles `{ name, args }`. See the
[recipes](/documentation/plugins/add-features) for complete examples and permission changes.

### Portable file controls

Require `or3-portable-files-v1` before rendering `ui.filePicker({ accept, multiple })`
or `ui.fileDownload(id)`. Use MIME types, image/audio/video wildcards, or dot-prefixed
extensions. The host mediates the chooser and transfers at most 10 files and
20 MiB total per run. An output can contain up to 20 MiB.

| Grant | Action |
| --- | --- |
| `files.import.local` | Choose and read files from the current device |
| `files.export.local` | Download an output from the pane |
| `files.read.workspace` | Use chosen saved originals or resolve authorized chat references |
| `files.export.workspace` | Save an opted-in chat tool's output in Workspace Files |

The host sends `PORTABLE_FILE_METHODS.begin` with a transfer ID, source, and
file metadata. It follows with sequential base64 `chunk` requests containing
the file index and byte offset. It issues `select` to commit a pane selection
or `discard` to clear a failed transfer. A chat invocation receives the completed
`fileTransferId` with its regular arguments. An export has a result ID and
serves metadata first, then bounded chunks by offset upon request. The
workspace, activation, and grants are checked throughout each transfer.

In chat, an operator enables the tool for the conversation. The host resolves
ordered `fileIds` from the current user turn's attachments (`attachment:1`,
`attachment:2`, and so on) or saved file IDs explicitly included in that message.
The tool returns the catalog ID for its output in Workspace Files. The host
enforces normal workspace file permissions and storage policy for that save.

Local selection and download can continue in the current loaded worker while
a verified workspace is offline. Cloud file access and chat resume after
session revalidation.

## Command palette

For a trusted-host command with a handler, use `context.commands.register()`;
see [Add features](/documentation/plugins/add-features#use-trusted-host-integrations).
For a searchable shared-post collection, register this SDK contribution:

```js
const source = context.contributions.register({
    kind: 'ui.command-palette.post-source',
    id: 'notes-source',
    definition: {
        id: 'notes-source',
        label: 'Plugin notes',
        postType: 'my-plugin-note',
        categoryId: 'plugin-note',
        filterAliases: ['note'],
        metaKeys: ['completed'],
        openTarget: { kind: 'pane-app', appId: 'my-plugin-notes' },
    },
});
context.onCleanup(() => source.dispose());
```

This needs `ui.command-palette.register` and an actual registered target pane.
IDs/categories are lowercase alphanumeric with hyphens. Aliases are globally
unique, 2–32 characters; metadata is an allowlist of at most 16 scalar keys.
Internal revision post types are forbidden. Search is local to the active
workspace over non-deleted posts; this does not expose a raw Dexie handle or a
remote search provider. Disable removes the source and aliases.

A trusted `ui.command-palette.command` contribution needs
`ui.command-palette.register` and a definition with `id`, `label` and a
`handler({ commandId, signal })` returning a plugin result. Omit `handler` to
show a command you already registered with `commands.register` under that id. Dashboard,
sidebar and pane contributions require a Vue `component`. The portable
adapter accepts only dashboard cards with a host-rendered view.

## Testing host compatibility

For worker-only TypeScript, annotate the parameter as `setup(context: PortableSetupContext)`
to catch trusted-only APIs in the editor. Existing shared definitions can
continue using `PluginContext` and the broader `PortablePluginContext`.

Use `createPortableTestHost()` with `createPortablePlugin()` for worker code
and `createPluginTestHost()` for trusted code. Both follow the qualified grants
for their runtime. The trusted harness can opt into synthetic fixtures with
`simulateUnqualified: true`. That option does not establish host compatibility.

## Trusted chat contributions

Register through `context.contributions.register()` and dispose on cleanup:

| Kind | Definition | Permission |
| --- | --- | --- |
| `chat.message.renderer` | `{ match, component }` with a package-owned Vue renderer | `chat.message.renderer` |
| `editor.extension` | `{ extension, suggestion?, onSlashCommand? }` with a package-owned TipTap extension | `chat.editor.extension` |

A trusted package can also add a start screen widget with
`context.ui.registerChatHomeWidget({ id, label, icon, preferredColumns?, settings?, component })`.
It requires `ui.pane.register`. The component receives `PluginChatHomeWidgetProps`
(`placementId`, `width`, `settings`, `preview`). See
[trusted Vue widgets](/documentation/plugins/chat-home-widgets#trusted-vue-widgets).

These integrations do not themselves grant message writes or model calls.
Custom trusted components import `vue` as the host singleton; no app aliases,
Nuxt auto-imports, or second bundled Vue instance are allowed.

### Provider clients

Check the SDK README and provider clients in `packages/plugin-sdk/src` first. Both `ctx.openrouter` and `ctx.openai` expose `models.list()` and `chat.completions.create()` for an approved model and one user text message. A provider name chooses a route. A missing capability fails on that route. Chat keeps its own selected model. The host owns billing, credentials, model policy and outbound transport. There is no generic HTTP pass-through.

Direct OpenAI image requests use `ctx.openai.images.generate()`. They require `ai.images.generate`, an allowed model and configured prices including an upper bound per request. The SDK README lists the limits. Direct OpenAI has no managed video registration. Portable plugins can use supported operations through the existing capability bridge. Never request host trust as a fallback when a grant is missing.

### Trusted OpenRouter media operations

Video v2 tools can declare the optional `appendTo` field using the same reference schema as `videoReference` on hosts with scene support. Deploy the updated host before enabling this field. Use `generate` and describe only the new scene. The host resolves the original MP4 under chat file grants and joins it with the new output. Omit `source` and `videoReference`. Check `separateScene` before describing a joined result. Static clients cannot join clips.

For continuous motion, use `extend` with one `source`, additional seconds and no framing parameters. Leave `model` unset unless the user picked one. The server can reuse a recent matching job for a supported model. The cache is process-local and scoped to the credential, user, workspace, provider, model and content hash. A cache miss uses the authorized inline MP4. Never accept job IDs from chat or automatically resubmit a failed request.

A reviewed trusted client can register a managed chat tool. Require `or3-trusted-host-v2` and the matching feature, with `tools.register.client`, `chat.tool.card`, `ai.provider` and `jobs.background`. Include two JSON files at the archive root. Use the same contents in the bundled client.

| SDK registration | Feature | provider-tool.json operation |
| --- | --- | --- |
| `ctx.openrouter.images.registerTool` | `or3-openrouter-image-v2` | `openrouter.image` |
| `ctx.openrouter.videos.registerTool` | `or3-openrouter-video-v2` | `openrouter.video` |

`tool.json` contains a unique function name, description and strict object parameters with required `prompt`. Choose optional fields from `operationParameters` in `shared/or-media/operations.ts`. Each field must retain its constraints. Supply your own descriptions. `provider-tool.json` contains the operation, defaultModel, label, Lucide icon and an actions array. Each action declares its label, icon, draft prompt and target kind. Use an empty array for no actions.

```js
// Bundle tool.json as tool and provider-tool.json as provider.
const handle = ctx.openrouter.images.registerTool({
    kind: 'chat.tool.client',
    id: tool.name,
    definition: {
        ...provider,
        function: tool,
        execute: args => ({ ...args, prompt: args.prompt.trim() })
    }
})
ctx.onCleanup(() => handle.dispose())
```

The host runs shared normalization in both execution modes. Keep the client hook synchronous and free of side effects. Background execution reads only the declaration from the selected, reviewed package. It never evaluates the package's JavaScript on the server. The host checks grants, package identity and workspace access, resolves references and handles file saves, cards and recovery. See [media usage and limits](/documentation/plugins/or-media).

## Exports and development-only helpers

| Import | Purpose |
| --- | --- |
| `@or3/plugin-sdk` | Definitions, types, results, UI helpers, portable runtime/client, host AI helpers, SSE decoder |
| `/manifest` | Manifest and permission types |
| `/ui`, `/portable`, `/portable-runtime` | Portable UI, wire client, and activation adapter |
| `/testing` | Fake hosts for local behavior checks; exclude from shipped code |
| `/profile` | Authoring configuration and descriptor validation; keep in `.authoring/` |
| `/package-tree`, `/package-archive`, `/candidate`, `/state-compatibility`, `/plugin-icon` | Packaging/validation utilities; not sandbox runtime imports |
| `/host` | Host context construction; host integration only |

Use [CLI](/documentation/plugins/plugin-sdk-cli) to install a packed SDK. Shipped runtime code must
not import `~/`, `~~/`, `#imports`, `#app`, or depend on Nuxt auto-imports.

`createPortableTestHost()` from `/testing` can activate the real portable adapter
with declared grants and initial settings/storage. The generic `PluginTestHost`
is useful for trusted definitions. These fakes verify local behavior; they do
not prove sandbox containment, browser startup, or installed-runtime support.
Use the real browser lifecycle check before [publishing](/documentation/plugins/publish).


## Trusted SDK 2.1 capabilities

Reviewed `trusted-host` packages can require these feature IDs:

- `or3-trusted-ui-kit-v1`: shared Vue components, reactive theme components, icons, responsive state, chat-input props and syntax highlighting.
- `or3-trusted-host-v2`: persistent storage/settings, scoped secrets, sidebar navigation, pane listing/listeners/targets, Connect, workspace profiles and governed HTTP/multipart/SSE.
- `or3-trusted-chat-records-v1`: posts/messages, composer prefill, send handling, AI provider/models, tools, jobs and lifecycle events.
- `or3-workspace-files-v1`: saved file/document metadata, catalog management, lifecycle hooks and file-menu actions.

Feature requirements are checked before setup. Portable clients return `unsupported` for these trusted-only methods.

`ui.kit.components.ChatMessage` is reactive and follows theme changes. `ui.sidebar.show(id)` reports `not-found` for unknown pages. `panes.open` supports core `chat`/`doc`, registered apps and `target: { pane: id }`; `panes.list/onChange` return snapshots. Removing a pane app resets only its panes to empty chats.

`storage` persists JSON in the activation workspace under `or3.plugin.<id>.storage.<key>`; conditional writes use revisions. Values are limited to 32 KiB and each plugin to 1 MiB/1,000 live keys. Settings resolve persisted values, then defaults in the manifest's settings schema, then `public.pluginSettingDefaults[id]`. Disable retains workspace data. Activation clients return `stale-context` after disposal or a workspace switch.
`files.read` rechecks this lifetime after loading bytes. A read handle obtained
before the transition also checks lifetime before yielding bytes; returning to
the original workspace does not revive that activation. Bytes already yielded
remain with the caller. Failures arriving after the transition return the
generic stale-context message; active reads keep their normal error and retry
behavior.

`secrets` supports the [Cloud secret provider](/documentation/cloud/secret-store) for remembered values in reviewed package-backed trusted plugins. Cloud defaults to its separately provisioned vault; default/`remember` never falls back to browser storage when disabled or unavailable. Explicit `session` values stay in activation memory. Existing server authorization derives plugin/user/workspace scope and checks current grants/activation. Static/local deployments retain device-local remembered values. Plugin values are not automatically migrated, never enter workspace KV, and cannot address the reserved OpenRouter account credential. `secrets.read` permits plaintext delivery to trusted code. Portable private-secret support remains unchanged.

`network.requestAccess({ origins, purpose })` requests one host-owned approval for previously unapproved origins; `revokeAccess` removes approvals immediately. Only HTTPS or loopback HTTP origins without credentials, paths, queries or fragments are accepted. The host keeps approvals outside plugin storage. A plugin can use its own `/api/plugins/<id>/` routes and current Connect endpoints; other same-host routes are denied. Redirects are refused. Multipart bodies support file references plus `{ name, filename, mimeType, data: Uint8Array }` parts, enforce `files.limits()`, and honor cancellation.

`posts` writes only post types declared by registered panes. `chat.messages` writes only assistant messages with a type declared by a registered message renderer (`messageType`). Updates preserve message clocks; `attachFile` consumes a generated file reference and handles duplicate attachment references. File references issued by `files.write` belong to the activation until attached; unused references are released on disposal. Composer prefill uses `chat.composer.prefill`, while `chat.send.markHandled` is valid within the before-send hook.

## Saved Files

Trusted-host plugins can require `or3-workspace-files-v1`. The host must also have workspace Files enabled; cloud providers must advertise workspace-item `v1`. Portable clients return `unsupported` for these methods. Registering file actions and lifecycle hooks checks grants only, so a plugin still activates for read-only members and on hosts without Files. Catalog calls then return `unsupported` or `permission-denied`, and the host checks access again before delivering an event or running an action.

`files.catalog.list({ trashed?, limit?, cursor? })` returns `{ items, nextCursor }`, with a default limit of 50 and maximum of 100. Pass `nextCursor` as the next request's `cursor`; null means the end. Active items and Trash are separate lists. `get(id)` returns metadata or null for unavailable/permanently removed entries, and can inspect Trash. Neither method downloads bytes.

Each `PluginSavedFile` contains its catalog `id`, string `revision`, `workspaceId`, `kind` (`file` or `document`), `title`, `trashed`, `deleted`, `textCoverage`, and `file`. For uploads, `file` is a byte reference readable with `files.read` (which requires its own grant). Native documents have `file: null`. Snapshots do not expose document content or original bytes.

`save(fileId)` catalogs an existing byte reference, restoring its catalog entry when needed. For example, write generated bytes with `files.write`, then save the returned reference ID. Saving gives the catalog its own persistent ownership; disposing the plugin still releases its temporary upload reference. Existing titles are preserved and repeated saves are idempotent. Use `enableText(id, revision)` to index supported text uploads explicitly.

`update(id, revision, { title?, trashed? })` renames, trashes or restores an entry. `remove(id, revision)` requires Trash first and removes its catalog ownership, preserving shared bytes and retained history. These writes require `files.catalog.write`, workspace write access, and the observed revision. Stale revisions return `conflict`; changed/ended activations return `stale-context`; policy rejection returns `permission-denied`. Get fresh metadata before retrying a conflict.

File menu actions require `files.actions.register` and `files.catalog.read`. They are namespaced to their owning plugin, ordered by `order` (default 200), and automatically removed on disposal. Optional `kinds` restricts them to uploads or native documents. Set `requiresWrite: true` for a mutating action so it is disabled for read-only members. The host checks the current catalog row and backing file metadata after revision hashing, then checks registration disposal and workspace access immediately before calling `run(item)`. An item changed during admission is refused; read fresh metadata before retrying.

```ts
// Manifest grants: files.actions.register, files.catalog.read, files.catalog.write
context.files.registerAction({
    id: 'rename-notes', label: 'Rename to Notes', kinds: ['file'], requiresWrite: true,
    async run(item) {
        const result = await context.files.catalog.update(item.id, item.revision, { title: 'Notes' });
        if (!result.ok) context.logger.warn(result.error.message);
    },
});
```

Lifecycle subscriptions use `hooks.register` plus `files.catalog.read` for `workspace.files:action:before/after`, or `files.catalog.write` for `workspace.files:filter:policy`. Events contain `workspaceId`, `operation`, and immutable `before`/`after` snapshots. A before action cannot cancel by returning or throwing; its errors are logged. Use the policy filter instead. Policy callbacks receive the current boolean permission followed by the event, and must return a boolean. A policy callback that throws, rejects or returns anything other than `true` refuses the change. An SDK policy filter cannot reverse an earlier SDK veto.

```ts
// Manifest grants: hooks.register, files.catalog.write
context.hooks.onFilter('workspace.files:filter:policy', (allowed, event) =>
    allowed && event.operation !== 'remove');
```

The host owns cleanup of action and hook registrations. You can also call their returned handle's `dispose()` to remove one early. See the [hook catalog](/documentation/hooks/hook-catalog#files-and-uploads) for operation and commit semantics.

## Other reviewed capabilities

Additional reviewed grants:

| Grant | Access |
| --- | --- |
| `ui.workspace-profile.register` | Register a workspace layout/navigation profile with host-derived ownership. |
| `ai.provider` | Static/local trusted SDK access includes the **raw API key**. Cloud browser SDK access returns `unsupported`; use governed `ai.complete()` under this existing grant. Approved trusted server workflow adapters retain their explicit server-side compatibility boundary. |
| `tools.use` | List and execute enabled tools through their existing approval policy and cancellation. |
| `jobs.background` | Track, inspect and abort workspace background jobs. |
| `hooks.emit` | Emit `workflow.execution:action:start`, `:complete`, `:state_update` and `:node_complete`. |

Governed completion continues to use the host's model allowlist, spend and
output limits, and credential policy. Its provider uses the shared inference
runtime internally; this does not add a plugin API for choosing a router or an
endpoint. Trusted workflow SDK access remains OpenRouter-specific.

`ai.models()` includes favorites and metadata; `ai.onModelsChange` follows catalog/favorite changes. Connect status/list/remove require `workspace.connections.read/manage`; disabled deployments return `unsupported`. Listen to `connections.changed` with the read grant.

Hosts advertising `or3-trusted-chat-origin-v1` accept `ai.provider({ threadId, messageId, streamId })`. The client captures that identity and rechecks the active workspace, write permission, live registered assistant message and canonical project owner before each model request or retry. Project chats are refused until the plugin can capture project context. Requests without an origin are refused in workspaces containing projects. Message upserts, conditional updates and generated-file attachments apply the same workspace and project fences inside their write transactions; they cannot move an existing message to a different thread or stream.

Trusted server routes obtain their dispatcher identity and reviewed server services through `getPluginServerContext(event)`. Service methods enforce session and grants; routes remain authorized by the dispatcher.

Storage and settings accept bounded JSON values; non-finite numbers are rejected. Storage values and the persisted settings record are limited to 32 KiB. Plugin storage has a 1 MiB / 1,000 live-key quota, with bounded retained revision history. Record writes remain bound to the activation database across asynchronous hooks.

See [Interactive tool cards](/documentation/plugins/tool-cards) for cards attached to tool calls, state, chat actions, embeds and browser qualification.

Trusted plugins can observe approvals, persisted jobs, document reviews, project knowledge, answer selections, forks, recovery and delegation. They can also narrow the tools offered for one turn. See [workspace lifecycle hooks](/documentation/hooks/reference#workspace-lifecycle-hooks).

### Chat home widget requests

Declare widgets in the [package manifest](/documentation/plugins/manifest#chat-home-widgets).
[Chat home widgets](/documentation/plugins/chat-home-widgets) walks through a
complete portable widget and a trusted Vue widget.
Handle `runtime.chat-home-widget` with `context.onRequest()`. Each request
includes the `widgetId`, `placementId`, `viewId`, `width` (`compact` or
`regular`), and validated `settings`. The `phase` identifies the operation.

- `mount` initializes a view or updates the width and settings of an existing
  view. Store temporary state by `viewId` and call `context.render(view, viewId)`
  before returning. One plugin can serve multiple placements and an open pane
  simultaneously. Use `context.render(view)` for the pane.
- `unmount` releases temporary state for that `viewId`.
- `action` runs on an explicit click of an action widget. Return
  `{ openPane: true }` to ask OR3 to open the plugin's registered pane.

A widget's portable `runtime.ui-event` includes its `viewId`. Route the event
to that view before rendering again. An action named `chat-home.open-pane` or
prefixed with `chat-home.open-pane:` opens the plugin's registered pane after
the event succeeds. The plugin can use the suffix to select what to show in its
pane. Existing pane events omit `viewId`.

Preview mode displays the manifest tree without sending plugin requests. Keep
per-view state in memory, clear it on unmount, and use mediated capabilities for
workspace data.

See the maintained [Workspace Calendar example](https://github.com/Saluana/or3-chat/tree/or3-cloud/examples/plugins/workspace-calendar) for two independently mounted views and a pane.
