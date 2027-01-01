# Background Execution (Streaming + Workflows)

OR3 supports SSR background jobs for chat streaming, tool execution, and workflows so work can continue when the user detaches or navigates away.

This document covers the implementation currently wired in:

- Chat background streaming (`/api/openrouter/stream` with `_background: true`)
- Background job status/reattach APIs (`/api/jobs/:id/status`, `/api/jobs/:id/stream`, `/api/jobs/:id/abort`)
- Workflow package background execution (`/api/plugins/or3-workflows/workflows/background`)
- Workflow package HITL responses (`/api/plugins/or3-workflows/workflows/hitl`)

## Enablement and Boundaries

Background chat execution is available only when SSR auth, canonical sync, and
server routes are active.

- Runtime gate: `runtimeConfig.public.backgroundStreaming.enabled === true`
- Server gate: `runtimeConfig.backgroundJobs.enabled === true`
- Main envs:
  - `OR3_BACKGROUND_STREAMING_ENABLED=true`
  - `OR3_BACKGROUND_STREAMING_PROVIDER=memory|sqlite|convex|...`
  - `OR3_BACKGROUND_MAX_JOBS=<n>` (default 20)
  - `OR3_BACKGROUND_MAX_JOBS_PER_USER=<n>` (default 5)
  - `OR3_BACKGROUND_JOB_TIMEOUT=<seconds>`
  - `OR3_BACKGROUND_ENCRYPTION_KEY=<random secret of at least 32 characters>`

`OR3_BACKGROUND_ENCRYPTION_KEY` is required when background streaming is
enabled. It is read at runtime by prebuilt containers and is intentionally not
derived from authentication secrets, so disposable build-time values can never
decrypt persisted user credentials.
Keep this key stable across restarts and replicas; rotating it makes jobs
admitted under the previous key unrecoverable.

If the server route is unavailable (static build, stale route cache, or wrong dev process), background start fails and client helpers cache unavailability.

Eligibility on the client requires all of the following:

- `runtimeConfig.public.backgroundStreaming.enabled` is true (config flag)
- `runtimeConfig.public.sync.enabled` is true
- Model modality is text-only (`modalities === ['text']`). Models whose catalog
  `output_modalities` include `image` (routers excepted) request image output
  and stream in the foreground, because background jobs persist text only.
- An authenticated SSR session with an active workspace exists

Eligible chat turns start as server-side background jobs whenever background
streaming is enabled. There is no separate start-mode setting.

The outgoing user message and its pending assistant response are saved
together before server admission. If the browser closes before admission, the
pending response becomes retryable after its foreground lease expires (up to
30 seconds). A retry is explicit so an uncertain attempt is not sent twice.

## Chat limits

Tool rounds are unlimited by default. Users can set a limit in **Dashboard → Settings → AI Settings → Tool round limit**. In **Admin → Workspace → Chat limits**, instance administrators can set a ceiling of 1–100 rounds and configure how many generated images OR3 saves per response (0–24, default 6). Leave the instance tool field blank for unlimited. The stored instance setting `OR3_CHAT_TOOL_ITERATIONS` uses `0` for unlimited.

An owner of the active workspace with a deployment administrator grant can set lower limits when the sync provider supports those grants. A blank workspace tool field inherits the instance limit, while **Use instance limits** clears both workspace overrides. The lowest configured limit applies.
If an instance
limit is lowered below a saved workspace override, the lower instance limit
applies. Changes apply to new responses; a background job keeps the limits it
captured when admitted. An open page reuses the workspace limits it read for up
to a minute, so a change can take that long to reach foreground responses there.
If that refresh fails, the page keeps the limits it last read for the workspace.

The image setting limits images saved by the app, not images a provider may
already have generated. Foreground tool limits are enforced by the app, so
these settings are operational controls, not a spending or security quota for
provider credentials.

Background chat admission requires a coherent job-provider capability set:
`claimJob`, `claimNextJob`, `renewJobLease`, `updateJobExecution`,
`saveTerminalSnapshot`, `setHistoryPhase`, and `getPendingHistoryJobs`. A
provider missing any of these is rejected before job creation or model execution;
recovery workers use the same requirement. Providers must implement fenced
checkpoint and terminal writes, including for server-side tools. Providers can
also implement optional `completeAdmissionHistoryPhase` (atomically transitioning
`admission_pending` to `ready` while still streaming or `finalization_pending` if
already terminal) and `deferHistoryRetry` (per-job retry backoff so one failing
history delivery cannot starve unrelated workspaces); recovery workers fall back
safely and isolate per-job errors when those optional hooks are absent.

Polling and SSE project the same current attempt and visible content, reasoning,
tools, workflow, usage, and terminal state. An attempt change resets the client
projection; stale live state from an older attempt is ignored.
SSE clients request `stateDeltas=1` to avoid repeating unchanged tool and
workflow state. A response with `stateDeltas: 1` on the event can omit unchanged
fields in a delta and uses `null` to clear a previously sent field. Snapshots,
status updates, attempt changes, and terminal updates contain full state. Older
clients receive full frames; clients treat unmarked frames from older servers
as full state.

Server tools run in the background tool loop. For browser-only tools, the client
checks `/api/jobs/client-tool/capability` before admission. If the selected job
provider lacks the durable claim/settle bridge, that turn uses the foreground
tool loop. The server also rejects an unsupported browser-tool admission before
creating a job or contacting the model.

### Durable server tools

A trusted server tool can checkpoint private state in the chat job, reuse a saved outcome, and publish each result as it finishes. The worker keeps its renewable job lease and one worker slot while running tools, including video polling. This path uses the chat job provider directly. It has no dependency on Workflows.

[Managed media tools](/documentation/plugins/or-media) automatically use the workspace’s existing storage provider when background streaming, persistent jobs with lease recovery, the browser tool bridge, canonical chat history, tool result retention, workspace items, posts snapshots and file sync are available. No media-specific storage settings are required. Static builds, in-memory jobs and incompatible providers keep media in the foreground.

Each generated file goes straight to the configured storage provider under the normal workspace permissions, upload limits and quota. The job stores the content hash, upload identifiers and Files sync operation IDs. It keeps media bytes and signed upload URLs out of the job record. A replacement worker can finish an interrupted commit or replay the same Files writes. If a provider assigns its object ID only after upload and that response was lost, recovery depends on whether OR3 can match the file by hash in the workspace.

Check that the signed-in capability response includes `durableMediaVersion: 1`. For a test, send a job in a non-project chat with Files and the tools enabled. Once the server accepts it, close the tab, reopen the chat and verify that the files and inline results appear. On a test instance with a simulated provider, stop the worker after a video polling handle is saved. A replacement should resume polling and issue no second generation POST.

The server captures default model IDs for the turn and checks the active account, workspace, generation, model policy and billing credential before dispatch. It can resolve synced SHA-256 attachments and up to twelve recent verified same-chat results. Wait for sync or attach the original file when a reference is unavailable. Changes to defaults and other browser-only tools still need the originating browser.

The worker can run up to five independent calls at a time. Calls that depend on a previous output wait. The worker polls for up to 15 minutes from call start. If polling times out or temporary failures exhaust the retries, the originating user can retrieve the existing video from the card for up to 24 hours. The encrypted handle is bound to the account, workspace, endpoint and billing connection. Provider retention may be shorter. A worker that stops before the upload completes can lose an image. If OR3 cannot confirm the outcome or recover the original result, it stops without resubmitting the paid request. Check Files and provider activity before explicitly trying again. Stop cannot guarantee a provider refund.

### Delegated chats and browser tools

Without a compatible durable provider, `delegate_chat` waits for a child chat
in the originating browser, even when the parent is a background job. Keep that browser open until the response is
received. While the authorized browser remains connected, it refreshes the
parked parent's activity and uses a bounded two-hour delegation wait; normal
provider limits still apply. Cancellation propagates to the child. An
interrupted browser execution is not automatically repeated: inspect the saved
child chat before explicitly retrying.

Before claiming or executing a browser tool, the client rechecks that the
originating canonical message still belongs to the pending generation. A local
history read failure defers execution; it is not a tool failure. If the message
has finished or been replaced, retries stop and existing execution evidence is
retained until the server confirms the outcome.

Newer clients and servers can capture the selected system prompt in private
background job state for durable delegation. This metadata alone does not
enable durable delegation or change the browser requirement. It excludes
historical system messages and is omitted when preparation depends on browser
hooks or the server does not support the metadata format.

The durable admission protocol uses `_durableDelegation: 1` on a
background request. The server accepts it only with matching job and sync
capabilities, captured defaults and context, text output, and a fully
server-executable tool set apart from delegation itself. It rejects unsupported
requests before creating a job instead of silently switching modes. The field
is private routing metadata and is not sent to the model provider. The client
selects this protocol only when discovery and request preparation establish
eligibility. Browser-run delegated chats need the originating browser to stay
open until they finish. Native SQLite provider 0.0.25 supplies this capability
with a compatible host. D1 lacks this capability.

The [updated Convex source](/documentation/cloud/provider-convex#sync-and-agent-compatibility)
supports durable delegation with a matching backend and host. Use the same
Convex deployment for jobs and workspace history. A worker claims a saved wait
under a lease and checks its revision before admitting children or resuming
the parent. Concurrent stops and admission completion settle against the stored
job. A stopped parent waits for the child outcomes before finalization.
If the workspace changes during that decision, the worker checks again.
Failed history deliveries wait at least 15 seconds before another attempt,
or 30 seconds for delegated recovery. Other due jobs can proceed in the meantime.

For eligible durable calls, child activity can show waiting, working, or saving.
Saving means the child has finished model execution and its canonical history
is still being finalized; it is not a completed result. These live labels are
derived from the matching child job and are not stored as final outcomes.
When a durable child chat is opened on another device, its composer starts with
the model and variant used for that child once its history syncs. A saved
per-chat choice or an explicit return to inherited settings takes precedence.
The durable path also distinguishes unavailable child history from
an unknown model outcome. If both apply, the activity shows both; the parent
cannot automatically delegate again in the same turn.

The versioned durable-delegation provider contract also requires
`deferDelegationHistory`. It must postpone only the specified job generation and
pending history phase, so denied or temporarily unavailable history cannot
starve other jobs. A deferred job is retried without marking its generation
as failed. With matching host and native SQLite provider support for
`getShutdownBlockerCount({ allowPersistedDelegation: true })`, saved delegation
waits and terminal delivery can remain pending across a dashboard restart.
Active model work, live or indeterminate worker leases, and in-flight execution
or reconciliation still block restart. This opt-in accounting ships in native
SQLite provider 0.0.26 with OR3 Cloud 0.1.98. Earlier providers and providers
without the option retain conservative blocking behavior.

SQLite delegation preserves malformed checkpoints in quarantine and leaves
unrecognized checkpoint versions untouched. With the opt-in accounting above,
unleased retained evidence does not prevent restart; it is not discarded,
replayed, or marked successful. Its recovery diagnostics report bounded lists of opaque job
IDs without logging checkpoint contents, including after a server restart.
The saved delegation deadline still stops admitted children if the authorization
service is unavailable; starting work or delivering results continues to require
current authorization.
Unreadable tool or workflow data on a parked job is also quarantined. Recovery
preserves that data, stops linked children of a stopped parent, and honors the
saved deadline for children of an active parent. Other eligible history and
delegation work can continue.
Use a compatible host and provider to investigate those IDs and preserve the
database and job evidence; automated repair is not provided.
Do not clear checkpoints or downgrade to a worker that does not understand them.
If the originating user permanently loses workspace write access or the
workspace is deleted, terminal history cannot be delivered under that user's
authority. The SQLite delegation implementation retains the affected parent and
child evidence. The opt-in accounting allows restart once execution has stopped,
even when delivery cannot recover. If access can legitimately be restored,
normal recovery can finish delivery without repeating a model request. Restart
does not grant access or repair damaged evidence. Preserve the database and
evidence; do not clear pending state or downgrade to a worker that cannot
understand it. See [server restarts](/documentation/cloud/operations).
The migration also preserves malformed legacy execution JSON separately
and fences the affected job and history delivery. The original bytes can contain
private job data, so protect the database and its backups accordingly. The
migration can resume after an interrupted step; this has been tested locally
with SQLite and a D1 emulator, not on a deployed D1 service.

Every nonempty tool result is retained through the selected
sync gateway's optional `retainChatToolResult(actor, { admission, callId, reference, rows })` method.
The provider authorizes the current workspace writer and live admitted generation,
validates that the reference and chunks belong to that parent message and tool call,
then commits immutable workspace KV chunks and contiguous change-log versions in
one transaction. Identical replays allocate no versions; conflicting or deleted
artifacts fail closed. The terminal tool receipt contains a bounded reference.
Providers without this method keep the complete result inline in the tool
receipt, as earlier releases did; a result that then exceeds the canonical
message limit fails that history delivery. Update the provider to store tool
results as chunks; the installed package version alone does not prove that its
deployed backend has this method.

## Chat Background Streaming Flow

1. Client starts with `startBackgroundStream(...)` in `app/utils/chat/openrouterStream.ts`.
2. Request body includes:
   - `_background: true`
   - `_threadId`
   - `_messageId`
   - `_backgroundAdmissionId` (stable per user-initiated send; transport retries reuse it)
   - `_history` (version 1 immutable thread/message admission envelope)
   - optional `_toolRuntime` map (`toolName -> runtime`)
   - native `_context` version 1 (captured nullable user maximum and explicit
     reply allowance; advertised capacity is resolved independently by the server)
3. `POST /api/openrouter/stream` validates auth/session and background params.
4. The selected sync gateway atomically writes the admission rows, contiguous
   change-log versions, and an idempotent generation receipt. Only then can the
   server claim the job and contact OpenRouter.
   A new chat is checked for canonical project ownership after this admission,
   when its thread exists. Unsupported ownership saves a terminal error snapshot.
   Resumed chat jobs and every tool-loop model request recheck current workspace
   write access and canonical ownership immediately before dispatch, including
   after an awaited ownership read. Removing membership or changing the user
   to a viewer prevents the next model request; existing read-only history
   tools retain their read authorization.
5. `server/utils/background-jobs/stream-handler.ts` runs the stream loop and writes:
   - content deltas
   - reasoning deltas (reasoning-only progress counts and streams independently)
   - `chunksReceived`
   - optional `tool_calls` metadata
   - a single terminal snapshot (`content`, `reasoning`, `tool_calls`, `error`) that
     moves the job's durable `history_phase` to `finalization_pending`
6. Viewers receive live updates through SSE (`/api/jobs/:id/stream`) and/or polling (`/api/jobs/:id/status?offset=N`).
7. On terminal state (`complete|error|aborted`), status is persisted and notifications are emitted when no viewers are attached.

An answer stopped by a model output limit keeps its partial text and the cutoff
notice in canonical history. Continue can append to a nonempty answer after
reconnecting or reloading.

Native context metadata remains in the existing durable execution body through
tool checkpoints and worker recovery. Every native tool-loop provider request
checks the full payload against independently resolved capacity and the captured
maximum. An accepted oversized tool result stays durable, and the next request
stops with `context_full` before another fetch. Recovery retains completed tool
receipts and cannot replay the accepted tool. OR3 internal fields never enter
OpenRouter parameters or request-usage fingerprints. Legacy admissions without
the native envelope retain their existing compatibility boundary.

Admission uses one provider transaction. An existing job with the same scoped
admission ID is returned. For a new job the provider checks global, per-user and
per-workspace limits before inserting the row. Concurrent requests therefore
cannot oversubscribe the configured caps or launch the same paid generation twice.
Transport retries reuse the admission id even after a terminal result; an
explicit user retry creates a fresh id.

A request that asked for background execution never silently falls through to a
client-bound foreground stream. If the server has background execution disabled
it returns `503 { code: 'background_streaming_disabled' }` before contacting
OpenRouter, and the client caches that capability rejection for the session.
The server response also carries `historyVersion: 1`. A missing/mismatched
version or a gateway without `backgroundGenerationHistory: 'v1'` fails closed
with `background_history_unsupported` before model execution.

### Persistence and idle maintenance costs

Text and reasoning accumulate until 16,384 buffered characters or the 500 ms
checkpoint interval. The server publishes those deltas once the provider confirms
the write. Tool transitions and terminal results flush outstanding output.

Convex progress mutations atomically check abort/lease state and avoid a second
full job read after each checkpoint. Viewers reconcile a small owner-scoped
control record (status, attempt, lease identity and monotonic progress revision).
Same-process producers broadcast each committed checkpoint. Remote viewers keep the
existing polling cadence but fetch growing response bodies only when their
revision changes; a revision is captured before reading the snapshot so
concurrent progress cannot be hidden. Terminal and changed output still use the
full snapshot recovery path. Deploy the updated `background_job_controls` schema and
`backgroundJobs:getControl` together; legacy jobs use the existing full-row
fallback.

Each healthy server checks for expired worker leases every five seconds, about
12 empty claim queries per minute when idle. A worker closes its upstream request
if its last confirmed lease expires before its renewal is acknowledged.
History and delegation maintenance
back off to 60 seconds while idle. Cleanup runs at most once per minute per
process. Newly admitted jobs start through their admission path. Shutdown
cancels the timers.
Recovery phases run independently: a transient cleanup, history-delivery, or
delegation error does not prevent other phases from making progress. A failed
delegation attempt is retried; any lease it still holds expires normally, and the
error itself does not invent an outcome. During shutdown preparation, existing bookkeeping can
continue, but new model work is not claimed.

### Cancelling before the job ID exists

`POST /api/jobs/admission-abort` accepts `{ admissionId, workspaceId }`; the browser
captures the originating workspace when admission begins. The body may be at most
8 KiB; a larger one is refused with `413` before the session is checked, so the
rest is never held in memory. Current write membership
in that workspace is required. The server binds the provider's idempotency key to
the authenticated user, workspace, and opaque admission ID, so cancellation and
duplicate admission cannot collide across users or workspaces. Providers implement
the durable `cancelAdmission` contract. A leased chat records cancellation intent
for the worker to settle. If admission has yet to commit, the provider records
a cancellation marker in the job store
(memory, SQLite `background_admission_cancels`, Convex
`background_admission_cancels`) and `createJob` observes the same record inside
its admission transaction, rejecting creation with `AdmissionCancelledError`.
A Stop therefore cannot be lost to a crash or a second worker, and a late
admission can never launch work. Providers that predate the contract fall back
to the in-process marker, which is best-effort and logged.

Admissions created before scoped keys were introduced remain cancellable by their
known job ID; the new admission-cancellation route does not target their raw keys.

### Admission recovery and cancellation outcomes

After an uncertain start exhausts transport retries, the browser probes
`GET /api/jobs/admission/:admissionId?workspaceId=...` using the original
workspace and admission ID. The route requires fresh workspace read access and
the same scoped key as creation. A provider outage is not reported as a missing
admission. The browser verifies canonical history, thread, and message identity
before attaching; completed jobs attach too, so a lost response does not invite
another paid generation. If recovery cannot establish the result (including a
malformed successful start response), an explicit uncertain-admission error retains
the original admission ID. Send and Continue leave canonical rows pending and
warn against resubmission instead of turning uncertainty into a failed generation.

After reload the browser retries the admission lookup a limited number of
times and can try again when connectivity returns. A connection or sign-in
failure leaves the result pending. Reconnecting uses the original admission
and does not submit another generation.

The event stream sends named `heartbeat` events during quiet periods. If the
browser receives neither job data nor a heartbeat for 45 seconds, it closes
that connection and falls back to status checks and reconnection. This
timeout does not cancel the server job.

A matching finalization receipt still acknowledges the original request after its
thread is deleted. A workspace member with read access can look up their own
receipt. Deploy the matching SQLite or Convex sync adapter with the host. If an
older adapter reports a replay without identifying whether it already finalized,
the job stays pending until the upgraded adapter can resolve it.

Cancellation responses distinguish `aborted`, `cancel_requested`,
`already_terminal`, `abort_rejected`, and `abort_error` (known-job abort also
returns `not_found`). A recorded admission marker is shown as Stop requested,
not as confirmed execution termination. The browser only projects an aborted
assistant row after confirmation; otherwise canonical history stays
authoritative. A provider's aborted status confirms its cancellation transaction,
not rollback of a tool side effect or acknowledgement from every remote service.
Workflow stopped snapshots are projected only from authoritative aborted status;
refused/failed stops cannot pre-write a stopped workflow. Polling and SSE derive
the same stopped view after reconnect without mutating terminal provider records.
A confirmed cancellation includes workflow progress saved while the stop was in flight.
A failing live viewer callback leaves generation and the other viewers running.

### Terminal retention and transport errors

Viewers attached to the same server share one poller per job. If the viewer
supplying provider reads disconnects, another connected viewer takes over.
Once a streaming job has no local producer or viewers, the server releases
its in-memory snapshot after 30 seconds. A later viewer can recover from the saved job.

Terminal jobs are retained for 24 hours (`completedJobRetentionMs`) as the
durable buffer the browser uses to persist completed output after navigation or
disconnect. Deleting them earlier risks losing a completed answer when no client
was attached at completion time.

Transport, protocol, and auth failures while polling or watching a job never
rewrite the assistant message as a failed generation. The server closes an SSE
viewer instead of emitting a synthetic terminal `error`, and the client
classifies retryable failures (network, timeout, 429, 5xx), pauses on auth, and
stops reconnection on malformed protocol responses. A job confirmed missing via
bounded 404s is projected as `stream_interrupted` so Continue is offered.
While a viewer reconnects, the chat shows a temporary status without changing
the saved generation outcome. When the browser reports that it is offline,
the viewer closes its stream and pauses automatic status requests. Tracking
resumes from the last text and reasoning offsets when connectivity returns.
Stopping the tracker cancels the wait.

If canonical history has already finalized the same generation, the browser
ignores late streaming projections and rereads the current message before
updating the view. An edit, deletion, or replacement generation is therefore
not overwritten by an older terminal snapshot. The server job outcome remains
separate from the saved message shown in the chat.

Viewer queues retain delivery state without server-only execution input or worker leases. A large input history therefore does not consume the output viewer queue.

### Output limits

Canonical sync history has a per-operation ceiling (`MAX_SYNC_PAYLOAD_BYTES`,
256 KiB). When canonical sync is enabled, generated output is bounded
*before it is accepted* by `MAX_CANONICAL_MESSAGE_OUTPUT_BYTES` (224 KiB),
counting JSON-escaped text and reasoning, tool arguments, result references, and terminal fields.
Full retained results have their own per-result limit (256 KiB), outside the
assistant budget; their complete contents remain available for reload and model replay.
Exceeding the budget stops the stream with an explicit `OutputLimitExceededError`; the
accepted prefix is preserved and the message is finalized as failed, never
silently truncated. Local-only workspaces do not have canonical history and keep
the larger in-memory stream cap (4 MiB).

### Generation history phases

Jobs carry a durable `history_phase` (`ready`, `admission_pending`,
`finalization_pending`, `committed`, `superseded`, `blocked`). Reasoning and the
terminal snapshot persist independently of the client, and recovery resets both
text and reasoning to their checkpoints together. Retention cleanup only deletes
terminal jobs whose history phase is settled (`ready`/`committed`/`superseded`),
so a completed generation whose canonical write is still pending is never lost
to retention. The recovery scan delivers both pending phases without rerunning
model work. Admission and finalization each use a
`(workspace, generation, stage)` receipt, so a process crash can replay either
transaction safely. After job cleanup, a matching settled admission returns
`status: "settled"` and the client uses canonical history. Finalization commits only while the assistant row still has
the admitted generation and clock; deletion, editing, or a newer generation
records `superseded` instead of overwriting newer history.

## Process Restart Recovery

Chat jobs stored by a durable provider include the request body and an
authenticated-encrypted OpenRouter credential. A process-local worker claims each
job with a 30-second renewable lease. On startup and every five seconds, each
server claims unowned or expired jobs and resumes them. Provider writes carry the
lease owner, so a stalled process cannot append or complete after another process
has taken over.

OR3 records each model dispatch before opening the upstream connection and publishes
text and reasoning after their checkpoint is saved. If a worker dies after recording a
dispatch, recovery keeps the saved answer and marks the generation interrupted. Use
**Continue** on that answer to request more text. A job that was still waiting for its
first dispatch can start on the surviving server. Tool results are checkpointed before
the next model call. A model that sends only keepalives times out on the upstream
idle deadline. Growing tool arguments and reasoning count as model progress. If a process dies while a tool may be executing, the job fails
with an explicit retry message instead of risking a repeated side effect.

The credential envelope uses the dedicated runtime-only
`OR3_BACKGROUND_ENCRYPTION_KEY`; plaintext API keys are never passed to the job
provider. Durable restart recovery requires a durable provider such as SQLite
or Convex.
The `memory` provider remains intended for development and loses its rows on a
process restart.

SQLite stores job rows, workflow snapshots, inactivity timestamps,
cancellation, and worker leases in the same database used by OR3 sync. A Nitro
HMR/module reload therefore cannot make a live job disappear from the status or
abort routes. Selecting an unregistered non-memory provider fails startup rather
than silently degrading to process memory.

When using Convex, deploy the provider version and its bundled Convex
schema/functions together; background admission fails closed if the selected
adapter does not provide the durable claim contract.

Continue uses this same path for eligible text models. The job starts with the
existing answer and reasoning as its durable base, and the shared continuation
normalizer removes the `>>` marker and likely word or phrase replays on the
server. As in the foreground, marked continuations preserve repeated digits,
syllables and leading spaces across stream chunks. Switching threads during
admission or generation detaches the UI while the job continues.

## Background Tool Execution

When tools are included in the background request, the server switches to `consumeBackgroundStreamWithTools(...)`.

- Tool calls are captured from streamed `tool_call` events.
- Server executes each call through `executeServerTool(...)`.
- Tool state is persisted on the job in `tool_calls` with statuses:
  - `loading`
  - `complete`
  - `error`
  - `skipped`
  - `pending`
- Client-only calls park the durable job and are delivered over the existing
  job stream. One browser tab claims the call, executes the exact admitted
  definition through the client registry, and posts a bounded result before
  the server resumes the same tool loop.
- Detached trackers remain active across chat navigation. On startup, recent
  pending rows are restored so browser calls can resume after reload. A local
  execution journal retries completed delivery and reports an unknown outcome
  instead of repeating an interrupted mutation.
- Browser claims bind a SHA-256 digest of the actual call, admitted definition,
  and originating user/job/workspace/thread/message to the existing opaque claim
  token. Diagnostic argument fingerprints do not authorize execution. The claim
  response, browser snapshot, journal and result route verify this binding.
  Legacy or mismatched journals report an unknown outcome rather than replaying
  an old result or automatically repeating a side effect. Corrupt journals fail
  closed, and age-based cleanup drops retained output while preserving execution
  tombstones until authoritative terminal cleanup. Logout also scrubs payloads
  into identity-free tombstones, since signing out does not prove remote jobs
  stopped; a later sign-in must not repeat a possibly executed mutation.
- Immediately before entering a browser handler, a bounded validation request
  checks fresh workspace access, claim token, expiry and current payload. This
  asynchronous guard runs outside Dexie transactions; transaction-local guards
  only recheck local identity, expiry and authorization. Normal re-parking uses
  a fresh claim, so the provider's atomic token comparison fences replacement.
  These checks cannot roll back a side effect already started, or guarantee
  revalidation after arbitrary delays inside a third-party tool handler. Manual
  browser-storage clearing or storage destruction removes replay evidence and
  remains outside these at-most-once recovery guarantees.
- Tool outputs are appended as tool messages for follow-on turns.
- The effective instance and workspace chat limits cap tool-loop iterations. The default is 10; administrators can configure a different limit.

## Background Workflow Execution

Workflow execution requires the installed and enabled `or3-plugin-workflows`
package. Its server routes are dispatched through the host's authorized plugin
API; there are no core `/api/workflows/*` routes.

The workflow package starts work with
`POST /api/plugins/or3-workflows/workflows/background` and owns canonical
workflow lookup, execution, node transitions, output, and HITL coordination.
The host supplies auth, sync, model/tool, job, and notification services through
`server/utils/background-jobs/plugin-server-services.ts`. Those services require
SSR auth, enforce `can('workspace.write')`, and check
the `workflow:background` rate limit before execution. Workflow jobs use
`kind: 'workflow'` and publish `workflow_state` snapshots.

See [Build and run a workflow](/documentation/workflows/editor) for package
enablement, foreground/background behavior, and checkpoint recovery.

`workflow_state` is persisted on the background job and includes execution state, per-node states, HITL requests, output, and version counter.

The host stamps every new workflow job with its authenticated originating workspace.
This scope contains no chat recovery body or credential envelope. Its settled history
phase excludes it from chat-worker claims while preserving normal terminal retention
in the existing SQLite and Convex providers.

The Workflows package passes that job ID and the originating user, workspace,
thread and execution-message IDs to every model and server-tool call. The host
checks the active job, current write membership, live execution message and
canonical chat ownership before dispatch. Tool results are checked again before
delivery. Job and request cancellation reach both model requests and tools.
Older Workflows packages that omit this authority refuse with an upgrade message;
job admission alone cannot authorize subsequent work after a project move.

Cancellation is authoritative at the provider. External providers are polled
through a run-local abort signal so Stop interrupts the active model request and
prevents later nodes from starting. The abort response also emits a terminal
workflow snapshot immediately; the card, node spinners, and composer Stop button
do not wait for a refresh or a later poll.

## HITL Pause/Resume

Workflow HITL requests are persisted in `workflow_state.hitlRequests`.

- Pause occurs when engine emits `onHITLRequest`.
- Client responds via `POST /api/plugins/or3-workflows/workflows/hitl` through the workflow host bridge.
- Endpoint is SSR-gated, `can()`-gated, and rate-limited (`workflow:hitl`).
- The workflow package resolves the persisted request and unblocks its waiting execution.

## Reattach and Recovery

Client tracking is handled by `app/utils/chat/useAi-internal/backgroundJobs.ts`:

- Prefers SSE (`/api/jobs/:id/stream?offset=N`)
- Falls back to polling (`/api/jobs/:id/status?offset=N`)
- Persists incremental updates into Dexie assistant message records as local
  projections; version-1 canonical jobs suppress client outbox capture because
  the sync gateway owns admission and terminal history
- Restores `tool_calls` and `workflow_state` into message `data`
- Emits workflow hooks:
  - `workflow.execution:action:state_update`
  - `workflow.execution:action:complete`

After the first status snapshot, the browser sends the text and reasoning offsets it has already received. The status endpoint returns the new portions. A new generation attempt restores the full snapshot.

Offset polls can opt in with `tv=1`. For large results in bounded
lists of completed tools with no nested data, the server returns
the full visible tool list and an opaque `tool_validator`. The browser echoes only
that token in `tv` on subsequent polls in the same run and attempt. A matching
`tools_unchanged` response reuses the retained list before delivering updates.
Changes, resets and terminal responses use normal snapshots. An invalid reuse
response disables reuse for the rest of the poll run. Older clients and
servers continue to exchange full tool lists.

Each job has one process-local tracker and one adaptive reconciliation transport,
regardless of viewer count. An attach sends its authorized snapshot immediately.
Servers spread the first follow-up read across the polling interval. A disconnected
viewer releases its role as the polling source. Reads time out after five seconds,
and a driver call that ignores cancellation still counts toward the two outstanding
reads allowed for that job. Optional child status reads wait up to one second and
leave room for a viewer to recover. Healthy SSE delivery suppresses hot polling. Polling
uses typed retryable transport/rate-limit/server errors with bounded jitter,
limited not-found reconciliation, and one bounded auth refresh. A transient poll
or Dexie failure does not fabricate model completion, cancel a valid server job,
or advance the durable offset. Terminal provider state is normally projected into both
Dexie and the live card from the same normalized snapshot, including lost-job
reconciliation where the server has no final workflow payload.

Foreground and background provider consumption use the same pure normalized
stream reducer. It owns iteration boundaries, cumulative text/reasoning limits,
tool-call state, and terminal-state validation, with parity fixtures covering the
durable records produced by both execution paths.

The tracker captures the originating workspace database. Navigation can detach UI
subscribers, but completion persistence always targets that original database.

This is what keeps background output visible and restorable after navigation/reload.

## Job Payload Contract

Background job APIs include these metadata fields:

- `tool_calls?: Array<{ id?, name, status, args?, result?, error? }>`
- `workflow_state?: WorkflowMessageData`

Polling/SSE support delta mode:

- `content_delta`
- `content_length`
- `offset` query parameter for incremental fetch

Viewer queues have a byte high-water mark. Slow consumers are disconnected through
the same idempotent cleanup path used for request close/cancel, and reconnect from
their last durable offset. Provider and Dexie writes are coalesced by time/size and
terminal state always flushes pending text, reasoning, image, tool, and workflow
metadata.

Every upstream operation composes caller cancellation with a response-header
deadline. Streaming bodies also have a per-read idle watchdog. Caller aborts,
response timeouts, and idle timeouts remain distinct typed outcomes so retry and
terminal persistence cannot mistake a timeout for successful completion.

Buffered (non-streaming) provider bodies also have a byte ceiling and a total
deadline, because an idle watchdog never stops a body that keeps arriving. A
rejection body is limited to 64 KiB and 15 seconds; past either, the body is
discarded and the error is reported from the HTTP status alone, without a resend.
Successful bodies have per-operation ceilings (1 MiB for decisions and memory,
8 to 32 MiB for catalogs and completions). Legitimate streaming replies are not
capped by these limits. Use `readResponseTextWithIdleDeadline` or
`readResponseJsonWithIdleDeadline` (`shared/openrouter/deadlines.ts`) instead of
`response.text()` or `response.json()` when reading a provider response.

## Canonical transcript

Foreground and background writers persist the same versioned transcript model:
turn ID, parent assistant, request/generation ID, tool call ID, reasoning/files,
and terminal state. Provider projection reconstructs an assistant `tool_calls`
entry followed by matching tool-result messages. Tool completion is durable before
the next model request, so reload cannot repeat an already completed side effect.

## Security and Limits

- SSR-only auth checks for all background job endpoints.
- Status and stream require current read membership in the originating workspace;
  Stop and client-tool claim/result require current write membership. Switching the
  active workspace does not remove access to a job's original workspace. Live SSE
  updates are frozen into ordered batches and freshly authorized before delivery.
  Adjacent compatible text/reasoning deltas coalesce while a store lookup is pending;
  reset, attempt, tool/workflow, and terminal transitions retain their order. A
  stalled authorization backlog closes the connection at the existing transport
  capacity so clients can reconnect from durable content.
- Jobs without a recorded workspace scope fail closed. Older workflow jobs must be
  retried through the scoped host bridge before they can be observed or stopped.
- Chat background start requires `workspace.write`; viewers cannot launch paid
  background work even when they supply a caller-owned OpenRouter key.
- Managed OpenRouter credentials require an authenticated workspace writer.
  Guest foreground traffic must use caller-supplied credentials.
- Managed streaming, background admission, and Stop require JSON mutation intent
  and a trusted request origin. Workflow and client-tool rate slots are recorded
  before asynchronous work, including when the admitted operation later fails.
- Workflow endpoints enforce `can('workspace.write')`.
- Background provider enforces concurrency/timeouts/retention.
- Durable providers enforce atomic idempotent admission, global, per-user and per-workspace caps,
  renewable worker leases, and fenced progress/terminal writes.
- With the Convex provider, every job persistence function is an internal
  Convex function reached by an admin-authenticated SSR adapter. Direct Convex
  callers cannot create, inspect, mutate, abort, count, or clean jobs, and the
  stored-owner checks do not accept a wildcard user ID.
- Synchronized message payloads are bounded at 256KB and compact oversized
  workflow projections before sync.
- Responses use `Cache-Control: no-store` where applicable.

## Structured Logging

Background tool/workflow execution emits structured JSON events from server runtime paths, including:

- job lifecycle (`started`, `completed`, `failed`, `aborted`)
- tool call lifecycle (`received`, `completed`, `failed`)
- workflow node lifecycle and HITL request points
- notification emission failure events

Log payloads are redacted before emission for secret-like keys (`token`, `secret`, `password`, `apiKey`, etc.) and token-like strings (Bearer/JWT/key patterns).

## E2E Coverage

Deterministic browser harness + Playwright specs cover:

- reattachment behavior while streaming is still active
- detached completion notification emission behavior

The opt-in `test:e2e:chat-delegation:live` harness defaults to foreground
delegation. Set `OR3_DELEGATION_LIVE_PROFILE=durable` and `OR3_LIVE_ENV_PATH` to
an environment file containing `OPENROUTER_API_KEY` to select its isolated
SQLite background profile. This makes paid model requests. The installed
provider must advertise durable delegation; otherwise the profile stops before
making a model request. `OR3_DELEGATION_LIVE_MODEL` can select an exact model ID.
The profile uses temporary authentication and workspace databases, caps the
model and request count through a loopback guard, and records a sanitized receipt
under `test-results/chat-delegation-durable-live`. It does not modify production.

## Related

- [Tool runtime](/documentation/utils/tool-runtime)
- [Chat streaming](/documentation/utils/openrouterStream)
- [Workflow editor](/documentation/workflows/editor)

## Dashboard restart admission

Dashboard restarts wait for execution and history flushes before stopping. Memory,
SQLite and Convex accounting includes parked browser tools and workflows. The
durable providers also block on pending admission and terminal history delivery;
an expired lease or terminal job status alone does not mean the server is idle.
SQLite counts through covering indexes without loading response bodies. Convex
reads bounded indexed buckets in one transaction; its count can be a lower bound,
but zero always means no blockers.

Use rebuilt provider artifacts containing `getShutdownBlockerCount`. Convex also
requires the matching generated backend functions to be deployed through its
normal source setup. Older providers without accounting disable dashboard
restart. Missing backend functions or database lookup failures cancel preparation
and restore admission; they never authorize replacement.

New claims pause during preparation, while existing leases continue renewing
until their execution settles. Parked work or failed history delivery can keep
preparation waiting; cancel the restart and resolve that work through its existing
controls before trying again. Uncertain tools are never replayed by restart.
See [server restarts](/documentation/cloud/operations).

Detached local completion notifications use the admitted account and captured
workspace database through NotificationService, including its before-store filter.
They do not send through a push listener rebound to another active workspace.
The Open chat action retains the originating workspace and refuses navigation
from a stale notification view after switching workspaces.

### Stop settlement and resumed capacity

For a chat with a live worker lease, Stop commits cancellation intent in the
private execution checkpoint. The worker saves its buffered text, reasoning and
tool state as one aborted terminal snapshot before canonical finalization. If it
dies, recovery claims the expired lease and settles the last durable checkpoint
without dispatching another model request. Unclaimed, parked and workflow jobs
can stop immediately. An active chat can return HTTP 202 with `cancel_requested`.
Its owning server signals the reader locally or checks remote Stop intent once a
second. The viewer shows “Stopping” until the worker saves the terminal snapshot.

Settling a browser tool result saves its outcome before trying to resume. Worker
claims enforce the configured global, per-user, and per-workspace limits atomically,
including resumed jobs. `OR3_BACKGROUND_MAX_JOBS_PER_WORKSPACE` defaults to 10.
A full pool returns HTTP 429 with `background_capacity_exceeded`. The browser
shows the rejection after one definitive start response. A full worker pool leaves the settled job ready for recovery to
claim later; it never asks the browser to repeat the effect.

Trusted plugins can observe a tracked job after its terminal state has been persisted. See [workspace lifecycle hooks](/documentation/hooks/reference#workspace-lifecycle-hooks).
