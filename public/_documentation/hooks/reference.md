# Hook API and types

This reference covers the host application engine. `useHooks()` returns a `TypedHookEngine`; you normally do not create another engine. Installable packages use the [SDK](/documentation/plugins/plugin-sdk), whose permissions and runtime limits are separate.

## Resolve the engine

```ts
import { useHooks, tryGetHooks } from '~/core/hooks/useHooks';

const hooks = useHooks(); // installed engine; throws if unavailable
const available = tryGetHooks(); // cached client engine, or null
```

The client plugin installs a cache for utilities outside setup. `useHooks` prefers that cache, then falls back to Nuxt's injected `$hooks`. It never creates a fallback engine. `tryGetHooks` only checks the client cache: null can mean startup is incomplete, and it does not resolve SSR injection. SSR engines are request-scoped; do not share a client cache across server requests.

## Registration and dispatch

| Method | Purpose |
|---|---|
| `on(name, fn, { kind?, priority?, acceptedArgs? })` | Register and return a disposer |
| `off(disposer)` | Invoke a disposer with error reporting |
| `addAction / addFilter(name, fn, priority?, acceptedArgs?)` | Register directly; retain the original callback for removal. Fourth `acceptedArgs` argument is raw-engine only |
| `removeAction / removeFilter(name, fn, priority?)` | Remove matching registration |
| `onceAction(name, fn, priority?)` | Remove the action listener after its first invocation |
| `doAction(name, ...args)` | Sequential async action dispatch; returns `Promise<void>` |
| `applyFilters(name, value, ...args)` | Sequential async transforms; returns the final value |
| `doActionSync / applyFiltersSync` | Synchronous dispatch; callbacks must be synchronous |
| `hasAction / hasFilter(name?, fn?)` | Inspect registrations |
| `hasOnlyFilter(name, fn)` | Check whether a callback is the sole matching filter, including wildcard registrations |
| `captureFilterChain(names)` | Capture a pure registration receipt; calling the returned predicate checks that those filter chains still match |
| `currentPriority()` | Current callback priority, or false |
| `removeAllCallbacks(priority?)` | Broad teardown; avoid removing other extensions' listeners |

The typed wrapper infers filter kind when the name contains `:filter:` or ends with `:filter` (for example,
`db.documents.title:filter`). Custom names without either marker default to action;
an explicit `kind` takes precedence. The **raw** engine's `on` defaults to action; pass `{ kind: 'filter' }` for raw filter registration. This distinction also applies to `typedOn(rawEngine)`.

Priorities default to 10, lower numbers run first, and ties preserve registration order. Runtime wildcard subscriptions such as `hooks.addAction('ui.pane.*', handler)` observe a family, but the callback must accommodate that family's different payloads. Remove with the same pattern, callback, and priority.

## Execution and errors

Sync's observational emitters use bounded delivery rather than `doAction`'s sequential completion contract: **observer completion does not gate sync**. Listener invocation retains priority/insertion order; asynchronous completions may overlap. Bootstrap/rescan start runs before complete, and applied/complete invalidation follows the data commit. Sync waits at most 250 ms for newly invoked listeners. At most one unresolved invocation per callback/action/engine is retained; events arriving while that callback is busy are dropped for that callback, without queued replay. Other ready callbacks receive each event, including asynchronous listeners. A slow listener therefore loses its own overlapping events but cannot suppress peers. Synchronous phase/invalidation listeners receive every event. Errors are contained and reported. This applies only to the emitted sync observation actions in the [catalog](/documentation/hooks/hook-catalog), not page receipts, storage/cursor writes, pending-op capture or filters. Host-owned batches stop initiating observations when their lifecycle is cancelled. Already-invoked listeners must capture and guard their originating workspace/account across awaits; a timeout does not cancel their work.

Async dispatch awaits each callback before running the next. Action return values are ignored; filter return values replace the current value. Await the dispatcher when completion matters. Deliberately detached dispatch with `void` does not provide completion ordering.

In the default engine, a thrown callback error is logged and counted, then subsequent listeners continue. A failing filter leaves the previous value intact. An ordinary return of `undefined` is different: it propagates as the next value. Do not rely on this engine for fail-closed authorization.

Sync dispatch does not await promises. Async action failures are reported later; async filter results are ignored and the previous value is retained with diagnostics. Use synchronous callbacks for synchronous emitters.

## Lifecycle

```ts
// Component setup: removed on unmount and HMR disposal.
useHookEffect('ui.pane.msg:action:sent', ({ message }) => {
    console.info(message.id);
});
```

`useHookEffect` must run during component setup and does not deduplicate registrations. A source Nuxt plugin keeps the disposer from `hooks.on` and registers it with `import.meta.hot.dispose`. An SDK extension uses its registration handle's `dispose` method and `context.onCleanup`.

## Types and custom names

The payload map in `app/core/hooks/hook-types.ts` supplies tuples of callback arguments. Known names infer payloads and return types; the open string fallback also allows custom names, so successful type checking alone does not detect a misspelled hook.

| Type | Meaning |
|---|---|
| `HookName`, `ActionHookName`, `FilterHookName` | Known, DB, augmented, and open string names |
| `InferHookParams<K>` | Callback argument tuple |
| `InferHookReturn<K>` | Action void or filter value type |
| `InferHookCallback<K>` | Complete callback signature |
| `ExtractHookPayload<K>` | First argument |
| `IsAction<K> / IsFilter<K>` | Name classification at the type level |
| `MatchingHooks<Pattern>` | TypeScript `Extract` using a template literal pattern |
| `InferDbEntity<K>` | Entity inferred from a DB hook name |

`MatchingHooks` does not parse glob strings. Write ``MatchingHooks<`db.files.${string}`>``, not `MatchingHooks<'db.files.*'>`. Runtime wildcard registration is a different feature.

For a source extension, add a declaration file included by TypeScript:

```ts
export {};
declare global {
    interface Or3ActionHooks {
        'example.ready:action': [payload: { id: string }];
    }
    interface Or3FilterHooks {
        'example.label:filter:format': [label: string];
    }
}
```

Register and emit these names yourself; declaration merging does not cause core to emit them. Filter return inference uses the first tuple member. Keep the map and actual emitter contract aligned.

### typedOn helper

```ts
import { typedOn } from '~/core/hooks/hook-keys';

const { on } = typedOn(useHooks()._engine);
const off = on('ui.pane.msg:action:sent', ({ message }) => {
    console.info(message.id);
});
const offFilter = on('ui.chat.message:filter:outgoing', (text) => text.trimEnd(), {
    kind: 'filter',
});
```

`typedOn` returns an **object with an on method**, restricts names to its curated known-key subset, and forwards to the raw engine. Prefer `useHooks().on` for normal use and return-type checking.

### Outgoing chat cancellation boundary

The outgoing chat type map currently infers a string return, although `ChatOutgoingFilterReturn` also declares `false` and the chat caller recognizes false at runtime. Those types are not interchangeable. Use a string transformer in typed examples. The caller also suppresses empty plain-text sends, but attached/generated content can change that decision; this is not a general cancellation API.

### Native chat preparation and delegated commit

Hosts advertising `chat.send.prepare-commit-v1` implement two additive filters.
`ai.chat.send:filter:prepare` receives detached candidate messages, model,
editor document, request/workspace generation and an AbortSignal before turn
writes. It must be pure: no inference, tools, writes, navigation or handled
marking. It may return transformed messages, a structured error, or one opaque
plugin-generation/request-scoped delegation intent. An intent is never a saved
message or thread ID. The host checks the complete native provider body and
captured ownership before creating durable rows; cancelled or changed
preparation cannot be reused.

`ai.chat.send:filter:commit` runs after real assistant/thread/stream IDs exist.
The owner consumes and revalidates its intent before starting execution, then
returns `handled` or `rejected`. The host awaits an acknowledgement matching
the request, workspace, signal, intent and real IDs; an absent or foreign
acknowledgement never falls through to native inference or automatic replay.
The acknowledgement handles only its own request. Updated delegates must not
set the legacy global handled marker, which can affect another pane.

The existing real-ID `ai.chat.send:action:before` action and side-effecting
`ai.chat.messages:filter:before_send` remain post-write and run once. Normal chat
sends include `editorDoc` (TipTap JSON or `null`) alongside `messages`, captured
from that request's composer. The built-in mention filter uses this snapshot;
it does not retain the last editor action globally. References resolve current
source titles and content without changing the saved mention chip. Old hosts
and old plugins retain that ordering. Such legacy final filters cannot provide
universal zero-write final-payload admission. Updated Workflows source selects
the paired contract only when the host advertises full support. Source tests
and a private package build do not qualify installed artifact rollout or
graph-wide workflow budgets.

A retry of an interrupted read-only tool call skips
`ai.chat.messages:filter:before_send` and runs through native chat with the
read-only tool catalog. Preparation filters can still transform messages.
The host rejects delegation intents for these retries.

## Construct an engine and inspect diagnostics

For a standalone source utility or isolated verification:

```ts
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';

const hooks = createTypedHookEngine(createHookEngine());
const off = hooks.on('ui.chat.message:filter:outgoing', text => text.trimEnd());
const result = await hooks.applyFilters('ui.chat.message:filter:outgoing', 'Hello   ');
off();
```

`_engine` exposes the underlying raw engine. `_diagnostics.timings` retains the latest 128 callback timing samples per hook, and timing/error maps are bounded to 2,048 distinct names. Inspect errors and slow callbacks during development. In browsers without async context isolation, `currentPriority()` returns false after an await.

The optional alternate hook engine is selected at process start by `OR3_HOOK_ENGINE_V2_ENABLED`; the public compatibility API stays the same. Advanced engine policies are implementation details, not a separate plugin development path.

See the [catalog](/documentation/hooks/hook-catalog) for payloads and the [overview](/documentation/hooks/overview) for engine boundaries.

## Tool calls and asynchronous results

Trusted-host plugins with `hooks.register` can use `context.hooks.onAction` for browser tool calls, including MCP connectors. Source extensions can use the application hook engine. Server tool handlers emit the three call hooks on Nitro's runtime hook bus.

| Hook | When it fires |
| --- | --- |
| `ai.tool.call:action:started` | Once the registry dispatches an admitted handler. |
| `ai.tool.call:action:finished` | OR3 stops waiting for the handler. Outcomes are `returned`, `rejected`, `cancelled`, or `timeout`. |
| `ai.tool.call:action:settled` | The handler actually returns or throws. `late` is true when Stop or a timeout already ended the wait. A handler that never settles has no settled event. |
| `ai.tool.task:action:completed` | A supported Cloud MCP job receipt reaches confirmed `complete` or `failed` status. The originating client observes the job independently of the chat and its card when this hook has a listener at receipt time. |

Events carry `tool`, `source`, `runtime`, `workspaceId`, `threadId`, `messageId`, `requestId` and `callId`. Finished and settled events include `elapsedMs`. The task event also includes the server-issued `taskId`. Arguments, results, credentials and remote URLs are omitted.

```ts
context.hooks.onAction('ai.tool.call:action:settled', event => {
    if (event.late && event.outcome === 'returned') {
        context.logger.info(`Late tool return in thread ${event.threadId}: ${event.tool}`);
    }
});
```

A returned handler can carry an application-level error, an uncertain write, or a receipt for work still in progress. For a queued connector operation, use the task hook for its remote outcome. An aborted transport alone cannot confirm what happened remotely. Observations are live within the executing runtime. Closing the client or switching accounts ends its monitoring. Reopening a saved tool card can still display its job status. Hook delivery does not send a message or restart a turn.

## Workspace lifecycle hooks

Trusted-host plugins subscribe with `context.hooks.onAction(name, callback)` and the `hooks.register` grant. The SDK types each callback through `PluginLifecycleActionMap`. These are live observations in the originating browser workspace. Subscriptions end with plugin disposal. A later installation, a closed client, or another device receives no historical replay. Observers that persist side effects should use the resource IDs and check current state on reattachment.

Each SDK event below includes `workspaceId`. Payloads contain identifiers and outcomes. Message text, tool arguments, document contents, memory text, and workflow output are excluded.

| Action | Other fields | Delivery |
| --- | --- | --- |
| `ai.tool.approval:action:changed` | `approvalId`, `tool`, `threadId`, `messageId`, `callId`, `state` | Device and Cloud connector reviews report `waiting` when the preview is published, then `once`, `always`, `decline`, `expired`, or `cancelled`. A choice records user intent. Use the tool settlement or job completion hooks for execution outcomes. |
| `ai.chat.job:action:finished` | `jobId`, `threadId`, `messageId`, `status` | Once per active tracker after terminal local persistence or confirmation of canonical finalization, including a successful persistence retry. Status is `complete`, `error`, or `aborted`. Lost transport, superseded rows, and unsuccessful saves do not confirm completion. |
| `ai.document.edit:action:reviewed` | `documentId`, `origin`, plus fields below | Editor reviews report `origin: 'editor'` with final `accepted` and `discarded` hunk counts after accepted changes save. Closing the editor is not a review decision. Chat proposals report `origin: 'chat'`, `changeId`, `messageId` and `outcome` (`applied`, `undone`, or `discarded`) after a committed receipt transition. |
| `project.source:action:processed` | `projectId`, `sourceId`, `revisionId`, `status` | Extraction saved a revision with `ready`, `partial`, or `failed` status. Catalog indexing is a separate operation. |
| `project.memory:action:changed` | `projectId`, `memoryId`, `change` | A manual or automatic memory save emits `saved`. A committed follow-up classification emits `classified`. A classifier that leaves the memory alone emits nothing. |
| `ai.tool.catalog:action:changed` | `tool`, `change` | A client tool registration was added, replaced (`updated`), or removed. Includes device and Cloud connector registrations. Check chat preferences and availability separately. |
| `ai.chat.answer:action:selected` | `threadId`, `previousId`, `versionId` | The user switched answer versions and the transcript transaction committed. IDs identify turn versions. No-op selections emit nothing. |
| `ai.chat.delegation:action:changed` | `parentThreadId`, `threadId`, `callId`, `status` | A browser-owned delegated child chat was queued or its send settled. The child is `threadId`; `callId` identifies the originating tool call. A detached send does not confirm the child finished generating. |
| `ai.chat.recovery:action:resumed` | `threadId`, `messageId`, `previousRequestId`, `requestId` | Native recovery revalidated the saved turn and committed the assistant row back to pending. Inference can still fail afterward. |
| `workflow.execution:action:complete` | `workflowId`, `messageId` | Workspace-bound completion from a tracked workflow or a trusted workflow emitter. Source listeners retain their existing payload; SDK listeners receive IDs only. |
| `branch.fork:action:after` | `sourceThreadId`, `threadId`, `mode` | A fork committed. `threadId` is the child, and `mode` includes `compacted`. Replaying an existing compaction does not emit a second fork. |

### Narrow the tools offered for a turn

Register `ai.tool.catalog:filter:turn` through `context.hooks.onFilter`. The host supplies eligible tool names and a scope containing `workspaceId`, `threadId` and `requestId`. Return the names to keep. Each trusted filter can narrow the preceding selection. The host retains the original definitions and ordering, ignores additions, and treats a broken SDK filter as an empty selection. This applies to native foreground and background chat preparation, tool discovery, and routed execution. While a browser filter is registered, delegated child turns use browser preparation so the filter can run for each child. Recovery evaluates the current selection and checks it against the saved turn.

```ts
const writingThreads = new Set<string>(); // Populate from the plugin’s writing-mode settings.
context.hooks.onFilter('ai.tool.catalog:filter:turn', (eligible, scope) => {
    if (!scope.threadId || !writingThreads.has(scope.threadId)) return eligible;
    return eligible.filter(name => name === 'workspace_read');
});

context.hooks.onAction('ai.document.edit:action:reviewed', review => {
    if (review.origin === 'editor' && review.accepted > 0) {
        context.logger.info(`Saved ${review.accepted} edits to ${review.documentId}`);
    }
});
```

## Signup verification delivery

The built-in Cloudflare sender handles Basic Auth signup codes when enabled. For another mail service, install a trusted server plugin that sets `event.context.or3SignupMailer` on the Nitro `request` hook. The server resolves the sender when reading registration options and again when registering. A custom resolver takes precedence over the built-in sender.

```ts
type SignupMailer = (message: {
    email: string
    code: string
    expiresAt: number
    signal: AbortSignal
}) => Promise<boolean>

type ResolveSignupMailer = () => Promise<SignupMailer | null>
```

Return `null` only when mail is intentionally disabled. Throw on configuration or service errors. The sender must deliver the code to the supplied mailbox and return `true` only after the provider confirms delivery or queueing. Honor the abort signal. Expiry is in Unix milliseconds. Keep codes out of logs, analytics, invite events and generic webhooks. The built-in sender shares its delivery limits with invitations.

## Invite email delivery

This credential-bearing event is reserved. Generic webhooks cannot subscribe to it or deliver previously queued copies. Check prior webhook registrations and delivery metadata during upgrade. If private links were shared unexpectedly, revoke affected outstanding invitations. Choose either the [site-wide Cloudflare sender](/documentation/plugins/install-and-manage#invite-email) or a custom listener to avoid duplicate emails.

A server integration can subscribe to `auth.invite:action:created` in a Nitro plugin. OR3 emits it once per successful invite creation when a public origin is configured. A signup invitation creates access to a new private workspace. A workspace invitation grants the specified role in an existing workspace.

| Field | Meaning |
| --- | --- |
| `kind` | `signup` or `workspace` |
| `inviteId` | Persisted invitation ID. Use it as the email provider’s idempotency key when retrying. |
| `email` | Normalized recipient address |
| `inviteUrl` | Absolute redemption URL containing the invitation credential. Keep it out of logs and telemetry. |
| `expiresAt` | Expiration as Unix epoch milliseconds for both invite kinds |
| `workspaceId`, `invitedByUserId`, `role` | Workspace invites include the internal user ID attributed to the invitation. The role is `owner`, `editor`, or `viewer`. |

For example, place this in `server/plugins/invite-email.ts` in a source deployment. Supply `sendInviteEmail` using your provider’s server SDK or a mail queue.

```ts
import { sendInviteEmail } from '../utils/mail';

export default defineNitroPlugin(app => {
    app.hooks.hook('auth.invite:action:created', async invite => {
        await sendInviteEmail({
            to: invite.email,
            subject: invite.kind === 'workspace' ? 'Join your team workspace' : 'Create your account',
            text: `Accept your invitation: ${invite.inviteUrl}`,
            idempotencyKey: invite.inviteId,
        });
    });
});
```

Managed public deployments use `https://` plus `OR3_PUBLIC_DOMAIN`. For a source deployment or an override, set `OR3_INVITE_PUBLIC_ORIGIN` to your app’s HTTPS origin, such as `https://chat.example.com`. HTTP is supported for local development on loopback. OR3 skips delivery when the origin is missing or invalid. Manual invite links remain available.

The create endpoint awaits the hook. A listener failure leaves the saved invite valid and the creation response successful. Delivery is best effort. For retries across server restarts, enqueue the email in the listener and let your queue handle delivery. This credential-bearing event is available to server Nitro plugins only.
