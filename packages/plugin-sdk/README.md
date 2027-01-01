# `@or3/plugin-sdk`

Stable Plugin Runtime V2 authoring contracts plus the standalone `or3-plugin`
authoring CLI. Plugin packages import only this package (or its documented
subpaths), never OR3 app aliases such as `~/`, `~~/`, `#imports`, or Nuxt
auto-imports.

Trusted-host plugins with `hooks.register` can observe tool dispatch, the caller's finish, the handler's eventual settlement, and confirmed Cloud MCP job outcomes. See [tool call hooks](../../public/_documentation/hooks/reference.md#tool-calls-and-asynchronous-results) for payloads, scope, and an example.

The [workspace lifecycle reference](../../public/_documentation/hooks/reference.md#workspace-lifecycle-hooks) lists additional typed observations and the per-turn tool filter. Import `PluginLifecycleActionMap` for payload types.

Trusted-host packages can require `or3-workspace-files-v1` to use
`context.files.catalog` (`list`, `get`, `save`, `update`, `enableText`, `remove`)
and `context.files.registerAction`. Catalog reads require `files.catalog.read`,
writes require `files.catalog.write`, and menu actions require
`files.actions.register` plus catalog read access. Mutations preserve the host's
workspace authorization, observed revision, Trash and shared-byte ownership rules.
Lifecycle subscriptions to `workspace.files:action:before/after` require
`hooks.register` plus catalog read access; `workspace.files:filter:policy`
requires hooks registration plus catalog write access. `PluginSavedFile`,
`PluginFileLifecycle`, and `PluginFileAction` are exported from the SDK root.
Registrations are disposed with their activation. Portable hosts return
`unsupported`. See the host's [Saved Files SDK guide](../../public/_documentation/plugins/plugin-sdk.md#saved-files)
for examples and exact event semantics.

On authenticated Cloud, `context.ai.complete({ model, prompt })` uses OR3's
server-selected account/instance credential and existing governed limits.
Trusted packages need `ai.provider`; portable packages retain `network.http`.
Cloud browser `ai.provider()` returns `unsupported` because its legacy SDK
contract includes a raw key. Static/local trusted SDK behavior remains available.
Private secret APIs retain plugin/user/workspace ownership and existing runtime
support; they cannot retrieve OR3's OpenRouter account credential. See the
[credential boundary](../../public/_documentation/cloud/secret-store.md).

In static/local deployments, trusted plugins can require `or3-trusted-chat-origin-v1` and call
`context.ai.provider({ threadId, messageId, streamId })`. Each model request and
retry rechecks the captured workspace, registered assistant message, stream,
write permission and canonical project ownership. Message writes and file
attachments apply the same project fences. Plugins without project context
support use ordinary chats; project chats are refused. `PluginAiOrigin` is
exported from the SDK root.

## Provider clients

Use the existing host capability bridge for provider calls. Keep credentials,
base URLs, workspace policy, pricing and spend reservations on the server.
These clients expose only the methods listed below. They never accept a key,
custom headers, a transport, or a fallback provider.

```ts
const catalog = await ctx.openai.models.list()
if (catalog.ok) {
    const model = catalog.value.models.find(m => m.priced)
    if (model) {
        const result = await ctx.openai.chat.completions.create({
            model: model.id,
            messages: [{ role: 'user', content: 'Give this photo a title.' }],
            max_completion_tokens: 40,
        })
        if (result.ok) ctx.logger.info(result.value.choices[0]?.message.content ?? '')
    }
}
```

- `ctx.openrouter` and `ctx.openai` both provide `models.list()` and
  `chat.completions.create()`. Each lists approved text models for its own
  route. Direct OpenAI IDs omit the host's `@openai/` prefix. A routed model
  such as `openai/…` stays on OpenRouter. Supply one user text message. Both
  calls return `PluginResult`. Trusted hosts require `ai.models` and
  `ai.provider` respectively. Portable hosts use the existing `network.http`
  grant. Calls require an authenticated server and a live activation.
- `ctx.openai.images.generate({ prompt, size, quality, references })` requires
  the separate `ai.images.generate` grant. Only `prompt` is required. The
  result contains `value.data[0].b64_json`, a JPEG. Use
  `PORTABLE_IMAGE_SIZES` and `PORTABLE_IMAGE_QUALITIES` for supported
  options. Up to three base64 JPEG references are accepted, each at most
  1024 pixels per edge and 72,000 encoded characters. Portable output may
  be recompressed to fit the sandbox message limit. The operator must list
  `@openai/gpt-image-2.6-flare` in `OR3_PLUGIN_ALLOWED_MODELS` and configure
  its positive `promptPerMillion`, `completionPerMillion` and `maxImageUsd`
  in `OR3_PLUGIN_MODEL_PRICES`. Set the latter to a conservative upper bound
  covering every allowed quality, size, prompt and reference combination.
  Missing prices fail closed. Ambiguous failures retain the reservation.
- For a managed chat tool, a trusted package uses
  `ctx.openrouter.images.registerTool(contribution)` or
  `ctx.openrouter.videos.registerTool(contribution)`. Supply a
  `PluginProviderTool<'image'>` or `PluginProviderTool<'video'>` with
  `kind: 'chat.tool.client'` and matching `definition.operation`
  (`openrouter.image` or `openrouter.video`). Require the corresponding
  `or3-openrouter-image-v2` or `or3-openrouter-video-v2` feature and request
  `tools.register.client`, `chat.tool.card`, `ai.provider`, and
  `jobs.background`. Keep defaults, actions and
  tool schema in the plugin. These methods use the existing contribution
  registry and grant checks and return a disposable registration. The host
  handles execution, reference checks, persistence, and recovery. Do not
  create another provider endpoint or add a plugin ID to the host.

## Start building

With Bun 1.3.6 or newer, an OR3 Chat source checkout whose dependencies are
installed, and the sibling `or3-provider-basic-auth` source checkout, run this
from the host checkout:

```sh
bun run dev:plugin --create /absolute/path/to/my-plugin --id or3.my-plugin
```

The command packs the SDK locally, creates and installs the portable starter,
and opens a separate local host in OR3 Chat. Use the printed password for the
first sign-in and review the starter's permissions in Chat. The plugin opens in
a workspace tab automatically. Then run `bun run dev` in the plugin directory
for later sessions. Saving source rebuilds and updates that tab automatically.
The local host association in `.or3-dev/` is ignored
by Git and candidate snapshots. For a separately scaffolded package, link its
host once with `bun run dev --host /absolute/path/to/or3-chat`.

This development loop keeps persisted settings and storage but restarts the
worker's in-memory state on replacement. Syntax errors keep the last running
package until a corrected build passes. See [local development](../../public/_documentation/plugins/first-plugin.md)
for permission review and the manual candidate path. An explicit clean
`candidate --verify` and `candidate --qualify` remain required before release.

## Install

`@or3/plugin-sdk` is **not yet published to npm**, and the existing release
workflows contain no SDK publication job, so publishing requires adding that
release integration. Install it from a packed tarball:

```sh
# From an SDK checkout with its build dependencies installed:
cd <path-to-sdk-checkout>
mkdir -p /absolute/path/to/external-workspace
bun run pack:local --destination /absolute/path/to/external-workspace
cd /absolute/path/to/external-workspace
printf '{"private":true,"type":"module"}\n' > package.json
bun add ./or3-plugin-sdk-*.tgz
```

Bun 1.3.6 or newer must be on PATH for the CLI, bundling and starter tests.
Vue is an optional peer for Vue integrations. Portable clients do not need
Vue installed to run. The library also supports Node.js 24.24.0 or newer on the 24.x line. The tarball ships prebuilt ESM + type declarations under
`dist/`; no TypeScript toolchain is required to consume it. The
developer-oriented `src/` is included for source inspection.

## Entry points

| Subpath | Exports |
| --- | --- |
| `@or3/plugin-sdk` | `defineOr3Plugin()` and Manifest V2 types, result helpers, typed mediated client types |
| `@or3/plugin-sdk/manifest` | Manifest V2 / grant / trust types |
| `@or3/plugin-sdk/host` | Host-only context construction boundary |
| `@or3/plugin-sdk/testing` | `PluginTestHost` fake host |
| `@or3/plugin-sdk/cards` | `defineToolCard`, typed card context/theme/presentation and safe snapshot helpers |
| `@or3/plugin-sdk/cards/vue` | `vueCard` component adapter |
| `@or3/plugin-sdk/cards/react` | `reactCard` component adapter; React is an optional peer |
| `@or3/plugin-sdk/profile` | `defineOr3PortableProfile()` and the portable profile validator (Node-only) |
| `@or3/plugin-sdk/package-tree` | Canonical package tree hashing/verification (Node-only) |
| `@or3/plugin-sdk/plugin-icon` | Bounded PNG/WebP app-icon byte validation (Node-only) |
| `@or3/plugin-sdk/package-archive` | Deterministic ZIP transport for package trees (Node-only) |
| `@or3/plugin-sdk/candidate` | Immutable candidate receipts, validation and qualification (Node-only) |
| `@or3/plugin-sdk/state-compatibility` | State compatibility policy helpers (Node-only) |

The host owns context construction, plugin identity, generation, grants,
cancellation, client scoping, and cleanup. Plugin-facing client calls never
accept a plugin or workspace identity parameter.

Interactive [tool cards](../../public/_documentation/plugins/tool-cards.md) use
scoped state, guarded chat/link actions and live theme snapshots.
`createToolCardHarness` is exported from `/testing` for mount/update/dispose and
action recording. Source and reviewed trusted cards run in the page; portable
card packages can be built and inspected, but their production grants/execution
remain disabled until containment qualification passes. Packaged plugins use
SDK registration APIs; source-only `registerCardTool` uses host aliases and must
not be imported by a package.

Plugin packages can use `@or3/plugin-sdk/testing` for the local fake host. It
supports activation, reviewed-grant denial, feature negotiation, generation
teardown, storage revisions/CAS, pane and command dispatch, chat, secrets and
bounded file fixtures without importing OR3 application internals. The context
shape is stable across hosts (`ai`, `ui`, `panes`, `commands`, `chat`,
`workspace`, `storage`, `settings`, `secrets`, `files`, `http`, `network`,
`activity`, `events`); unavailable production adapters return typed
`unsupported` results for ordinary calls. Registration and subscription methods
use the synchronous exception contract below.

Registration and subscription methods are synchronous: `ui.registerSidebar`,
`ui.registerPane`, `ui.registerCard`, `ui.registerAction`, `commands.register`,
`activity.registerSource`, `events.on`, and `workspace.onChange` return a
registration handle on success and **throw** when unavailable. Unsupported
host defaults throw an `Error` with `code: "unsupported"` and
`retryable: false`; handle this with `try/catch`. Other unavailable methods
return a `PluginResult` with `error.code: "unsupported"` (asynchronously when
the method returns a promise). Namespace presence does not establish operation
support. Check the host's advertised features and grants, and still handle a
refusal from each call.

Use `createPluginTestHost()` for trusted packages and `createPortableTestHost()`
for workers. Their default grants follow the host registry by trust mode.
The trusted harness rejects unavailable grants and returns `unsupported` for
`files.pick()`. Use `simulateUnqualified: true` only to exercise synthetic
fixtures, including a file picker or workspace switching.

The lightweight portable test host records `client.emit()` as outbound only.
Only `host.emitHostEvent('settings.changed', payload)` is supported.
Portable `workspace.onChange` and generic `events.on` are unavailable. The
test transport enforces eight concurrent calls. SDK clients queue excess work,
count queue time toward explicit deadlines, and accept an AbortSignal in call
options. Network failures map to retryable `network-error` and backpressure to
retryable `host-unavailable`. Never retry uncertain paid work automatically.
Raw grant denials use the wire code `grant-denied`, which the SDK maps to
`permission-denied`. Real-broker conformance covers cancellation, deadlines,
in-flight limits and replacement across captured databases; the fake does not
simulate transport timing or establish installed-browser qualification.

The generic test host settles blocked file writes on caller cancellation or
activation teardown, requests iterator cleanup without waiting for a stalled
producer, and never commits a late chunk. If workspace-switch cleanup fails,
it attempts to restore the previous definition. The failure includes
`details.rollback` (`restored` or `failed`) and `details.active`, so callers can
distinguish a restored plugin from an inactive host.

Activity sources use an owner-scoped id and can provide bounded run summaries,
optional details, live events, and explicit actions. The host maps these values
into its Activity registry using an opaque host activation namespace. Identical
logical IDs in separate activations cannot collide. Teardown removes subscriptions
and refuses late list/detail/action results. The host contains source failures;
plugins never receive
the registry or its internal records. Pane restore data, file handles, chat
messages, and secret references are validated as opaque host-facing values.
Secret-marked setup fields are rejected by ordinary settings writes and must
use the secrets client.
Command registration grants a plugin its own command execution; invoking a
command owned by another plugin additionally requires the reviewed
`commands.run.public` grant.

`PluginSseDecoder` is an incremental, bounded decoder for host-provided SSE
streams. It preserves event ids and names across split UTF-8/CRLF chunks,
emits heartbeats as comments, and refuses oversized lines or events.
CR-only event terminators dispatch immediately; incomplete events are discarded
at EOF. Delimiter scanning is linear within each input batch.

Portable storage enforces local admission limits of 1000 live keys, 1 MiB of
serialized values, and 10,000 retained names (including deleted names) per
plugin/workspace. Deleting frees live usage; names remain retained for CAS
safety and can be reused. `getRecord()` preserves deletion revisions, including
sync snapshot history. Lists skip deletions and return at most 200 keys in key
order; use `listPage()` to continue. The portable fake matches these limits and
returns copied settings values, including through `settings.list()`. Storage writes
use JSON wire semantics; conflicts include `details.currentRevision`.

## CLI

### Portable workspace UI

Hosts advertising `or3-portable-workspace-v1` render a separate navigation tree
in the existing sidebar and the main tree in a workspace tab. The bounded
`columns` layout `workspace` gives content an approximately 860px maximum width
and an independently scrolling inspector. Below 760px, the inspector uses the
host's accessible modal slide-out instead of stacking below the content.
`field.text`, `field.textarea` and `field.select` can declare a bounded
`onChange` action. Typing is debounced and select changes dispatch immediately
with the current form values. Field handlers use plugin action names. Reserve
`host.*` actions for buttons. Every `result` block gets a host Copy button.
Hosts advertising `or3-portable-visual-v1` (`PORTABLE_VISUAL_FEATURE`) also
render `ui.colorField`, `ui.range`, `ui.swatch`, `ui.gradient` and `ui.shadow`
from hex colors and bounded numbers only; require the feature before using them. Host theme tokens, focus styles and touch sizing apply automatically,
without publisher CSS or DOM access. See the host's `plugins/add-features`
documentation for the complete surface and permission-gated tool contract.

Require `or3-portable-files-v1` (`PORTABLE_FILES_FEATURE`) for
`ui.filePicker({ accept, multiple })` and `ui.fileDownload(id)`. These controls
use approved host file grants and the bounded `PORTABLE_FILE_METHODS` request
protocol. The host transfers up to 20 MiB total across at most 10 inputs.
Local selection and download remain available in an already-loaded activation
when the verified workspace goes offline. See the host's `plugins/plugin-sdk`
file controls section for the request and grant contract.

The package installs an `or3-plugin` binary that works with no OR3 checkout and
no private path aliases:

```sh
./node_modules/.bin/or3-plugin create --id or3.example --dir ./example --sdk-source ./or3-plugin-sdk-*.tgz
(cd example && bun install)
./node_modules/.bin/or3-plugin validate ./example
./node_modules/.bin/or3-plugin test ./example
./node_modules/.bin/or3-plugin build ./example
./node_modules/.bin/or3-plugin pack ./example --archive ./example.or3pkg
./node_modules/.bin/or3-plugin inspect ./example.or3pkg
```

- `create` accepts an SDK tarball or local SDK directory. A tarball is copied
  into `.vendor/or3-plugin-sdk.tgz`. Commit it with `package.json` and
  `bun.lock` so a clean clone can run `bun install --frozen-lockfile`.
  The tarball goes into `source.zip` and stays out of the runtime package.
  Directory sources retain a machine-local path for development.
  To migrate one, run `or3-plugin vendor-sdk . --sdk-source ../sdk.tgz`
  from the plugin directory, then run `bun install` and commit the three files.
  This keeps the SDK compatibility range in `peerDependencies` and installs
  the archive through `devDependencies`. If you have no compatibility range
  or two different ranges, resolve that in `package.json` before migrating.
  The default `portable-v1` template is conformant
  with the `or3-portable-client-v1` profile (isolated-client worker, generated
  `or3.package-policy.json` + `or3.setup.json`, settings schema, client entry and
  a passing test). `minimal-v2` scaffolds the trusted-host V2 shape instead.
- `dev` starts the associated OR3 host for a portable package; `--host` links
  or relinks an installed source checkout. The portable starter's `bun run dev`
  script calls this command.
- `validate` runs the portable profile rules and the shared import/auto-import
  rules. It reuses the same rule constants and validator as the OR3 reviewer.
  Arrow parameters such as `ref` in `items.map(ref => ref.id)` are local to the
  callback. Import or declare any separate use of `ref` outside that callback.
- `marketplace-check .` checks the package offline, lists excluded files and
  previews the source and runtime inventories. It exits with code 1 and
  JSON diagnostics for blockers. Choose your own SPDX license expression.
  In a portable starter, set `license` on `baseManifest` in
  `.authoring/profile.config.mjs` and run `bun run profile:generate`.
  Other packages can declare it in `or3.manifest.json`. Add a root `LICENSE`
  and `THIRD_PARTY_NOTICES` with the bundled dependency notices, or a statement
  that there are none if that applies. Commit these before checking again.
  For a linked public repository, also run `or3-marketplace check . --github`
  in the Marketplace CLI to check Actions requirements and checkout filters.
- `test` runs the package's own tests: `bun run test` when `package.json` has a
  `test` script, otherwise `bun test` (Bun is the supported runtime).
- `build` materializes a deterministic build tree and packs it.
- `pack` requires a preceding `build` and consumes `<package-root>/dist`,
  including the bundled entry. Source edits require another build; it does not
  silently rebuild. The lower-level `packV2Package` helper packs its explicit
  tree (also used internally for source snapshots). It writes a deterministic ZIP (`.or3pkg`/`.zip`) using the canonical
  package-tree digest.
- `inspect` reports the digest, manifest digest, module graph, grants, trust,
  state compatibility and conformance status without importing plugin code.
- `candidate` freezes one testable unit: sibling `package.zip`, `source.zip`
  and `receipt.json` outputs in a new directory. It composes the existing
  validate/build/pack helpers, records the source revision with dirty-snapshot
  status plus the actual SDK, lockfile and runtime inputs, and refuses to
  overwrite a frozen output — a changed source is a new candidate, never a
  mutated one. `--verify` recomputes every digest from the frozen files
  without rebuilding; `--qualify` additionally requires the exact clean
  source commit with matching SDK and dependency inputs, rebuilds, and fails
  unless the bytes compare equal. Dirty snapshots test locally but never
  qualify. Published versions are immutable.

In Git projects, release candidates include tracked files that pass Git
ignore rules. `marketplace-check` reports tracked files excluded by ignore
rules, symlinks, suspected credentials and generated output. Review its
warnings for source names that may involve credentials. The SDK keeps
`.or3/` listing metadata and `.or3-dev/` host configuration private.
Reserve root directories named `dist`, `coverage`, `dist-*` or `pack-*` for
generated output. Source files like `src/pack-utils.ts` are included.
Keep imports inside your project or installed dependencies. Qualification
installs frozen dependencies with lifecycle scripts disabled.

Use `validate . --development`, `build . --development` or
`candidate . --out ../preview --development` for local work that needs new,
untracked files. The local watcher uses this mode automatically. Outside Git, snapshots are
local previews and may include other local files. Use a clean Git checkout
for a release.

Run `or3-plugin candidate --verify ../candidate --inventory` to review the
actual paths and byte sizes of both archives after bundling. Check every
file before uploading. Source becomes public on publication. Filename
filters cannot detect credentials embedded in ordinary code or data.

For browser submission, upload the verified candidate's `package.zip` and
`source.zip` in Developers > Submissions, then attach `receipt.json` to
the draft. See the [publishing guide](../../public/_documentation/plugins/publish.md)
for the marketplace workflow.

## Portable profile

`defineOr3PortableProfile()` from `@or3/plugin-sdk/profile` is the single
authoring input that generates byte-identical `or3.package-policy.json` and
`or3.setup.json` descriptors, required feature flags and revision hashes. The
portable profile keeps a package browser-only, dependency-free and
migration-free. See `public/_documentation/plugins/manifest.md` in the
OR3 repository for the full rule set.

## Packaging notes

- The repository checkout exposes `exports` that resolve to `./src/*.ts` so the
  OR3 host can consume the live source.
- `bun run pack:local --destination <directory>` builds and packs a temporary
  copy with compiled `./dist/*` exports. The source manifest is never rewritten.
  Use this command for local SDK tarballs so consumers receive built exports.
- The published subpaths and the JavaScript build entries live together in
  `scripts/publish-entries.mjs`, and `tests/unit/plugin-sdk-publish-surface.test.ts`
  fails if a published subpath is not built: declarations are emitted for every
  source file, so a missing build entry would otherwise ship a subpath that
  resolves to nothing.
- The package bundles no third-party runtime code; see `THIRD_PARTY_NOTICES`.

The V2 manifest supports optional `license` metadata containing the publisher’s
SPDX identifier or expression. Reviewed marketplace releases require it; the
host must not infer it from the presence of a LICENSE file.

V2 manifests can declare `"worksOffline": true` when the plugin's core features
keep working if the browser loses its connection after OR3 and the plugin have
loaded and required setup is complete. Installation and fresh offline loads are
outside the claim. Marketplace grants the badge only for an explicit `true`.

Portable plugins can declare `libraryCategory` in their V2 manifest to group their installed tools in the workspace plugin library. Use `research`, `writing`, `developer-tools`, `automation`, `data`, `design`, `utilities`, `business`, `social`, `images`, `pdf`, or `other`. Omitting the field places the tool in Other. Existing manifests using `text` or `developer` appear under Writing or Developer Tools respectively. The marketplace listing sets its own category from the same list.

### Keypads and audio recorders

Declare the required feature in the portable profile. `or3-portable-keypad-v1` enables `ui.keypad(options)` with keyboard and touch input. `or3-portable-audio-recorder-v1` enables `ui.audioRecorder()` for a user-initiated microphone capture into workspace Files. Request `media.microphone.record` for the recorder and `recordings.metadata.read` for a tool marked `recordingMetadata: true`. Set `requiresChatOptIn: true` on tools that need an explicit per-chat selection. See [the authoring guide](../../public/_documentation/plugins/add-features.md#keypads-and-microphone-recording).

Require `or3-isolated-pane-v1` to ship a package-owned interface. Use `ui.pane({ id, tree, stylesheet })`, handle `runtime.pane` in the isolated worker, and use semantic theme tokens. The host validates the tree and patches it in a script-disabled frame. Audio capture, playback and metadata each have a separate reviewed permission. See [the working example and media contract](../../public/_documentation/plugins/add-features.md#package-owned-isolated-panes).

## License

The SDK, its CLI and its starter templates are [MIT licensed](LICENSE). That
license doesn't limit which license you choose for your plugin, free or paid.
`or3-plugin build` bundles SDK code into portable plugins, so include the SDK's
`LICENSE` text in your `THIRD_PARTY_NOTICES`. The OR3 Chat app itself is GPL-3.0.
