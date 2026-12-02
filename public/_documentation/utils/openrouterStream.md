# Chat streaming in OR3 source

`app/utils/chat/openrouterStream.ts` is the compatible host chat streaming entry
point. It delegates provider encoding and decoding to the OpenRouter adapter;
host job operations live in `app/utils/chat/background-job-transport.ts` and
route availability and dispatch ownership in `server-route.ts`. Their existing
exports from `openrouterStream.ts` remain available. These app imports are for OR3 source code; installable
plugins use the permission-scoped methods in the [Plugin SDK](/documentation/plugins/plugin-sdk).

## Foreground route and fallback

The stream tries `POST /api/openrouter/stream` first when the server route is
available. Both the proxy response and the direct OpenRouter response use the
shared SSE parser, so callers receive the same normalized events for text,
images, reasoning, tool calls, and completion.

With SSR auth enabled, the server route is required and resolves credentials
on the server. A missing or failing route returns an error; the browser does not
fall back to a direct request or send a Cloud vault key. In local mode, a
personal key may be sent to the route in `x-or3-openrouter-key`; if fallback is
allowed and the route is unavailable, the direct path sends it as a Bearer
token. A successful server stream ends that attempt. In the optional fallback
path, proxy errors other than 404/405 propagate instead of marking the route
unavailable.

The route-availability result is cached in `localStorage` for 15 minutes. In
the optional server-first path, unmarked 404/405 responses mark the route
unavailable. Network failures preserve the cache, so reconnection can try the
server route again. A failed server fetch does not fall back to direct OpenRouter
while the browser reports offline. When SSR auth requires the server route,
404/405 and network failures throw without marking it unavailable.
The route marks every response it produces with `X-OR3-Stream-Route: 1`. A
404/405 carrying that header is a relayed provider error (for example, no
endpoint supports the request's input), reported as `ERR_UNSUPPORTED_MODEL`;
it never marks the route unavailable or triggers the direct fallback.
The cache can be stale after changing between static and SSR builds or
providers. Clear `or3:server-route-available` (and
`or3:background-streaming-available`) in that case.

Pass an `AbortSignal` to stop a request. The transport applies a response
deadline and an idle watchdog to streaming body reads. `streamedFieldMode` is
normally `delta`; use `cumulative-snapshot` only for an adapter that repeats
the full tool name/arguments in each event.

On the server route, a foreground request is bound to the outgoing response:
when the browser disconnects (Stop, a closed tab, a lost connection) before
provider headers or mid-stream, the upstream OpenRouter request is aborted.
The response-close listener is removed when the foreground handler settles,
including context admission and provider failures. Background jobs are not tied
to it. The route reads the request body through a
bounded reader: 413 above `MODEL_REQUEST_BODY_LIMIT_BYTES`, 400 for anything
that is not a JSON object. That limit only bounds buffering; context and token
limits are still enforced after parsing.

`openRouterStreamWithRetry()` retries retryable transport, 429, and 5xx errors
only until the first event reaches its consumer. After output starts, errors
propagate so a retry cannot silently duplicate already displayed content.

Native chat supplies a captured `contextPolicy` to the complete-body admission
helper. It preserves every selected message and accounts for tools and request
configuration, including the provider search tool injected by Web search. The
detached provider body admitted is the body dispatched and measured. The legacy
host envelope retains the saved selection for server authorization. The OR3 server receives only versioned user choices in `_context`,
resolves the selected model through the SDK catalog, and validates before
provider dispatch or durable job admission. Direct OpenRouter requests omit
the envelope. Callers without a captured policy retain their legacy contract;
the unbound native continuation helper rejects missing policy explicitly.

The server reuses positive capacity lookups for up to five minutes, scoped to the provider, endpoint, and API credential. Switching models can reuse the same catalog. A missing model triggers a fresh lookup.

That catalog lookup retries connection errors for at most about 10 seconds and
is abandoned after 15 seconds. An unreachable catalog is a provider outage
(`ERR_PROVIDER`, HTTP 502), not `model_metadata_unavailable`. Browser catalog
loads share the bounded retries but not the deadline.

OpenRouter reserves credit for `max_tokens`. When the reply uses the default
allowance (no `requested_completion_tokens`) and OpenRouter answers 402 with
the number of tokens the key can afford, the request is sent once more at that
size if it is at least 1024 tokens (`sendWithAffordableReply` in
`shared/openrouter/credit-retry.ts`). The server route, background jobs (plain
and tool loop) and the direct browser path all use it. An explicit allowance or
a smaller affordable size keeps the credit error.

An explicit provider `context_length_exceeded` or `context_window_exceeded`
machine code becomes permanent `ERR_CONTEXT_FULL`. Native outcomes report
`context_full`; recovery copy suggests compaction, editing, or a larger supported
model. No context failure triggers trimmed input or an automatic retry.

## Background jobs

`startBackgroundStream()` posts `_background: true`, the originating thread
and message IDs, an admission ID, history admission, and optional tool/runtime
metadata to `/api/openrouter/stream`. The server must confirm admission with a
JSON job ID. An unsupported or malformed admission is an error; this helper
does not silently start a second execution mode. Polling, SSE attachment,
cancellation, and retryable status errors are provided by the host job transport.

If all transport attempts lose the admission response, one bounded recovery
lookup uses the captured workspace and admission ID. A matching version-1 job
reattaches even if it already finished. Permanent refusals and Stop do not probe.

Background mode requires the SSR server route and the server's feature flag.
The client availability cache can be cleared or stale; explicit runtime
configuration takes precedence. The exact request eligibility, authorization,
job lifecycle, and browser bridge are documented in [Background execution](/documentation/cloud/background-execution).

## Host source boundary

The shared SDK client accepts its native `httpClient` option for host-owned
transport guards. Workflow model/caption fetches use it to check the captured
run rather than the visible pane. Server workflow fetches additionally verify
the persisted job/message, fresh write membership and canonical nullable owner.
These guards also run on SDK transport retries.

The import path `~/utils/chat/openrouterStream` resolves within OR3's `app/`
tree and is not part of the portable plugin SDK. Portable model and tool work
must use the currently supported, permission-scoped SDK surface. See the
[SDK support table](/documentation/plugins/plugin-sdk#supported-operations)
before adding a portable operation.
