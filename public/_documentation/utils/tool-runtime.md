# Chat tool execution in OR3 source

This guide is for contributors changing OR3's host-side chat tools. The client
Vue registry and the server registry are separate runtimes; a tool's `runtime`
field describes placement, not permission to read or change data.

## Choose the authoring surface

The `~/utils/chat/tools-public` import is an alias into OR3's `app/` source. Its
name means that the host module re-exports a convenient source API; it is not
the SDK entry point for an installable plugin. Portable plugins use the
permission-scoped chat tool methods in [`@or3/plugin-sdk`](/documentation/plugins/plugin-sdk#supported-operations)
and the [chat tool recipe](/documentation/plugins/add-features). Trusted-host
packages also use the SDK's qualified contribution surface. Do not ship
imports from `~/`, `~~/`, Nuxt aliases, or app implementation modules in a
plugin package.

In an OR3 source plugin, `defineTool()` validates a definition and gives its
handler a TypeScript argument type. This `.client.ts` example owns the exact
registration and disposes it with an active Vue scope when one exists, and on
HMR:

```ts
// app/plugins/example-tool.client.ts
import { defineNuxtPlugin } from '#app';
import { getCurrentScope, onScopeDispose } from 'vue';
import { defineTool, useToolRegistry } from '~/utils/chat/tools-public';

export default defineNuxtPlugin(() => {
    const definition = defineTool<{ query: string }>({
        type: 'function',
        function: {
            name: 'echo_query',
            description: 'Return a query string.',
            parameters: {
                type: 'object',
                properties: { query: { type: 'string', minLength: 1 } },
                required: ['query'],
                additionalProperties: false,
            },
        },
    });

    const handle = useToolRegistry().registerTool(
        definition,
        async ({ query }) => query,
        { runtime: 'client' },
    );

    const cleanup = () => handle.dispose();
    if (getCurrentScope()) onScopeDispose(cleanup);
    if (import.meta.hot) import.meta.hot.dispose(cleanup);
});
```

Handlers return strings; JSON-encode structured results. Both registries
validate definitions and arguments against the shared JSON Schema validator,
enforce byte limits on arguments/results, pass an `AbortSignal`, and apply a
10-second default timeout. Source registrations can set `timeoutMs`; client
registrations owned by a plugin use the default timeout.

Stopping a call before its handler starts prevents invocation. Once a handler
starts, it must honor its `AbortSignal`; cancellation cannot undo external side
effects. The client's `assertToolAuthorized()` commit guard checks the handler's
timeout signal before and after awaited authorization, so a handler resuming
after timeout cannot make a guarded write.

Thrown handler errors become non-empty tool failures in both runtimes. Their
messages use the shared credential redactor and are capped at 400 characters
before logging, persistence, rendering, or model continuation. Non-string server
results are rejected like non-string client results. A throwing client
`available()` callback excludes that tool and records its error without breaking
the remaining catalog. Failed calls are labeled as failures in the collapsed
activity summary, including when sibling calls succeed.

Parameter schemas use JSON Schema draft-07. Browser and server validation
interpret schemas without `eval` or `new Function`, so the production CSP
does not need `unsafe-eval`. Malformed schemas, unknown keywords and unresolved
references are rejected during registration. `format` remains an annotation;
use constraints such as `pattern` when a string format must be enforced.

## Runtime placement

`runtime` defaults to `hybrid` in each registry. Register matching definitions
and handlers in both runtimes only when the feature is safe and available in
both.

| Runtime | Foreground chat | Background chat |
| --- | --- | --- |
| `client` | Runs in the browser registry. | The server delegates an admitted call to the originating browser through the client-tool bridge when that background path is enabled. The server registry rejects direct client-only execution. |
| `server` | Provider-admitted client execution rejects it. | Runs through the server registry. |
| `hybrid` | Runs through a matching client registration. | Runs through a matching server registration. |

Foreground chat uses `useToolRegistry()` from `app/utils/chat/tool-registry.ts`.
The registry is a host singleton. User enablement is stored in browser
`localStorage` under `or3.tools.enabled`; it is a UI preference, not an
authorization record. The client registry exposes enabled definitions only,
and its optional `available({ workspaceId, threadId })` gate is checked both
when advertising a tool and immediately before execution.

Register server handlers with `registerServerTool()` from
`server/utils/chat/tool-registry.ts`, normally in a Nitro plugin under
`server/plugins/**`. This module has no Vue or browser storage dependencies.
Background workflows use the server registry with their separate
`workflowPolicy`; workflow placement is not inferred from chat placement.

The bundled server bootstrap registers the arithmetic tools `calculate` and
`add_numbers`. Provider and plugin packages register additional server tools.

## Admission, authority, and cleanup

Provider-visible calls carry an admission snapshot. The client checks that the
tool is still enabled, is not server-only, and still matches the admitted
definition. Server execution also checks the admitted definition and rejects
client-only registrations. Callers handling model output must use this admitted
path: the legacy direct client `executeTool(name, args)` call does not enforce
runtime placement by itself. Both admitted and legacy calls enforce global
enablement before execution and at guarded commit boundaries. Trusted Document
AI execution explicitly sets `ignoreGlobalEnabled` because it uses its own
run-specific `enabledTools`; omitting admission does not grant that override.
The server route validates the submitted
definitions and binds server/hybrid calls to the registered definition before
execution.

Admission and schema checks do not authorize a handler's data access. Handler
context can include subject, workspace, thread, message, call and request IDs,
plus an abort signal; absent values are null. Foreground client execution sets
`subject` to `null`, while server background execution supplies the authenticated
user ID. A client handler must not treat this context as server authorization;
check trusted identity and ownership wherever data is accessed. For
origin-bound work, capture the exact workspace/thread when the request starts,
recheck after awaits and before writes, and never retarget work using whichever
pane is focused later.

`registerTool()` returns a registration object with `dispose()`. That disposer
removes only the registration it created and returns `false` after replacement
or prior disposal, protecting a newer owner during HMR or plugin reload.
`registerServerTool()` returns the equivalent owner-bound disposer function.
Prefer those handles for cleanup; name-based unregister functions do not make
the same owner check.

## Source locations

- Client registry and shared types: `app/utils/chat/tool-registry.ts` and `app/utils/chat/types.ts`
- Convenience source exports: `app/utils/chat/tools-public.ts`
- Server registry: `server/utils/chat/tool-registry.ts`
- Source example: `app/plugins/examples/demo-calculator-tool.client.ts`
- Portable authoring: [SDK reference](/documentation/plugins/plugin-sdk), [first plugin](/documentation/plugins/first-plugin), and [feature recipes](/documentation/plugins/add-features)
- Background chat flow: [Background execution](/documentation/cloud/background-execution)
- Deterministic failure and recovery tests: [Chat tool reliability](/documentation/utils/chat-tool-reliability)

Plugins can observe registration changes and narrow eligible tools during native turn preparation. See [workspace lifecycle hooks](/documentation/hooks/reference#workspace-lifecycle-hooks).

## Home tool registration

Opt in on the definition with a top-level `widget` property. The registry keeps the declaration outside provider tool definitions. Only enabled client-capable tools available without a thread qualify. The host validates arguments, checks the account and workspace, and passes `origin: 'widget'`, a null thread and message, and fresh execution IDs. Check the abort signal and call `assertToolAuthorized` again before committing changes. Return JSON as a string from a source handler. Report failures by throwing or returning `{ "ok": false }`.

| Policy | Intended use |
| --- | --- |
| `{ mode: 'read', outputSchema: { 'tasks[].id': 'string', 'tasks[].title': 'string' } }` | Side-effect-free reads only. Each viewer personally approves periodic execution for trusted reads. |
| `{ mode: 'interactive' }` | A low-risk operation such as switching color mode, initiated by a host button. |
| `{ mode: 'confirm' }` | Require user confirmation of the tool and exact arguments before a write. |

Portable plugin registrations have a separate manual Home permission. A chat default of off does not prevent manual use. Explicit registry disablement blocks Home use as well. The host requires an owner or editor to confirm each call on published Home, including reads. A portable plugin cannot opt into periodic execution.

List only display-safe string, number and boolean paths. Use `text` for plain text. Bind a repeated field such as `tasks[].title` with `<div data-repeat="tasks"><span data-bind="title"></span></div>`. The default limit is four items and the maximum is eight. Results are bounded to 512 characters per string and 64 KiB total.

For an action on a row, declare `row: { repeat: 'tasks', label: 'title', path: 'id', argument: 'taskId' }` on the widget action alongside its tool, plugin ID and fixed args. The read and action must belong to the same plugin. Display the label in the repeated markup. Omit the dynamic argument from fixed args. The host takes the ID from the approved result, validates the complete arguments and refreshes automatic reads after success. Manual reads require another user confirmation. Never accept arbitrary tool names or arguments from a frame.

## Tools for MCP inbox agents

Register tools with the existing client or server registry. For plugins, provide a stable owner and an updated revision when behavior changes. Portable tools use their installed source descriptor. Each [agent grant](/documentation/guides/experimental-agent-chat#choose-agent-tools) records the runtime, source, description and schema. A client call runs against the current registration with an authenticated workspace, `origin: 'agent'`, a null thread and a one-use call ID. Keep source and workspace checks through the write. A global chat selection never grants an agent access.

Use `ui.label`, `ui.category` and `ui.descriptionHint` for the permission list. An optional `ui.postReferences` map associates argument keys with post types. Approvals show matching local titles, falling back to the supplied IDs. The lookup does not change the input or send the titles to the agent. For a plain-language prompt, supply `ui.approval` with a `question` containing scalar `{key}` placeholders and a `rememberLabel` describing the ongoing permission. The review lists additional arguments underneath.

When `inbox_read` includes `toolsAvailable`, use `or3_list_tools` with an optional `query` to search up to eight summaries at a time. Pass `nextOffset` as `offset` to continue. Pass `name` to inspect a schema. A single search hit includes it directly.

Call `or3_call_tool` with the current `requestId`, a unique `callId`, `name` and an `arguments` object. Keep the same IDs on retry. If the state is `pending` or `running`, use `or3_tool_result` with both IDs. Check the actual tool response before reporting success. Never replay uncertain writes. Send `inbox_reply` after completing the calls.

A message accepts up to 16 calls, one at a time. Each argument object and encoded result has a 32 KiB limit. Stopping or answering closes that request and removes stored arguments and results.
