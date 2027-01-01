# Chat lifecycle and persistence

This guide explains the boundaries to preserve when changing the host chat UI. The source controller is `useChat`, exported from `app/composables/chat/useAi.ts`. Its types live in `app/utils/chat/types.ts`; use those imports rather than copying interfaces.

The controller composes focused owners in `app/utils/chat/useAi-internal/`:
`turnPreparation` captures and admits a turn, `turnAcceptance` and
`turnDispatch` handle durable acceptance and delegation, `nativeExecution` and
`nativeRecovery` coordinate execution and recovery, and `viewProjection`,
`historySync` and `backgroundAttachment` own the corresponding view work.
The existing request controller, canonical persistence, background tracker and
tool loop remain authoritative; these modules do not add parallel lifecycle
state. Hook payloads and version-1 recovery checkpoints retain their format.

## Direct OpenAI prompt caching

The OpenAI Responses adapter adds explicit cache breakpoints before user content
and at instruction message endings on GPT-5.6 and later. Project memories and Knowledge
extracts are selected for the current turn and removed from older user messages
when history is replayed. A cache write ending at that changing user message
cannot be reused, so the adapter also writes reusable history prefixes before it.
An empty `input_text` block marks each user-message start, before the changing
context. It remains on historical user turns so the earlier prefix can still
match after context is removed. Earlier markers remain for cache lookup; OpenAI
selects the latest three explicit writes alongside its default implicit write.
Message roles and text are preserved. Older models retain implicit caching.
Cache lifetime stays at the provider default; actual hits still depend on an
unchanged prefix, model/settings, and provider cache availability. See
[OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching).

To qualify the adapter against the real API, run
`OR3_OPENAI_E2E_KEY_FILE=/absolute/path/to/.env bun run test:e2e:openai-cache`.
The file must contain `OR3_OPENAI_API_KEY`. This makes eight paid GPT-6 Astra
requests using synthetic history, nine rotating memories, and two Knowledge
extracts. Four control turns omit explicit markers; four use the adapter's
breakpoints. Each warm patched turn must exceed 75% cached input, with a weighted
improvement of at least 50 percentage points over the control. Results, token
counts and provider request IDs go to `output/openai-cache-e2e/receipt.json`;
credentials and prompt text are excluded. Set `OR3_OPENAI_E2E_OUTPUT_DIR` to
override that directory. This qualifies the adapter/provider boundary; it does
not modify an existing chat or deploy the change.

## Quoting assistant passages

Select text within an assistant reply. On desktop, choose **Quote**, optionally add a comment and choose **Add to draft**. On touch screens, tap **Quote** in the composer, even if you opened the keyboard after selecting the passage. This queues the quote without sending. Repeat to collect more passages. Scroll within a long quote list. Faded edges indicate more passages above or below. Open an excerpt to read it. Choose **Reply** to add a comment, **Edit** to change it and **Done** to save it. Send includes only queued passages. Highlighting a passage or removing it from the queue leaves it out of your message. The queue belongs to the current draft. References added from Files wait for that draft to load before appending a mention. Switching tabs during the wait cancels the insertion. Choose **Send** to submit the passages, their comments and your message together. With quotes queued, Enter in the editor inserts a line break. If the rich text editor cannot load, you can still type and send plain text.

## Admission, durability, and completion

A send moves through admission, durable user-message persistence, response streaming, and a terminal result. Admission is single-flight for the controller; a busy request can be rejected before a message exists. An admitted request retains its originating workspace database and cancellation identity.

When you send from the native composer, the chat immediately shows your message and scrolls it into view, even if you were reading earlier messages. You can scroll back up while the reply streams. The pending bubble keeps its identity when the message is saved. If admission fails before the save, the bubble disappears and the draft stays in the composer.

The native composer clears submitted text and attachments once the matching request saves its user turn, without waiting for the provider, with a comparison that preserves edits made while preparation was pending. A refusal before that save, such as `context_full` or unavailable model metadata during admission, keeps the draft. If you already started another draft, it stays in the composer. Open **Settings → Saved drafts** to recover the earlier unsent message. After the save, a final filter or the provider can still refuse the request; Retry on the saved turn owns that recovery, so the composer is not restored. If the local turn disappears during generation and OR3 confirms the user message is missing, an untouched composer recovers the text, quotes with comments, pasted blocks and file references for review. If you have started a new draft when the saved turn disappears, the original is available in **Settings → Saved drafts**. Check Files for media before sending again. OR3 never resends automatically. Accepted, completed, failed, aborted and detached remain distinct outcomes. See [send-result types](/documentation/types/chat-types#sending-and-request-state).

Adding a saved image or other stored attachment reserves a slot while OR3 reads the original. Send waits for the file to load. Files added from another panel join the restored draft after its existing attachments. Switching tabs cancels that pending addition.

When a pane plugin sends text through the native composer, the request uses the supplied text and the pane’s chat settings. The composer keeps its unsent text, mentions, large pasted blocks and attachments for the user’s next send.

Create `useChat()` during component setup and dispose it on unmount. A disposed controller rejects new sends and retries and ignores continuation requests. Thread switching waits for foreground settlement but applies only if that navigation still owns the controller, account and workspace. Saved retry recovery checks the same origin again after reading the saved attempt. Reuse the existing `ChatContainer.vue` send and acceptance handling when extending product actions: it watches the matching request's `persisted` or `streaming` state, then the terminal result, and fences draft clearing against text edits and navigation. `hasDurableSendAcceptance()` identifies the same saved user row.

Reopening a chat while a reply runs in the background shows the latest partial text and reasoning already received on this device, even if the next update cannot arrive. When the server starts a newer attempt, its shorter reply can replace an older partial reply. Tool cards from the discarded attempt disappear when the replacement starts streaming. Even if the first save of the new attempt fails, later saves discard the previous attempt's text and reasoning. If tracking pauses or the job disappears before another update, recovery keeps the latest numbered attempt received on this device. When two tabs follow the same attempt, a delayed update containing only the beginning of the reply preserves the longer saved checkpoint.

History synchronization and background-job recovery use browser-local storage.
They must remain client-only even when a native chat route renders its shell on
the server. Server rendering must never start IndexedDB reads or stream recovery.

### Chat on a phone

A focused new chat keeps its quick actions above the composer when space allows. In the blank theme, a multiline draft uses the full width and the attachment and tool controls sit underneath. Wide tables scroll sideways inside a reply. On supported browsers, the right edge fades while more columns are available.

When you select a conversation in the sidebar, the row highlights immediately. The drawer starts closing once the conversation is ready to show at its restored scroll position. Scroll to bottom appears when you browse earlier messages or return to a saved reading position. Drag the handle at the top of Chat settings down to dismiss the sheet.

### Live history and message edits

Open chat panes observe their indexed conversation rows in the active workspace's
Dexie database. Incoming user turns, completed replies, edits, and deletes update
the open view without reopening it or adding network polls. Each distinct open
conversation has one observer shared by its panes; writes in another conversation
do not reread or replace an idle pane's history. An observer releases when its last
pane leaves that conversation, on workspace switches, and on disposal. Transient
read failures resubscribe with backoff from one to thirty seconds; retries share
the observer's ownership and stop when it is released. Active foreground streams
retain their in-memory reply; a saved terminal history received during streaming
can apply after it settles only when it includes that completed reply from the
same stream generation, including replies held in the separate foreground tail.
Foreground token fragments remain local to the sending client; peers receive
the saved reply.

Canonical refreshes always replace the provider history, including metadata and
ordering. The controller reuses an existing presentation row only when its full
own-field set and shallow values are unchanged. This keeps unchanged rows idle
when a stream finishes. New metadata references, edits, and removed fields still
replace the presentation row; nested reactive metadata keeps its existing behavior.

Edit and Save correct a user prompt or assistant reply in place. Later messages
keep their positions, and Save makes zero generation requests. The next send uses
the corrected history. A durable marker records actual changes and drives the
Edited label. Cancel and unchanged saves leave the row as it was.

Message edits capture the originating database, workspace generation and account
access when editing begins. Saving patches content into the latest live message
rather than replacing its metadata. The same write transaction checks that its
parent conversation still exists and is live. Workspace/account or permission
changes reject stale saves; completed work cannot update a replaced presentation
row or a disposed editor.

Reopen **Edit** after a reload to recover an unfinished message edit in the same
account, workspace and conversation. A second pane in the same browser tab
leaves an open pane’s draft alone. After the panes close, you can recover
their unfinished edits one at a time. **Save** or **Cancel** resolves only the draft
you see. Open **Edit** again to review the next one. If the saved message has
changed, review its latest version first. Choose **Save my version** only if
you want to replace it with yours.

User-message edits preserve plain text, including literal Markdown, angle brackets,
ampersands, entity spellings and line breaks. They do not parse or serialize that
text as Markdown before saving or sending it to the provider.

The assistant message editor preserves literal Markdown and HTML entity text when
saved and reopened. Literal brackets serialize as entities to avoid the renderer's
LaTeX delimiter interpretation. Genuine LaTeX spans remain distinct from ordinary
text and code, so a message can contain both formulas and literal link syntax.

Thread selection returns `true` after applying the selection and loaded history,
or `false` for a veto, stale operation, or missing pane. Tab activation publishes
only the pending target while filters run. It preserves the outgoing document or
history until selection succeeds, and rolls back a rejected activation.
When a first send creates a conversation after its chat view has been hidden,
the view promotes its originating tab without binding the currently visible pane.
Pending selection cleanup follows the stable pane ID across split reordering and
runs on cancellation. An older activation cannot clear a newer activation's intent.

### Retry and continuation

If a response fails or you stop it before any answer or tool call arrives,
the question stays in the chat. Sending a new message leaves that unanswered
turn out of the model's context. Use Retry on the latest turn to ask again.
Partial answers and tool calls stay in context, including evidence of an
uncertain outcome. Older chats can contain consecutive questions with no
record of a stopped reply. Those questions stay in context.

Retry appears once for the latest user turn, on its final assistant reply or on
the prompt if it has no reply. Turn relationships and stored order determine
which rows belong to it. Use Branch to explore a different answer from an earlier
message.

Retry rechecks the latest durable prompt and captures the selected turn's row
revisions. The same Dexie/outbox transaction saves the new answer attempt and
archives the previous one with its tool results. A newer turn, changed revision,
or failed write blocks Retry before generation starts. Retry keeps the prompt's
attachments and checks uncertain tool outcomes across the saved versions. When
the execution receipt records a read-only action, Retry can start a new response
in native chat with only read-only tools available. The registry captures
read-only status from the tool's explicit side-effect policy at registration.
An uncertain write or missing receipt classification blocks Retry, even if the
tool is currently registered as read-only.
Plugin preparation and completion actions run outside the transaction.
When a response ends with an error, its tool indicators stop spinning while the
saved execution evidence remains available to Retry.

Use the previous and next answer arrows to select a saved version. Switching
saves the selection without generating a response. The chat restores the selected
version after reload and sends only that version as conversation context.
Concurrent offline selections converge on a single answer after sync. Other
answers stay available through the arrows, and existing branches retain their
original anchor. When an edit is still saving, the browser can ask for
confirmation before reloading or leaving the page. Retrying
from an older version adds a new version. The arrows remain available after
subsequent turns, and copies made with Branch carry the selected answer. Revision
navigation applies to answers saved by the versioned Retry flow.

A saved provider request can recover the same turn when its input and history
still match. Editing that request's prompt changes its edit marker and makes the
saved payload ineligible for replay. An explicit Retry then builds a fresh request
from the corrected prompt.

When a model reaches its output limit, **Output limit reached** appears at the end of the reply, just above its actions.
A reply with text offers **Continue** to append to the same message, including
after reload. Another cutoff keeps the action available. A normal completion
clears the notice. Filtered replies and empty output offer no Continue action.

Continue includes saved tool results for the selected answer. For older chats
where a result links to the user turn, OR3 checks that the result follows
the answer in the same thread and matches one of its tool calls.

When a provider starts a continuation with `>>`, Continue preserves repeated
digits, syllables and leading spaces. For example, `bana` followed by `>>na`
becomes `banana`, and `go` followed by `>> go` becomes `go go`. Continue still
filters likely replays of a whole word or phrase, so `The dog` followed by
`>>dog walked` becomes `The dog walked`. Without the marker, Continue can
supply a missing space.

If the provider disconnects while the request still owns the reply,
Continue keeps received text within the output budget,
including text still being checked for replay. If the stream breaks between the
two marker characters, the first `>` is discarded. The reply stays interrupted
and can be continued again.

Continuation claims the assistant's current revision and live parent in one write
transaction before provider dispatch. Another pane preparing that same revision
cannot claim it again. Presentation and terminal-write ownership start only after
the claim succeeds; a rejected claim cannot finalize the existing reply. Existing
content, reasoning and metadata count against the
continuation budget. Text and reasoning budgets include JSON escaping so control
characters cannot produce an accepted reply that exceeds durable message limits.

Large pasted text becomes a separate composer block without replacing the editor
document, preserving mention IDs and formatting. Saved PDF attachments expose a
download action in the expanded message gallery.

## Streaming, stopping, and teardown

When a page is hidden or closes during a foreground reply, the browser tries
to save the latest text and reasoning immediately. A temporary local snapshot
can preserve output that has not reached IndexedDB yet. If the response was
interrupted, review what was saved before choosing **Continue**. An ordinary
interruption appears in the conversation once, beside the affected reply.
If the reply is unavailable, a notification still explains the interruption.
Specific issues such as sign-in or missing credits can offer recovery actions
in a notification.

Closing a retry stream closes its provider iterator. Caller cancellation remains
attached to the response body even when prefetch has filled the wrapper queue.

Generated-image placeholders enter the same live text accumulator as provider
text, including during Continue, so later text retains their order and visibility.
Thumbnail prefetch keeps one pending load per hash across repeated range updates.
Mounted message thumbnails retain URLs during loading, release removed hashes
immediately, and ignore late results for removed attachments. Re-adding an evicted
attachment resolves a fresh URL instead of reusing a revoked one.

Inline thumbnail hydration retains a bounded trailing check when readiness
arrives during a quiet stream; unmount cancels that check. Delayed continuation
image intake rechecks request ownership before publishing content after Stop or
navigation.

### Rendering and scrolling

The default message renderer loads through the theme registry when a message
row mounts. Empty chats keep Markdown and highlighting out of the initial
preload graph; theme-provided message components keep their existing selection.
The default message loader also awaits `preloadMath()` within this lazy boundary,
so the first message formula mounts with KaTeX. A failed optional load leaves the
renderer's readable-source fallback and retry path available.

`ChatMessageHost.vue` owns stable edit and navigation handlers for each mounted
row, so token updates do not repeatedly update the lazy wrappers of settled
messages. Handlers read the current row when invoked; replacing history must
refresh the data used by the container's existing source and workspace guards.
Other renderer events pass through with their original listeners and payloads.

Host Markdown surfaces share `app/utils/stream-markdown.ts` and pass its stable
`streamMarkdownComponents` map to Streamdown. Math styles load with this lazy
renderer module, before it mounts, so the first streamed formula does not wait
for an idle callback and change layout when its stylesheet arrives. Opening a
Markdown surface loads these styles even if that content has no math; empty
chat keeps the renderer and its styles lazy. Code highlighting runs in one
browser worker shared by mounted host code blocks. The existing Streamdown
registry loads local grammars on first use, with aliases and plain-text fallback.
The renderer retains its toolbar, line numbers, escaping and theme handling;
the newest completed result can style an unchanged prefix while the latest
suffix stays visible as escaped text. Results from another source, language,
theme or provider cannot overwrite current code. Completed lines reuse Shiki
grammar state, including multiline comments/templates. Existing code DOM and
text selection survive appends; final HTML serialization still scales with size.
Completed Markdown blocks reuse their rendered output with host image overrides
in place. Only the growing tail receives incomplete-Markdown repair, so literal
unmatched markers in earlier paragraphs remain unchanged when streaming ends.
The renderer caches the last 32 finished Mermaid diagrams across row unmounts
and checks the rendering policy before reusing a diagram. Each mounted SVG
has its own IDs and internal references. Assistant diagrams can display
`data:image/` and `blob:` images. The renderer begins preparing a private
measurement document when an assistant Mermaid fence is still streaming. It prevents
diagram content from loading network resources during layout. The host checks
the resulting SVG and its styles before displaying it inline. Users can still
select diagram text and follow links.

When testing a new Streamdown build, check that open and completed fences use
`components.mermaid` and receive the message's `allowedImagePrefixes`. The
assistant component passes its trusted `renderDiagram` callback to
`MermaidBlock`. A diagram rendered for documentation must never satisfy a
private chat request for the same source. Run
`tests/e2e/mermaid-resource-policy.spec.ts` against the candidate build to
verify image requests, streaming and theme changes before switching versions.

Each block owns a worker lease and a tokenizer state released with that lease.
Its queued snapshot is replaced by newer input; there is one in-flight job and
at most 64 queued jobs. The last unmount starts a 30-second worker idle window;
HMR releases it immediately. Worker failure, a 20-second job timeout, queue overflow, or
a block over 250,000 characters leaves readable plain code. Highlighting never
changes the source text saved or copied. A failed worker is not repeatedly
restarted while its existing owners remain mounted.

Keep this module behind the renderer's lazy boundary when adding a host surface.
Host grammar registrations belong in `app/utils/stream-markdown-languages.ts`,
which runs in both realms; registering a grammar only on the UI thread does not
configure the worker. The pinned dependency's `streamdown-vue/shiki` ESM entry
shares its original registry without importing DOM-dependent Markdown code.
The trusted plugin UI kit's raw `StreamMarkdown` and `highlighter()` APIs retain
their existing main-thread behavior; custom renderers keep their own lifecycle.

Render the controller's UI projections rather than raw stream events. Text, reasoning, tool progress, and partial output can arrive independently. Accumulators batch UI updates; persistence and display have separate responsibilities. Foreground generation can keep reading tokens while a local progress save is running. The writer coalesces newer progress, bounds the unsaved backlog, and drains pending writes at tool and completion boundaries. A transport disconnect does not necessarily mean a server background job stopped.

The container reuses an active display projection when all of its fields are
unchanged. Immediate updates to the persistence snapshot must not republish the
same displayed text before the accumulator's next frame. Metadata remains
reactive, and finalization returns the controller's terminal message directly.
The scroll-to-bottom control respects the scroller's bottom state: a temporary
pixel gap while content grows must not make it appear during bottom following.

`createStreamAccumulator()` in `app/composables/chat/useStreamAccumulator.ts`
buffers text and reasoning separately and batches reactive flushes with animation
frames, with a microtask fallback when frames are unavailable. `finalize()`
flushes pending output and seals the accumulator idempotently. Later appends are
ignored until a reset. `getText()` and `getReasoning()` include buffered output
before the next flush; `replaceReasoning(text)` replaces the current reasoning
while the accumulator is active. This display state is not a durable message receipt.

`ChatContainer.vue` uses the `or3-scroll` package for its message viewport.
Preserve keyed message anchors and the existing user's scroll intent when
updating stream projections or restoring a tab. Do not recreate the removed
`VirtualMessageList.vue` thresholds in another watcher.
Native upward movement that overtakes an instant bottom-follow write must enter
browsing before queued layout work runs. A stale programmatic target must not
hide that movement; explicit smooth navigation and keyed jumps still settle
through the scroller's existing paths.
When bottom following is enabled, the scroller acknowledges wheel intent before
the browser applies native scrolling. This prevents an automatic layout-follow
write from displacing a clamped wheel jump. It does not cancel the default wheel
action. The owned listener updates with `maintainBottom` and is removed on
unmount; lists with bottom following disabled retain passive wheel handling.
Newly mounted rows and row-content revisions settle before paint. Observer
resizes compensate immediately; row recycling normally waits for the next frame.
A contraction larger than the bottom overscan refills the range before paint
instead, after restoring the visible anchor. Rows mounted by this refill are
measured before paint and observed on the following frame to avoid observer
delivery loops. Unchanged keys skip reconciliation even
when a parent recreates its key callback. Smooth bottom navigation follows the
growing destination and yields to native wheel/touch/key input, other navigation,
reduced motion and teardown. Rows contain margins with `flow-root`; the shared
track contains horizontal overflow without clipping each row's focus/sticky
content. Wheel input on a following scroller can wait for a busy main thread;
reducing that work remains part of performance qualification.

### Cancellation and terminal writes

`abort()` requests cancellation. For background replies, Stop uses the configured admission timeout for response headers and again for the confirmation body. A timeout leaves cancellation unconfirmed. Check the saved reply before trying again. `dispose()` releases view listeners/subscriptions and can leave admitted generation tracking detached. It does not delete saved messages. `clearConversation({ persistence: 'preserve' })` clears in-memory projections and preserves durable rows. Do not use teardown as a destructive conversation operation or report it as a completed cancellation.

Foreground intake checks cancellation before buffered events and after awaited
processing. Cancellation during the final incoming filter preserves accepted
partial output and produces an aborted result without success completion hooks.
The successful terminal claim is synchronous; later cancellation cannot rewrite
that claimed outcome. Tool-result insertion validates the captured thread, parent
assistant and generation under the same write transaction as its append, so a
hard deletion cannot leave a later orphan result.

A delayed background notification cannot hold up a finished reply indefinitely. After one active polling interval, completion and any local save retry proceed while notification delivery finishes separately.

Each terminal write must retain request/generation identity so late results from an older retry or workspace cannot overwrite current work. Preparation hooks run before final persistence; a callback or notification finishing is not proof that the database write succeeded. Use the existing tracker and persister recovery paths.

## Context and tools

Native message preparation snapshots content parts, selected binary attachment
bytes, canonical tool calls and media options before asynchronous context
hydration. Hydration appends to the request copy; later edits to the caller's
messages or media settings do not change that in-flight copy.

The preparation foundation exposes
`useAiSettings().captureContextPreference()`: it loads existing settings, reads
the current durable maximum through the strict KV snapshot API, and returns a
frozen scalar with its DB handle and workspace generation. A failed read or
changed workspace rejects capture; retry can recover. These origin fields are
internal and must not be serialized as provider parameters. Native initial
send, retry, continuation and foreground tool iterations consume that captured
value. Native requests send a versioned `_context` envelope containing only
the nullable user maximum and explicit reply allowance. The server resolves
capacity independently through the existing OpenRouter SDK catalog path;
client capacity claims do not authorize a larger window. Background execution
checkpoints retain the envelope across tool iterations and worker recovery.
All OR3 routing/context fields are removed from provider input and usage
fingerprints. Legacy callers without the envelope retain their prior boundary.

Native admission uses the selected model's advertised total window and the
optional user maximum. Missing capacity is refreshed through the model catalog;
unavailable capacity rejects the request with an explicit recovery reason. The
complete provider body includes selected history, system/injected content,
tool definitions, provider-injected Web search and configuration. Client and
server admission use that provider projection, which also supplies usage
fingerprints. Initial native rejection precedes thread,
user and assistant writes; refused retry/continuation preserves existing rows.
There is no automatic context trimming, guessed capacity or fixed reply
reserve. An explicit reply allowance must fit the remaining window and model
output maximum. Otherwise output uses the actual remainder up to that maximum,
capped at 65,536 tokens (`DEFAULT_REPLY_ALLOWANCE_TOKENS`). The cap only sizes
`max_tokens`; it never reserves input space. Requesting a whole very large
output window reserves credit for all of it and narrows OpenRouter routing to
hosts that advertise that size, some of which refuse tool histories.
Counts remain estimates, particularly for images and files.

The context meter looks up enabled tools in the current workspace, including
local chats. With tool routing enabled it counts the discovery schema sent to
the model. With routing disabled it counts the individual definitions.

When you recover a saved context rejection after reload, deferred tools may
register in a different order. Recovery restores the saved order using the
currently enabled definitions. It stops if a tool was added or removed, a name
is duplicated, or a provider schema or connector binding changed.

Each foreground tool request checks the complete accumulated body with the
generation's captured maximum. An oversized accepted result stays durable,
ends with `context_full`, and does not cause a tool replay or shortened retry.
Legacy side-effecting final filters still run once after real rows exist; their
mutations are checked before native inference, but that legacy contract cannot
guarantee zero turn writes. The additive pure preparation and acknowledged
commit contract is described in the [hook reference](/documentation/hooks/reference#native-chat-preparation-and-delegated-commit).

Source UI token estimates use the same local character heuristic as chat via
`app/composables/core/useTokenizer.ts`. Counts are estimates rather than exact
provider billing or proof of admission. Document AI reserves additional input
headroom before checking its model context limit.

Use the admitted tool registry, schema validation, request-scoped authority, and abort signal. Server/client tool execution and background transport are coordinated by the current host implementation. A tool's name or runtime field alone does not authorize execution. [Chat tools](/documentation/utils/chat-tools) preserve frozen editor snapshots and explicit proposal review.

## Tabs and drafts

With workspace tabs enabled, click a chat or document in the sidebar to focus it.
Command-click on macOS, Ctrl-click on Windows or Linux, or middle-click to open
another tab. The project explorer keeps its multi-selection shortcuts.
In recent lists, hovering holds the order steady when only recency changes.
A hollow dot marks another open tab and a filled neutral dot marks the active
tab. On desktop, these dots and activity indicators replace the timestamp.
Hover over the row or focus it with the keyboard to reveal the **…** menu in the same spot.

Open tabs share a workspace-scoped subscription to chat and document titles.
Renaming a record updates its tab label. Reordering tabs reuses the same data.

The sidebar shows a spinner during generation and a blue dot for an unread
response. Tabs normally use a solid dot for unread responses. In the Blank
theme, a centered dash marks a tab visible in another pane. A gray dash
means idle. A blue segment moves along the dash while a reply streams and
stays still with reduced motion. A solid blue dash means a new reply arrived
while you were working elsewhere. Focus that pane to clear the unread marker.

In both the sidebar and tabs, an amber diamond means a connector needs
approval, and red indicates an error. Focusing the conversation clears its
error marker. Approval markers remain until the request is
resolved. Unseen results survive reloads in the same browser tab, scoped to
your account and workspace. Open **Notifications → Activity Center** to
inspect recent runs when the dashboard is available.

On phones, you can browse open tabs, models, system prompts, connector settings
and Marketplace listings without the keyboard covering the list. Tap a field to
type. Choosing Search, Find, Rename or Edit still takes you straight to the input.
With workspace tabs enabled, opening a chat or document notification focuses
its existing tab or opens a new one. Unsent text stays in the original tab.
Repeated taps while an alert opens run its action once. If a new notification
replaces the row before it opens, select the new alert to open it.
Returning to a visible chat before its local completion alert is stored
suppresses that alert.

Sidebar and tab resource selection stays within the mounted workspace shell.
Direct chat/document URLs mount that shell immediately and use its initial
resource validation, rather than hiding the entire UI behind a second database
lookup. Missing or deleted initial chats and documents return to their base
route before opening an unavailable resource. Development pre-optimization includes lazy Markdown and editor entry
points so opening them does not trigger a Vite dependency reload.

The tab session owns the open-tab manifest and active bindings. The pane adapter owns the mounted panes; chat and document controllers own content. Changing an active tab should not create a second content store.

When switching between chat tabs, a conversation that isn't cached can show
its newest turns while the full local history loads. The preview reads up to 32 rows
plus one boundary row. It skips incomplete ordering ties and waits for full
history if answer selection, pending replies or links cannot be resolved
locally. You can type as soon as the composer appears. Sending, retrying,
continuing and compacting wait for full history. Pressing Enter early leaves
the draft in place without queuing a send. The visible chat owns prompt and
branch actions. Its tab stays in the loading state so a reload restores the
incoming chat and Back returns to the previous chat in one step. Context
estimation waits for full history before reading the canonical projection.
Only complete snapshots populate the pane
history, notify selection hooks and enter the history cache. Generation reads
the canonical conversation, including applicable branch history, independently
of the visible rows.

For large histories, the pane can issue up to 16 adjacent index ranges in
one Dexie live query. Their boundaries include every row at a tied index in
the same range. The pane combines all ranges before selecting answer versions
or associating tools. During preview, recovery can reuse the complete read's
pending flag, including hidden rows. A pending reply, a failed read or an
active message output filter still triggers the usual recovery checks.

Cached core views pause context previews, automatic compaction admission, document
statistics, and syntax-highlighting leases while hidden. Newly mounted children
inherit the cached view's visibility. Reactivation resumes presentation work;
draft persistence and already-running generation retain their existing owners.
Scroll restoration is cancelled when its tab, conversation, or activation changes.
Each pane caches one chat view per recent chat tab (keyed by the tab once the
pane shows that tab's thread) and one document view; a returning chat restores
its exact pixel position rather than the tab's anchor memento.

The root, `/chat/:id?` and `/docs/:id?` URLs use distinct route records with one
page key, so the workspace shell stays mounted across navigation. Moving between
resources pushes a history entry that records the tab; Back/Forward reactivate
that tab, or open the resource when the tab has changed or closed.
Refreshing while a selected tab is still loading restores that tab in the same
workspace and profile. If the browser loses the pending history entry during
refresh, OR3 checks a one-use copy of the selection in session storage. It must
match the path, workspace, profile and saved active tab. Opening a direct link
still opens its requested resource.
Dashboard deep links reopen their page when the dashboard parameters change;
workspace URL rewrites and unrelated query changes preserve the open settings subpage.

Tab manifests persist to localStorage by workspace and profile. A failed read keeps the original manifest protected even if writes later work: scheduled saves, Retry and unload cannot publish the temporary layout until a successful restore has read that scope. Reload after storage becomes readable restores the original tab IDs and their drafts. Storage failures never break the workspace: blocked storage (even a throwing `window.localStorage` getter), quota errors and failed debounced writes keep the unsaved layout pending, expose `persistenceStatus` (`ok`, `unavailable`, `write_failed`, `corrupt`), and raise one persistent "Tab layout could not be saved" toast per failure episode with Retry. Draft restoration depends on the saved tab IDs: before browser unload, a failed layout is retried synchronously and an unresolved layout or draft save failure requests the browser's unsaved-change confirmation. This is best effort; browsers can suppress confirmations and users can accept them. A saved layout that is invalid JSON or fails the schema is reported as corrupt rather than missing: the original is copied to `<key>:corrupt` (latest only) before a fresh layout can replace it, and is never overwritten while that copy cannot be made. The persistent "Saved tab layout was unreadable" notice offers **Download original** (`or3-tab-layout-backup.txt`) and **Discard original**; each closes the notice, and the copy stays until it is discarded. The buttons act on the layout key the notice was raised for, so switching workspace or profile first cannot make them touch another layout's copy (`getCorruptLayoutBackup(key)` / `discardCorruptLayoutBackup(key)` take that key). No buttons are shown when the copy could not be made. `useWorkspaceTabs` exposes `getCorruptLayoutBackup()` and `discardCorruptLayoutBackup()` for the same purpose. `flushPersistence()` always saves the current layout, which pane swaps rely on; the debounce, `pagehide` and scope switches write only pending changes.

Existing-tab opens and Undo-close capture the outgoing view before switching.
Background opens preserve the current composer. If restoring the incoming view
fails, navigation restores the outgoing pane content and binding together.
Slow pane-app initialization cannot overwrite a newer selection, cross a
workspace switch, or publish after its shell is disposed. Failed final document
saves keep the pane open.

Pending layout changes save on scope disposal. Saved layouts support more than
100 open tabs and preserve active-tab identity when unavailable resources are
removed. Resize work is cancelled when its pane arrangement or owner disappears.
Retained commands on a disposed tab session fail without adding or closing panes,
restoring layouts, or switching workspace resources in a replacement shell.

### Draft storage and recovery

Composer drafts persist in local-only `workspace_tab_drafts` and
`workspace_draft_versions` tables, scoped by physical workspace database,
account, app tab and a fresh page writer identity. Each set/discard has a
monotonic sequence. One transaction compares the complete observed canonical
row and discard state, preserves displaced legacy content, and commits the
writer head and canonical mirror. A delayed retry cannot resurrect a newer
clear or an explicitly removed version. Reload hints select that page's saved
branch; duplicated browser tabs receive independent writer identities.
The composer remembers which writer and sequence it restored. Its next successful
save, send or clear retires that copy in the same transaction. This releases the
old attachment references and lets an edit reuse its slot even at capacity.
A newer edit by that writer or an independent branch stays protected. Text
typed before a saved draft loads starts a separate version when it differs
from the unread text. A legacy draft without a writer is replaced only when
the observed row still matches.

In chat **Settings → Saved drafts**, review older copies for this account
and workspace, including those left by older app versions. They can include
unsent text from another browser tab. **Restore** copies a saved version into the active composer and archives its prior content. Wait for pending attachments to finish before restoring. Choose **Discard copy** and **Confirm
discard** to remove only the version you reviewed. Changes made after review
require a fresh confirmation. Open drafts are managed in their editors.
If you start another draft and an earlier rejected message exceeds the storage
limit, **Download draft** saves its text, pasted blocks, quotes, editor data and
file references as JSON. This temporary copy is available only in the original
workspace and account on this page. Download it before reloading or closing the
page. The download leaves your current draft intact and excludes file bytes.

The default limit is 200 versions with content. Empty composers and discard
markers retain their sequence numbers without consuming capacity. If the
archive fills, a rejected message stays available as a temporary copy in the
original workspace. Download it or discard an unneeded version and choose
**Retry save** before leaving the page. A full archive still allows
reads, including recovery from a journal that cannot be imported.
Restoring an imported journal reuses its writer head rather than publishing a
duplicate recovery version. Recapturing unchanged durable content, including an
empty composer, does not enqueue another write. Explicitly removed versions
retain only a sequence floor, without text or attachment references.

Drafts retain text, editor JSON, settings, pasted blocks and attachment hashes.
Missing files keep their names, hashes and positions in the saved list, so opening
a draft with an unavailable attachment does not count as an edit. File deletion checks both
canonical drafts and saved versions inside its transaction. Writes are debounced
and retried with backoff; page hide captures the current editor immediately.
Synchronous journals up to about 100k characters use immutable per-writer
operation keys (`or3:tab-draft-journal:v2:*`). Each edit stores its new backup
before removing the previous one. If multiple backups remain, recovery selects
the highest sequence for each app tab and writer, including a clear, regardless
of storage order or whether the database accepts the write. Legacy v1 records are imported conservatively and
retained because old writers can still mutate them. Unknown records remain
untouched and block restoration only for their own app tab; retry rereads those
records. A failed archive import or journal cleanup does not turn readable bytes
or a confirmed database commit into a restore/save failure. Failed saves retain
the buffer, show **Draft could not be saved** with Retry for the affected
workspace/account/tab, and request unload confirmation
when neither a native receipt nor a journal protects the bytes. Drafts over
about 500k serialized characters stay in memory with a visible failure and
preserve the previous durable copy. Captured scope prevents late writes entering
another workspace/account. Send clears only its submitted composer revision.
Reopening a closed tab cancels its pending discard. A draft read started before
the tab closed cannot extend the Undo period. Discarding the draft releases its
preview URLs. Save and restore notices are removed when their composer navigates
away or unmounts; returning to a draft with an unresolved save failure shows its
warning again.

Concurrent draft flushes can finish out of order. A successful write clears only that tab's failure; it cannot dismiss another tab's unresolved save warning. A confirmed explicit discard clears the corresponding failure once its deletion is durable.

An inactive workspace's database handle can close while its unsaved buffer remains in memory. After that workspace/account is restored, retries may use its already-loaded replacement handle only when the database name also matches. A late callback retains its captured destination; the active workspace never becomes an implicit fallback, and the closed handle is not reopened.

### Tab activation and stored tool results

Every nonempty completed tool result is stored in immutable workspace KV chunks.
The tool transcript and assistant hold a bounded reference, so multiple ordinary
source reads do not consume the assistant's response budget. History, tool detail
views and retries resolve the full result with integrity checks. Chunks and the
foreground tool transcript commit atomically; background providers retain chunks
before acknowledging the tool outcome. Empty results and older inline transcripts
remain readable. If a background stream finishes ahead of sync, request preparation
waits up to 10 seconds for missing chunks before capturing its history snapshot.
Cancellation and workspace/account guards remain active during that wait; a failed
transfer leaves the draft available to retry. Retained results still respect the existing 256 KiB per-result
limit and model context admission limits.

The pane loader reconciles separate canonical tool-result rows into their assistant calls before seeding a chat controller. Tool evidence remains visible after tab activation or reload, while plugin-owned message metadata and stored rows remain intact. Tool-call presentation metadata is retained by stable call ID; canonical status, result and error override stale embedded execution fields. Consumers should use this loader rather than treating raw assistant rows as a complete tool transcript.

A newer activation supersedes older work. Editor sessions are resolved by pane/tab identity, which matters when a document appears in more than one split. Capture outgoing edits and verify local durability before rebinding; do not assume the saved database snapshot contains everything currently visible in an editor.

Tab commands resolve to a status (`activated`, `created`, `failed`, or `superseded`) instead of a bare tab ID, so a failed activation cannot look like success and a superseded one is not reported as an error. Navigation bridges preserve that status; superseded palette, plugin, and version-history requests leave newer UI and feedback intact. Closing the only New chat tab (a chat without a thread ID) does nothing, preserving the tab and its draft. Closing any other tab waits for that save and then closes against the current tab state, and a failed activation restores only its own pane binding and focus. A close of the still-mounted outgoing tab waits for activation to finish, keeping the rollback target available if its save fails, and is cancelled if the workspace changes. Unrelated tabs opened, renamed, or closed while the save ran are kept.

See [source map](/documentation/start/source-map), [documents](/documentation/database/documents), and [workspace-safe writes](/documentation/database/safe-changes#workspace-safe-operations).

On mobile, chat settings open in a bottom sheet; swipe down on the handle or use the close button to dismiss it. The model and system prompt rows, and the Library entries, open **Models** and **System prompts** pages inside the same panel, like the Tools page; the back button returns without closing it. Models offers search, **All**/**Favorites** scopes, and a filter-and-sort menu. Tapping a row highlights it and shows its favorite and details actions on that row only; the bottom button names the change (**Switch to …**), reads **Using …** for the model already in use, and tapping a highlighted row also switches. System prompts work the same way, with an edit action on the highlighted saved prompt that opens it in the full library. The header's expand button opens the full catalog or prompt library, and the prompts page adds **New prompt** beside it. Open the full model catalog from **Settings → Models → Open full catalog**; the prompt library is also in the command palette as **Open system prompts**. The desktop popover and nested selectors use fade transitions to keep anchor widths stable while Floating UI measures them. Scale transitions can create repeated resize notifications when a nested menu opens before its parent settles.

### Interrupted draft reads and saves

You can start typing while your draft loads. A late read cannot replace your
new edits. Switching accounts clears the previous account's editor and cancels
any send still waiting for a pre-send check.

Interrupted draft reads reject restoration instead of reporting an absent draft. The composer keeps the existing saved row, prevents its untouched empty editor from replacing that unread copy, and shows a persistent "Draft could not be restored" notice with **Retry restore**. The retry is scoped to the originating account, workspace and tab.

A rejected attachment blob or metadata read keeps its original draft reference and reports a retryable restore failure. Partial preview URLs are released before retry. Only a successfully read absent/deleted file is reported through the existing missing-attachment notice.

Save completion acknowledges only the exact current persisted snapshot. An older successful save of the same tab cannot clear a newer failed edit's warning. Immediate discard uses the same receipt rule, and rejected deletion keeps its discard journal and retry pending.

Empty editor transactions do not count as competing edits during restoration.
After an interrupted read, unload or unmount cannot replace the unread saved
buffer merely because the empty editor emitted an update. Retry applies the
saved copy unless the user changed text, attachments or pasted blocks while it
was loading; typing and clearing text still counts as a user edit. This restore
comparison is separate from the revision used to clear accepted sends.

Before unload, the composer captures the latest editor state before the shell
checks local durability. Pending draft bytes require confirmation when neither
a confirmed IndexedDB receipt nor a matching synchronous journal protects them.
This includes valid buffers larger than the unload journal limit and files still
preparing. Recapturing unchanged durable content does not prompt solely because
its timestamp changed. Browser confirmations remain best effort.

Selected attachments remain reactive throughout persistence. A ready/hash or
error transition after the initial draft flush triggers another draft capture,
so an upload that finishes late still persists its restorable file reference.
The original intake ownership and cancellation checks apply throughout.

An attachment in the error state keeps a composer alert naming the failed file
even after its transient error toast expires. The existing toast Retry remains
available during that toast; afterward the user can remove and attach the file
again. Removing a failed attachment or starting/succeeding at retry clears its
persistent alert. A preview alone does not acknowledge file durability.

Capturing before editor construction cannot discard an untouched unread buffer.
If tab props restore text before extensions finish loading, capture retains that
matching scoped saved editor JSON until an editor can supply the current JSON.
Files selected early remain capturable; lack of an editor alone does not discard
their live bytes.
Runtime tab status and view-state updates are reactive projections and do not
schedule writes to the tab manifest. During startup, child status events can
arrive before the shell restores its layout; persisting them would publish the
temporary blank tab and orphan an otherwise durable draft. A fresh scope saves
its initial tab explicitly after checking for a saved layout.
An active stream write coalescer registers a refresh warning after a failed
progress save. The next progress check stops consumption and closes the provider
stream, including when the conversation or generation no longer owns the saved
row. If the stream has already reached its final progress flush, that flush
attempts to save the latest snapshot once after a background write fails. The
warning stays armed until pending progress is acknowledged or the coalescer is
disposed. Concurrent flush callers join the current write chain and wait for
any newer prepared write. Disposal cancels idle saves, prevents further writes,
and drains the already prepared write. Each writer owns its own warning.
Successful writes in another pane cannot acknowledge its failed data.
Terminal persistence after disposal remains the finalization layer's concern.


A failed request-owned terminal assistant save retains its exact content,
reasoning and tool-call snapshot after stream teardown. It retries local
persistence five times with bounded backoff, and on page hide, reconnect or
**Retry local save**. A persistent notice and unload warning remain until
acknowledgement or ownership supersession. Retries reopen only the captured
physical database and check fresh ownership inside each write, including deleted,
superseded and tracker-takeover states. They never replay a provider or tool.
Preparation effects run once; completion effects run once following the durable
write. Canonical/tracker failures remain with their existing recovery owners.

### Generated images and attachment hydration

Generated-image intake captures its workspace database, generation and account
before waiting for provider output. File creation rechecks that owner through
hashing, hooks, persistence and upload enqueueing. A failed image save fails the
generation instead of silently completing with a missing image. Downloads have
an eight-second deadline through their bodies and stop reading at 20 MiB;
generated data URLs have the same size cap. Stop cancels outstanding downloads.

Input image hydration retains its 5 MiB download cap and now applies its deadline
through the body as well. Hydration caches are limited to one captured build
(64 entries and 32 MiB of cached string storage), and local hash references
require current, live file metadata. Workspace/account changes reject pending
hydration; a previous successful send cannot authorize a later reference.

## Automatic titles

A new chat saves a short first-message title immediately. Its first descriptive
user turn starts one auxiliary title request after message persistence, without
awaiting it in the streaming path. Short greetings wait for a descriptive user
turn. Later messages, retries and branches do not regenerate titles; use Rename.

Chats and message-created documents share `/api/openrouter/title`. Inference runs
on the backend with the workspace **fast model**, which also drives editor
autocomplete and project memory. The fast model's router owns the credential:
OpenRouter models use the OpenRouter policy (server-stored BYOK versus instance
billing) and `@openai/…` models use the OpenAI key. The default is
`deepseek/deepseek-v4.1-flash:nitro`; the complete routing ID reaches OpenRouter.
In Cloud, a workspace owner with deployment admin access selects a supported
text model in Dashboard → AI Settings → Fast Model. The dashboard checks the
active workspace session and validates the selection against the provider's
catalog. Routing variants apply only to OpenRouter models. Managed settings live in the private
`WorkspaceSettingsStore` under `ai.title_generation_model`; ordinary editors
cannot change them or override the model in requests. Source/local mode uses
existing AI settings KV persistence (`titleGenerationModel`). A changed model
affects future requests only.

Optional `title_source` on threads/posts distinguishes temporary, generating,
generated, heading, manual and failed titles. One local transaction claims the
request; completion conditionally updates the still-automatic title. Renames,
deletions, edits to the originating user message, workspace/account changes and staged document renames prevent stale
updates. Existing rows are not backfilled. No indexes or Dexie migration are
needed, and title writes use the existing transactional outbox capture.

Inference sends at most 2,400 source characters and requests at most 48 output
tokens, without streaming, tools, web search or reasoning. The provider deadline
is eight seconds (client transport: ten seconds), with zero automatic retries.
Failures retain the fallback. Reloading does not restart pending work, and static
hosts without a backend retain their fallback titles. Diagnostics record only
kind, outcome and duration, never content or credentials.

A successful chat title adds one browser POST, one provider POST, two thread-row
reads, one originating-message read and two writes (claim and completion). Local mode also reads the AI settings
KV once (one KV lookup and one tombstone lookup); managed inference reads the private model setting once. These writes
participate in normal outbox coalescing/sync; no separate sync requests or polling
are scheduled. Later descriptive turns are excluded using already-loaded history.
Documents with headings add no inference requests or title-state writes. An
AI-named document uses three post-row reads and two writes beyond creation.
Message-action idempotency uses three post lookups on first creation; replay uses
one lookup and preserves existing edits. Opening AI Settings in managed mode adds
one model-setting GET; saving adds one admin POST and one catalog lookup.
These counts cover direct feature operations; existing auth/credential-store
reads and IndexedDB observers depend on the provider and open views. Project
shortcuts read canonical native titles through their existing observer, without
additional project writes.

Admission is atomic across tabs sharing the workspace IndexedDB. Disconnected
profiles/devices still reconcile through OR3's existing clock/HLC LWW policy;
this feature does not introduce cross-device locks or change that sync contract.

Tool enablement preferences survive temporary unload and replacement, including
replacement before the persistence debounce fires. Durable execution fingerprints
use versioned SHA-256 over canonical arguments. Legacy diagnostic fingerprints
cannot establish replay equality and produce a conflict; start a new explicit
call rather than automatically replaying an uncertain legacy execution.

## Request transport

Cloud servers advertise gzip request support to their clients. Large chat
requests are compressed only when that reduces their size; older servers and
browsers without compression support continue to receive ordinary JSON. The
server enforces its request limit on both compressed and expanded bytes.

Trusted plugins can observe answer selection, interrupted-turn recovery and browser-owned delegation. See [workspace lifecycle hooks](/documentation/hooks/reference#workspace-lifecycle-hooks).

## Chat actions and output limits

Retry and Continue use the composer’s current reasoning options. A pending action blocks competing actions in that chat. Other threads stay usable. New conversations commit the prepared thread with the first message pair.

The workspace image limit defaults to six generated images per reply. Foreground replies and continuations count any excess images and show a note in the reply. A continuation includes images already saved on that reply.

Project requests retain the latest 32 iteration receipts and a total count. Older entries roll off without ending the conversation. The configured tool round limit still applies and defaults to unlimited.
