# or3-chat: neckbeard review of chat

Reviewed on 2026-12-21 against the working tree on `or3-cloud`, at commit `2d61af8ca8eef13a995d9bfe17b9462f61f8117a` plus the 55 files that already had uncommitted changes.

**58 findings: 2 P1, 19 P2, 37 P3.** The two worst: a rate-limited user is told their reply is on its way when nothing was ever accepted, and every Retry quietly throws away the thinking level. P1 means fix promptly. P2 means a concrete defect in correctness, reliability, privacy or user-visible behavior. P3 means smaller bugs, wasted work, dead code and hygiene. Nothing here earns a P0.

The findings describe the original checkout. The checklist and verification notes below record the follow-up changes.

## Remediation progress

- [x] 01 "Rate limit exceeded" is translated as "Still working"
- [x] 02 Retry means "try again, but dumber"
- [x] 03 The daily limit lasts five minutes, according to the error message
- [x] 04 The tool finished, so naturally we say it never ran
- [x] 05 One bad read, and your favourite models are one favourite model
- [x] 06 Paste text and a picture, receive only the picture
- [x] 07 Raw error text goes to exactly the wrong audience, twice
- [x] 08 Retry in one chat, get locked out of another
- [x] 09 An empty string kills the whole reply
- [x] 10 The chat remembers your model and forgets how hard it should think
- [ ] 11 "Messages per day" counts three things, none of them messages per day — Partly done. Server accounting now follows validation. RateLimitProvider has no refund or atomic acceptance/deduplication operation, and foreground follow-ups have no server-issued proof. Each dispatch still counts, including capacity failures.
- [x] 12 The main chat endpoint fails in total silence
- [x] 13 Saved drafts can be admired or deleted, but not restored
- [x] 14 Thirty-two attachments, one at a time, please form a queue
- [ ] 15 The database is asked who you are about every forty milliseconds — Not a defect. authorization.test.ts:725,743 and stream.batching.test.ts:774 require immediate revocation.
- [x] 16 Project chats hit a secret wall at round 33 — Retain the last 32 receipts and count requests.
- [x] 17 Extra generated images are dropped without a word
- [x] 18 Five hand-written busy checks, five different answers
- [x] 19 A plugin button that fails tells you nothing
- [x] 20 A failed download leaves the document card loading forever
- [x] 21 Cancel your first message and keep an empty chat as a souvenir
- [x] 22 Application state by regular expression
- [x] 23 Press Enter on the star, open the prompt instead
- [x] 24 Favourites, tags and defaults may fail, but discreetly
- [x] 25 Prompt search that reads the first 140 characters and gives up
- [x] 26 IDs are unique, except for all the ones that aren't
- [x] 27 Tool results: the first 500 characters are free
- [x] 28 Semantic colour tokens, and also just some red
- [x] 29 Image settings: saved, watched, sent, ignored
- [x] 30 The composer's museum of unfinished ideas
- [x] 31 Editing a message searches 25 times for a textarea that isn't there
- [x] 32 "Read more" only understands the Enter key — Collapse after six lines or 480 characters.
- [x] 33 Theme lookups rebuilt from scratch inside `computed`
- [x] 34 Every tool card watches the entire page's attributes
- [x] 35 The start-screen editor measures everything on every scroll event
- [x] 36 A polished editor, interrupted by a dialog from 1995
- [x] 37 Serialize every tool result to check whether anything changed
- [x] 38 Clone the conversation, then clone the clone — Removed redundant transport copies. Preserve isolation on both sides of untrusted plugin hooks and the admission wire snapshot.
- [x] 39 Write the row, then read it back just in case
- [x] 40 Load the entire job to ask whether it is still alive — Only the terminal status check can use getJobControl. The other sites require lease expiry, cancellation, dispatch state or delegation input absent from the projection.
- [x] 41 Drop five files, watch them arrive in single file — Three file writes at once.
- [x] 42 Is the dialog closed yet? Is it closed now?
- [x] 43 Count every conversation to enforce a conversation limit
- [x] 44 Permanent errors get two more chances
- [x] 45 "Not available in background mode" is this file's word for "failed"
- [x] 46 A branch title nobody can type
- [x] 47 Theme props for elements that never receive them
- [x] 48 An `if` with the same code on both sides
- [ ] 49 Exports with no imports — Partly done. Removed mergeFileHashes and trimOrMessagesImages. The composables barrel and plugin compatibility ledger publicly export useStreamAccumulator and UnifiedStreamingState, so both stay.
- [x] 50 "Max 10 iterations", says the comment above the unlimited loop
- [x] 51 The route header documents a different route
- [x] 52 Doc comments that wandered off from their functions
- [x] 53 One hundred lines of CSS, copied, and already out of step — Matched narrow-pane arrow sizes and hit areas.
- [x] 54 ReasoningAccordion, a small component with large ambitions
- [x] 55 The same button, computed twice
- [x] 56 Everyone is American now
- [x] 57 Edit one text part, overwrite them all
- [x] 58 Files that need their own table of contents — useChatActions owns pending actions and compaction. ChatContainer, ChatInputDropper, ChatMessage, useAi, backgroundJobs and the server stream handler remain large.

### Initial remediation checks

These were the first results on Node 24.22.1, before the browser follow-up below.

- 55 fixed, two partial (11 and 49), one deliberate security requirement (15). No findings skipped.
- New regression cases for 01–09 produced 16 failures before the fixes. All 21 focused cases then passed. The review command below passed 1,517 tests in 87 files, with one skipped.
- Repository typecheck, changed-file lint, and whitespace checks passed. The full lint run needed an 8 GiB Node heap. Its errors came from the generated starter template, with additional warnings in plugin code. The plugin ledger reported changes in trusted host context and hook declarations.
- `bun run test:changed --bail=0 --maxWorkers=3` passed 10,426 tests, skipped 14 and failed the Clerk profile lock digest comparison. The modified npm lock was outside this work.
- All 18 tool-card journeys passed with the dev server in offline mode on port 3116 and a separate HTTPS port. The trusted card fixture now supplies the empty response previously supplied by the host.
- `OR3_DEV_HTTPS_PORT=37445 bun run test:e2e:journeys` passed 129 and failed 45. Ten failures passed targeted checks after edits or in isolation. Remaining failures include Files locators scoped to the main pane despite sidebar rendering, sidebar animation names, unavailable catalog models and workspace tools, compaction history and meter behavior, and two document image tests. No live provider or deployment was exercised.

### Follow-up on the browser failures

Of the original 45 failing journeys, 37 failed when replayed against the pre-fix checkout. A second replay after the first round of chat changes had 34 failures. Failures varied across runs. The browser tests exposed both product defects and assumptions that no longer matched the application.

- Inserting an image or table after a selected image now preserves that image. A selected first image regains editor focus after reload. Tests check the saved order and file references, including partial failure and retry.
- Files and command search wait for their hosts at startup. The project picker opens without resizing its menu during the dialog animation.
- Local chats check tool compatibility in the same workspace used for sending. Context estimates count the routed or direct tool schema. Saved context recovery reuses the original tool order when registration order changes. Missing, added, duplicate, redefined or rebound tools still prevent recovery.
- A refresh during tab selection can lose browser history state. A single-use session copy of the pending selection is checked against the saved active tab, path, workspace and profile. Normal links continue to open the requested resource.
- Browser fixtures now return the SDK catalog shape and exercise tool discovery. Assertions target the visible pane, wait for restored content, and inject storage or processing faults into the intended file. The first-formula test starts with cold KaTeX styles even if another route warmed the development server.

### Follow-up checks

- `bun run test:changed --bail=0 --maxWorkers=4` passed 10,452 tests with 14 skipped. The local HTTP and CLI suites required loopback sockets and IPC.
- Typecheck, lint on the edited files, the plugin compatibility ledger and `git diff --check` passed. The earlier full-repository lint run was not repeated.
- `node scripts/release/check-docs.mjs` on Node 24.24.0 passed for 126 files, 114 routes and 21 typechecked examples. The Bun 1.3.14 wrapper failed in jsdom because `undiciInterceptors.decompress` was unavailable.
- The full offline Chromium run passed 170 of 176 journeys. The final offline replay passed 61 of 61, including those six, all 45 original failures and the added tab-history regression. The full suite was not repeated after the last changes. The three tab reload cases also passed nine runs in total. The two image processing tests passed eight runs after the fault was restricted to the fixture bytes.
- Local run summaries, selection patterns and fixture evidence are in the local, Git-ignored directory `output/playwright/chat-remediation-20261221/`. No live provider, release or deployment was exercised.

## What was and was not checked

**Reproduced with a temporary test (9):** 01 to 09. Each section says exactly what the test showed.

**Traced by reading the code only (49):** 10 to 58. None of these has been seen failing in a running app. Performance findings have no timings behind them.

**Existing tests:** the chat, tool registry, background job, job stream and OpenRouter suites pass on Node 24.22.1: 84 files, 1,485 passed, 1 skipped. So all nine reproduced bugs get past the current suite.

**Not done:** typecheck, lint, a browser session, a live provider or a deployed instance.

**Read:** the chat container, composer, message, settings, system prompt, model, memory, reasoning, tool-call, attachment and document-change components; `useAi` and its internals; the stream, transport, transcript and tool registry code; the OpenRouter route, background job runner, job stream route and in-memory job provider.

**Not read, so not cleared:** the last part of `WorkspaceChatHomeEditor.vue`, `HomeGrid.vue`, `GeneratedHomeWidget.vue`, most tool cards besides `ToolCardSlot.vue`, `tool-routing.ts`, `thread-chat-tools.ts`, `workflow-types.ts`, the compaction folder, `turnReads.ts`, `turnWriteback.ts`, `historySync.ts`, and on the server the delegation files, `tool-files.ts`, `durable-tools.ts` and `plugin-server-services.ts`.

To rerun the existing suites from `or3-chat`:

```sh
npx vitest run --bail=0 \
  app/utils/chat/__tests__/openrouterStream.test.ts \
  app/utils/chat/__tests__/tool-registry-profiles.test.ts \
  app/composables/chat/__tests__ app/components/chat/__tests__ \
  app/utils/chat/useAi-internal/__tests__ \
  server/utils/background-jobs/__tests__ server/api/jobs/__tests__ \
  shared/openrouter/__tests__
```

The temporary tests were removed from the repository after they ran.

---

# P1

## 01 — [P1] "Rate limit exceeded" is translated as "Still working"

**Location:** [background-job-transport.ts](app/utils/chat/background-job-transport.ts#L402) lines 402-552, [nativeExecution.ts](app/utils/chat/useAi-internal/nativeExecution.ts#L462) lines 462-468, [useAi.ts](app/composables/chat/useAi.ts#L1609) line 1609.

```ts
if (!retryable || attempt === 2) throw error;
lastError = error;
hadAmbiguousAttempt = true;
```

A 429 is the server saying no in plain English. This code files it under "ambiguous", as if the network had swallowed the answer. It knocks twice more within half a second, asks whether a job exists, gets told no, and concludes that the server "may still be running this response".

**Consequence:** With background replies enabled, someone who hits the per-minute or daily cap sees "Still working. Your reply may take a little longer. Please wait before sending again." No job exists. The reply row stays pending with no error, and later recovery can only mark it as interrupted. The real reason never reaches the user.

**Evidence:** Reproduced. With `429` and `Retry-After: 43200`, the client posted at 0, 150 and 450 ms, looked up the admission, got a 404, and threw `BackgroundAdmissionUncertainError`. An existing test in `useAi.backgroundDetach.test.ts` already asserts that this error leaves the row pending with no error.

**Fix:** Treat a 429 as a definite rejection. Stop at once, show the limit message and mark the row failed. Keep the ambiguous path for lost responses, timeouts and 5xx.

## 02 — [P1] Retry means "try again, but dumber"

**Location:** [ChatContainer.vue](app/components/chat/ChatContainer.vue#L1799) line 1799, [retry.ts](app/utils/chat/useAi-internal/retry.ts#L125) lines 125-134, [turnPreparation.ts](app/utils/chat/useAi-internal/turnPreparation.ts#L460) line 460.

```ts
const result = await activeChat.retryMessage(messageId, model.value);
```

Retry forwards the model and nothing else. `turnPreparation` builds the reasoning options only when `thinking` is set, so a retry sends none. The composer already exposes `getSendOptions()`, and the tool-card bridge in the same file uses it.

**Consequence:** A user on High effort dislikes an answer, presses Retry, and gets the provider's default effort with no hint that anything changed. Continue has the same hole.

**Evidence:** Reproduced for Retry on the background path. The original send carried `{"effort":"high"}` and the retry carried `null`. The foreground path and Continue were traced by reading. No documentation describes this as intended.

**Fix:** Save the reasoning settings with the turn and replay them on Retry and Continue. If the composer's current settings should win instead, pass `getSendOptions()`. Assert the outgoing request, not only the call arguments.

---

# P2

## 03 — [P2] The daily limit lasts five minutes, according to the error message

**Location:** [shared/errors/index.ts](shared/errors/index.ts#L118) lines 118-130, 339 and 543-544.

```ts
? Math.min(ms, 5 * 60_000)
```

A sensible cap for automatic waiting got reused as the number shown to humans. The server says "Try again tomorrow". The client says "Please wait 300 seconds before trying again."

**Consequence:** The user waits five minutes, tries again, is refused, and is told five minutes again. Repeat until midnight.

**Evidence:** Reproduced on the foreground path with `Retry-After: 43200` and the server's own daily-limit text. The shown message was "Please wait 300 seconds before trying again."

**Fix:** Keep the true retry time for display and clamp only the automatic delay. Give the daily cap its own error code and say "tomorrow" or a clock time.

## 04 — [P2] The tool finished, so naturally we say it never ran

**Location:** [tool-registry.ts](app/utils/chat/tool-registry.ts#L552) line 552 and the check after execution at line 625.

```ts
throw new Error(connectorError ?? 'Tool availability or its admitted definition changed before execution.');
```

Authorization is checked again after the handler returns. If it fails, the result is binned and the model receives an error that says "before execution". The side effect has already happened. Connector writes get an "uncertain result" answer for exactly this case. Every other tool gets a lie.

**Consequence:** The model believes nothing happened and may call the tool again. For a tool that creates or sends something, that is a duplicate.

**Evidence:** Reproduced twice. A test tool "created" a ticket once, and turning the tool off for that chat or re-registering it during the call returned `result: null` with the message above. Turning off only the global switch did not trigger it. The window is the length of one tool call.

**Fix:** After the handler has started, report the outcome as uncertain or completed-but-withheld, as connectors do. Never use the "before execution" text after execution.

## 05 — [P2] One bad read, and your favourite models are one favourite model

**Location:** [useModelStore.ts](app/composables/chat/useModelStore.ts#L516) lines 516-563.

```ts
favoriteModels.value = validated.success ? validated.data : [];
} catch {
    if (current()) favoriteModels.value = [];
}
```

"I could not read the list" and "the list is empty" are stored as the same value. The next star writes that value back, plus one.

**Consequence:** The saved list is replaced by the single model just starred. The store writes the whole list, so the old entries are gone from that key.

**Evidence:** Reproduced three ways from a saved list of ten or eleven: one failed read, one row that fails validation, and starring before the first load finished. Each time the saved list became `['vendor/new']`. A control with a normal read ended with eleven. `recordRecentModel`, a few lines below, reloads before writing, so somebody knew.

**Fix:** Read and merge inside the write, as recents do. Keep valid rows when one is invalid. Refuse to overwrite after a failed read.

## 06 — [P2] Paste text and a picture, receive only the picture

**Location:** [useChatInputAttachments.ts](app/components/chat/chat-input/useChatInputAttachments.ts#L306) lines 306-340.

```ts
if (handled) return;

const text = cd.getData('text/plain');
```

Any image on the clipboard wins, and the text is never even looked at.

**Consequence:** Apps that put both a text version and a rendered picture on the clipboard give the user a picture of their table. The model then has to read numbers from an image, and the user cannot edit them.

**Evidence:** Reproduced with a synthetic clipboard holding text, HTML and a PNG: one attachment added, default paste cancelled, text requested zero times. Which Office versions do this was not tested on a real machine.

**Fix:** When usable `text/plain` or `text/html` is present, insert the text. Attach the image only when it is the sole content, or offer it as a choice.

## 07 — [P2] Raw error text goes to exactly the wrong audience, twice

**Location:** [stream-handler.ts](server/utils/background-jobs/stream-handler.ts#L445) lines 445-458.

```ts
...identity(), status: 'failed', error: toolCalls ? failure : rawMessage(),
// ...
await notify(() => toolCalls ? rawMessage() : presentError(error, details).message);
```

Two ternaries on the same flag, pointing opposite ways. Chats with tools leak the raw error into the user's notification. Chats without tools leak it into webhooks.

**Consequence:** Internal hostnames, ports and driver messages can reach end users and third-party webhook receivers. Webhook consumers also get two different formats in one field: plain text for some jobs, serialized JSON for others.

**Evidence:** Reproduced with the error `connect ECONNREFUSED 10.0.3.17:8443 (internal-gateway)`. The tool-turn notification and the plain-chat webhook both contained it word for word.

**Fix:** Send the presented message to notifications and the serialized public error to webhooks in both modes. Keep the raw message in the server log.

## 08 — [P2] Retry in one chat, get locked out of another

**Location:** [ChatContainer.vue](app/components/chat/ChatContainer.vue#L818) lines 818, 851, 239, 1616 and 1793-1823.

```ts
const retryPending = ref(false);
```

One boolean for the whole container, held until the retried reply finishes. Switching threads does not release it.

**Consequence:** Retry a long background reply, move to another chat in the same pane, and that chat shows "Preparing retry…", spins, and ignores Send until the first one finishes.

**Evidence:** Reproduced. With a retry held open in thread 1, thread 2 showed the retry banner and the loading state, and a send did nothing. It worked once the first retry resolved. Workspace tabs each get their own container, so this affects changing the thread within one container.

**Fix:** Store the pending retry with its thread ID and derive the flag for the current thread, or clear it on thread change.

## 09 — [P2] An empty string kills the whole reply

**Location:** [parseOpenRouterSSE.ts](shared/openrouter/parseOpenRouterSSE.ts#L286) lines 286-290.

```ts
if (typeof toolCallDelta.id !== 'string' || !toolCallDelta.id.trim()
    || (accumulated.id && accumulated.id !== toolCallDelta.id))
    throw new OpenRouterProtocolError('Invalid or conflicting streamed tool call ID');
```

A follow-up chunk that says `id: ""` or `id: null` means "same call as before". This parser reads it as a protocol violation and burns the reply down. Calls without an `index` are all filed under 0, then rejected for conflicting with each other.

**Consequence:** With a model whose endpoint streams this way, tool use fails every time, and the reply ends in an error.

**Evidence:** Reproduced at parser level for an empty ID, a null ID, and two parallel calls with no index. All three threw. Reports exist for other OpenAI-compatible endpoints: [missing `index` from Gemini](https://discuss.ai.google.dev/t/gemini-openai-compatibility-issue-with-tool-call-streaming/59886), [empty call IDs from Gemini](https://discuss.ai.google.dev/t/badrequesterror-function-response-name-empty-when-replying-to-tool-calls-with-empty-id-via-openai-compatibility-layer/77073) and [omitted fields in later vLLM chunks](https://github.com/vllm-project/vllm/issues/42696). No report was found of OpenRouter itself doing it.

**Fix:** Treat an empty or null ID as absent once the call has one. Without an index, match on ID and start a new call when the ID is new.

## 10 — [P2] The chat remembers your model and forgets how hard it should think

**Location:** [useChatModelSelection.ts](app/composables/chat/useChatModelSelection.ts#L69) lines 69-70 and 326, [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L1613) lines 1613-1623.

```ts
const value = JSON.stringify({ model: modelId, variant });
```

Model and variant are saved per chat. Thinking and effort sit in the same settings panel and are saved only inside the unsent draft.

**Consequence:** Turn thinking off for a chat, open that chat on another device or after the draft is cleared, and it is back on. The user pays for reasoning they explicitly declined.

**Evidence:** Source-traced. `thinkingEnabled` starts as `ref(true)` and no write under `chat-model:` includes it.

**Fix:** Save both fields in the same record, and read older records without them as "use the default".

## 11 — [P2] "Messages per day" counts three things, none of them messages per day

**Location:** [useAi.ts](app/composables/chat/useAi.ts#L446) lines 446-468, [stream.post.ts](server/api/openrouter/stream.post.ts#L280) lines 280-302.

The client counts every stored row since local midnight: questions, answers and tool rows. The server counts HTTP requests in a rolling 24 hours, so a foreground reply that uses five tool rounds costs five or more, while the same reply in the background costs one. The server also charges before it checks attachments, context and capacity, so a rejected request still counts.

**Consequence:** A limit of 50 can stop a user after about 25 exchanges or fewer. The number that applies depends on tool use and streaming mode. The admin has no way to predict it.

**Evidence:** Source-traced. The public [configuration reference](public/_documentation/cloud/config-reference.md) calls it a "Daily message cap."

**Fix:** Count one accepted user message, once, on the server, keyed by the turn. Refund or defer the charge when admission fails. Make the client read the server's number.

## 12 — [P2] The main chat endpoint fails in total silence

**Location:** [stream.post.ts](server/api/openrouter/stream.post.ts#L398) lines 398-399 and 482-498.

```ts
// Other network error

setResponseStatus(event, 502);
return publicErrorEnvelope({ status: 502, source: 'provider', retryable: true });
```

A comment, a blank line and a 502. The background branch returns a 500 with the raw exception message and also logs nothing.

**Consequence:** When chat breaks for everyone, the operator's log has no cause in it. Meanwhile the background branch hands the raw exception text to the browser.

**Evidence:** Source-traced. Neither branch logs. No wrapper outside the route was checked.

**Fix:** Log a structured, redacted event with status, provider and request ID in both branches. Return the public error envelope from the background branch too.

## 13 — [P2] Saved drafts can be admired or deleted, but not restored

**Location:** [ChatSettingsDraftsPage.vue](app/components/chat/ChatSettingsDraftsPage.vue#L1), [useWorkspaceTabDrafts.ts](app/composables/core/useWorkspaceTabDrafts.ts#L720) line 720.

> Copy anything you need before discarding a version.

There is a careful `restoreVersion` function with conflict checks and its own tests. Nothing in the app calls it. The page's only button is Discard.

**Consequence:** Recovering a lost draft means selecting text by hand in a box twelve rems tall. Attachments appear as file names only, so there is no way to get them back from this page.

**Evidence:** Source-traced. A search of the app finds the function's definition and export, its tests, and an unrelated marketplace variable with the same name.

**Fix:** Add a Restore button wired to `restoreVersion`, or delete the function and at least add Copy.

## 14 — [P2] Thirty-two attachments, one at a time, please form a queue

**Location:** [cloud-attachments.ts](server/utils/chat/cloud-attachments.ts#L48) lines 48-93.

Up to 32 references are resolved in a serial loop. Each one awaits an access check, a metadata query, a storage read, another access check and another metadata query. The model request does not start until the loop ends.

**Consequence:** Time to first token grows with every attachment in the history, and slow storage multiplies it.

**Evidence:** Source-traced. No timing was measured.

**Fix:** Resolve a small fixed number in parallel and check access once per phase. Keep the recheck after each read, the hash and size checks, and the total size budget.

## 15 — [P2] The database is asked who you are about every forty milliseconds

**Location:** [stream.get.ts](server/api/jobs/[id]/stream.get.ts#L758) line 758, [access.ts](server/utils/background-jobs/access.ts#L8) lines 8-39.

Each drained batch of streamed text calls `requireJobWorkspaceAccess`, which calls `listUserWorkspaces`. That happens for every viewer of every running job.

**Consequence:** Database load grows with streaming speed and viewer count. On a remote store, each batch of text also waits for the round trip.

**Evidence:** Source-traced. The fresh check is deliberate, and the reviewed SQLite store runs a query each time. No load was measured.

**Fix:** Reuse a positive result for one or two seconds and drop it on membership changes. Do not remove the check, because it is what stops a removed member from watching.

## 16 — [P2] Project chats hit a secret wall at round 33

**Location:** [openrouterStream.ts](app/utils/chat/openrouterStream.ts#L93) line 93.

```ts
if (iterations.length >= 32) throw new Error('Project request iteration limit reached. Continue in a new chat.');
```

Tool rounds are documented as unlimited by default. Unless the chat is in a project, in which case an audit list with 32 slots becomes a hard stop.

**Consequence:** A long foreground tool run in a project chat dies partway through with advice to start over somewhere else. The admin's own round limit is ignored if it is higher than 32.

**Evidence:** Source-traced. One entry is added per provider request on the same message, and Continue reuses that message. No documentation mentions the number.

**Fix:** Keep the latest 32 entries plus a count, or fold older ones into a summary. A log being full is not a reason to stop working.

## 17 — [P2] Extra generated images are dropped without a word

**Location:** [foregroundStream.ts](app/utils/chat/useAi-internal/foregroundStream.ts#L557) line 557, [continue.ts](app/utils/chat/useAi-internal/continue.ts#L788) line 788.

```ts
if (ctx.assistantFileHashes.length < chatLimits.generatedImages) {
```

There is no `else`.

**Consequence:** Ask for eight images, pay for eight, receive six, and wonder whether the model can count.

**Evidence:** Source-traced. The default limit is 6.

**Fix:** Count what was skipped and add a visible note to the reply: "2 more images were not saved because this workspace allows 6 per reply."

## 18 — [P2] Five hand-written busy checks, five different answers

**Location:** [ChatContainer.vue](app/components/chat/ChatContainer.vue#L1569) lines 1569-1571, 1616, 1762, 1787 and 1830.

```ts
if (historyLoading.value || !chat.value || chat.value?.loading?.value || revisionPending.value) return;
```

That is Continue. It forgot about a pending retry and about compaction. The card bridge forgot about a pending revision. Answer switching forgot about history loading. Continue also drops the promise it gets back, and the implementation returns silently when its key, anchor or target is missing.

**Consequence:** Continue can start while a retry is being prepared or the conversation is being summarized. When it cannot start, the button simply does nothing.

**Evidence:** Source-traced by comparing the five guards. No conflicting run was reproduced.

**Fix:** One `busyReason` computed value used by every action, and a toast when Continue is refused or fails, as Retry already has.

## 19 — [P2] A plugin button that fails tells you nothing

**Location:** [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L1374) lines 1374-1381, also 1092 and 1192.

```ts
} catch (error) {
    // Silently handle composer action failure
}
```

"Silently handle" is an ambitious name for throwing it in the bin. The equivalent message action shows a toast.

**Consequence:** The user clicks, nothing happens, they click again. The plugin author gets no error either. Failures while loading editor extensions or starting the editor vanish the same way.

**Evidence:** Source-traced.

**Fix:** Show the same toast as message actions, and log the error with the action and plugin ID.

## 20 — [P2] A failed download leaves the document card loading forever

**Location:** [WorkspaceDocumentChangeCard.vue](app/components/chat/WorkspaceDocumentChangeCard.vue#L164) line 164.

```ts
const module = await import('~/utils/chat/workspace-document-change');
try {
```

The one line that depends on the network is the one line outside the `try`.

**Consequence:** After a deploy or a dropped connection, the card stays on "Loading document change…" with no error and no retry. The rejection goes unhandled.

**Evidence:** Source-traced.

**Fix:** Move the import inside the `try` and show the existing error text with a Retry button.

## 21 — [P2] Cancel your first message and keep an empty chat as a souvenir

**Location:** [turnAcceptance.ts](app/utils/chat/useAi-internal/turnAcceptance.ts#L141) lines 141-145.

```ts
threadToSave = (await createThreadInDb(db, threadInput, threadContext)).id;
}
if (requestScope.cancelled) {
    return { result: { status: 'aborted', requestId, reason: 'aborted' } };
```

The thread is committed first, and then the code asks whether anyone still wants it.

**Consequence:** Cancelling at that moment leaves a titled chat with no messages in the sidebar, and syncs it to the user's other devices. The connector path a few lines up already prepares the thread and commits it together with the message.

**Evidence:** Source-traced. The race was not reproduced.

**Fix:** Use the prepared-thread path for every first send.

---

# P3

## 22 — [P3] Application state by regular expression

**Location:** [WorkspaceDocumentChangeCard.vue](app/components/chat/WorkspaceDocumentChangeCard.vue#L81) lines 81 and 116.

```ts
stale.value = /changed|later/iu.test(caught instanceof Error ? caught.message : "");
```

Any error containing "later" marks the document as changed. "Please try again later" qualifies.

**Consequence:** An unrelated failure can tell the user their document changed and offer the wrong buttons. Rewording an error breaks the feature.

**Fix:** Throw a typed error or code from the change module and switch on that.

## 23 — [P3] Press Enter on the star, open the prompt instead

**Location:** [SystemPromptsModal.vue](app/components/chat/SystemPromptsModal.vue#L305) lines 305-309.

```html
tabindex="0"
@click="selectPromptForDetail(prompt.id)"
@keydown.enter="selectPromptForDetail(prompt.id)"
```

Clicks on the inner buttons are stopped. Enter is not, so it bubbles. The row itself is an `<article>` posing as a button, with no role and no Space key.

**Consequence:** Keyboard users who star a prompt also open its details, which hides the list on narrow screens. Screen readers get no hint that the row can be activated.

**Fix:** Make the title a real `<button>` that covers the row. At minimum, use `@keydown.enter.self`.

## 24 — [P3] Favourites, tags and defaults may fail, but discreetly

**Location:** [SystemPromptsModal.vue](app/components/chat/SystemPromptsModal.vue#L1207) lines 1207-1240.

`toggleFavorite`, `addTag`, `removeTag` and `toggleDefault` have no error handling. Their siblings in the same file set `errorMessage`.

**Consequence:** A failed save looks like a dead button. `addTag` also clears the typed tag when the update returns nothing.

**Fix:** Send all four through the wrapper the other actions use, and clear the tag only after it was saved.

## 25 — [P3] Prompt search that reads the first 140 characters and gives up

**Location:** [ChatSettingsPromptsPage.vue](app/components/chat/ChatSettingsPromptsPage.vue#L213) line 213.

```ts
searchText: `${prompt.title} ${description}`.toLowerCase(),
```

`description` is the preview, already cut to 140 characters.

**Consequence:** Searching for a phrase you know is in a prompt returns "No prompts match."

**Fix:** Search the full text and keep the excerpt for display.

## 26 — [P3] IDs are unique, except for all the ones that aren't

**Location:** [MessageAttachmentsGallery.vue](app/components/chat/MessageAttachmentsGallery.vue#L3) lines 3, 13, 78, 106, 114, 123; [ReasoningAccordion.vue](app/components/chat/ReasoningAccordion.vue#L6) lines 6 and 8; [ModelSelect.vue](app/components/chat/ModelSelect.vue#L3) lines 3 and 8; [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L3) line 3; [ChatSettingsPopover.vue](app/components/chat/ChatSettingsPopover.vue#L330) lines 330, 339, 482, 489, 529, 536.

Fixed IDs in components that render once per message or once per pane.

**Consequence:** Invalid markup with duplicate IDs. In settings, labels and descriptions tied to those IDs can point to another pane's controls.

**Fix:** `useId()`, which `ChatSettingsPopover` already uses for its other IDs. Update the CSS and test that target `#chat-input-main`.

## 27 — [P3] Tool results: the first 500 characters are free

**Location:** [ToolCallIndicator.vue](app/components/chat/ToolCallIndicator.vue#L356) lines 356-362.

```ts
return result.slice(0, 500) + '\n... (truncated)';
```

The box already scrolls. Arguments of any length are shown in full. Results saved separately show only "Result saved separately."

**Consequence:** Anyone checking what a tool returned cannot, and there is no button to see the rest.

**Fix:** Show the full text in the scrolling box, or add Show all and Copy.

## 28 — [P3] Semantic colour tokens, and also just some red

**Location:** [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L8) lines 8, 397, 482, 491, 493; [ChatMessage.vue](app/components/chat/ChatMessage.vue#L47) lines 7, 8, 47, 87, 90, 148, 171; [SystemPromptsModal.vue](app/components/chat/SystemPromptsModal.vue#L364) line 364; [MessageAttachmentsGallery.vue](app/components/chat/MessageAttachmentsGallery.vue#L29) line 29; [ChatContainer.vue](app/components/chat/ChatContainer.vue#L74) line 74; [ReasoningAccordion.vue](app/components/chat/ReasoningAccordion.vue#L39) line 39.

`AGENTS.md` says to use semantic theme tokens. These use `text-red-600`, `border-blue-500`, `text-amber-400` and friends.

**Consequence:** Every theme gets the same Tailwind blue drag state and the same red errors, whatever its palette or contrast.

**Fix:** Map them to the error, primary, warning and on-surface tokens.

## 29 — [P3] Image settings: saved, watched, sent, ignored

**Location:** [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L1442) lines 1442, 1621, 1825, 1915, 2323, 2441.

There is no control that changes `imageSettings`. It is deep-watched twice, stored in every draft, and sent as `payload.settings`, which the container never reads.

**Consequence:** Pure overhead, and a trap for whoever assumes it works.

**Fix:** Delete it and ignore the field in old drafts, or build the feature.

## 30 — [P3] The composer's museum of unfinished ideas

**Location:** [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L1301) lines 1301, 1305, 1348, 1390, 2024-2031, 2087.

- `textareaRef` is bound to nothing, so `autoResize` does nothing, on every editor update.
- `prompt-change` is emitted only by `handlePromptInput`, which nobody calls.
- `settings-change` is never emitted.
- `showSettingsDropdown` and `containerProps` are unused.

**Consequence:** Anyone listening for those events will wait a long time.

**Fix:** Delete all of it, along with the tombstone comments.

## 31 — [P3] Editing a message searches 25 times for a textarea that isn't there

**Location:** [ChatMessage.vue](app/components/chat/ChatMessage.vue#L1107) lines 1107-1134 and 1163.

```ts
const textarea = rootEl?.querySelector('textarea') || null;
```

The editor is TipTap, which uses a contenteditable element. It also focuses itself, because the same file passes `:autofocus="true"`.

**Consequence:** Focus works, no thanks to this. The function polls the DOM for one to one and a half seconds on every edit and gives up quietly. Its iOS scroll and selection handling has nothing to act on, so anyone relying on it for iOS is relying on nothing.

**Fix:** Delete `focusEditorAtEnd`. If iOS still needs help, put it in the editor's own autofocus code.

## 32 — [P3] "Read more" only understands the Enter key

**Location:** [ChatMessage.vue](app/components/chat/ChatMessage.vue#L1010) lines 1010-1014 and 299-311.

```ts
const lines = (props.message.text || '').split('\n').length;
return lines > 6;
```

**Consequence:** Seven short lines collapse. A pasted wall of 5,000 words without a line break does not. The button also has no `aria-expanded`.

**Fix:** Measure the rendered height, or count characters as well. Add `aria-expanded` and `aria-controls`.

## 33 — [P3] Theme lookups rebuilt from scratch inside `computed`

**Location:** [ChatSettingsPopover.vue](app/components/chat/ChatSettingsPopover.vue#L1006) lines 1006, 1021, 1235, 1250, 1275; [ModelSelect.vue](app/components/chat/ModelSelect.vue#L66) lines 66 and 97; [ReasoningAccordion.vue](app/components/chat/ReasoningAccordion.vue#L84) line 84.

`useThemeOverrides()` and `useIcon()` return reactive values. Calling them inside a computed creates new ones on each run. Reasoning does this once per message.

**Consequence:** Extra work on every theme change or re-render, and composables called outside setup.

**Fix:** Call them once in setup and read `.value` inside the computed.

## 34 — [P3] Every tool card watches the entire page's attributes

**Location:** [ToolCardSlot.vue](app/components/chat/tool-cards/ToolCardSlot.vue#L450) lines 450-457.

Each card creates its own observer on all attributes of `<html>` and `<body>`, with no filter, and re-reads the computed theme on every change.

**Consequence:** Twenty cards mean twenty style reads whenever anything touches a body attribute, such as opening a dialog.

**Fix:** One shared observer with an `attributeFilter`, or subscribe to the theme store.

## 35 — [P3] The start-screen editor measures everything on every scroll event

**Location:** [WorkspaceChatHomeEditor.vue](app/components/chat/home/WorkspaceChatHomeEditor.vue#L805) line 805.

```ts
useEventListener(window, 'scroll', () => placeTools(), { capture: true, passive: true });
```

With a block selected, `placeTools` measures the frame, the toolbar and every other block. Nothing limits it to one run per frame, and `capture` means any scrolling element triggers it.

**Consequence:** Forced layout during scrolling, in the editor where smoothness is the whole point. Not measured.

**Fix:** Run it at most once per animation frame, and cache block positions until the layout changes.

## 36 — [P3] A polished editor, interrupted by a dialog from 1995

**Location:** [WorkspaceChatHomeEditor.vue](app/components/chat/home/WorkspaceChatHomeEditor.vue#L244) lines 244, 318, 379, 994, 998, 1002, 1048.

Seven uses of `window.confirm`, three of which can appear one after another in the conflict flow.

**Consequence:** Unthemed, blocking browser dialogs with OK and Cancel for questions such as "Use their published versions and discard local settings?"

**Fix:** Use the app's modal with named buttons. Combine the three conflict questions into one review step.

## 37 — [P3] Serialize every tool result to check whether anything changed

**Location:** [backgroundJobPersistence.ts](app/utils/chat/useAi-internal/backgroundJobPersistence.ts#L353) lines 353-354.

```ts
const toolStateFingerprint = JSON.stringify(persistedToolCalls ?? []);
const workflowFingerprint = JSON.stringify(status.workflow_state ?? null);
```

This runs on every update, before the throttle that would have skipped it. The full results are included.

**Consequence:** A reply with large tool results re-serializes them for each streamed update, on the main thread. Not measured.

**Fix:** Compare a cheap version made of ID, status and result length, or have the server send a revision number.

## 38 — [P3] Clone the conversation, then clone the clone

**Location:** [turnPreparation.ts](app/utils/chat/useAi-internal/turnPreparation.ts#L570) lines 570 and 589; [openrouterStream.ts](app/utils/chat/openrouterStream.ts#L70) lines 70 and 138; [openrouter-request.ts](app/utils/chat/openrouter-request.ts#L105) lines 105-106.

`JSON.parse(JSON.stringify(...))` on the whole message list, repeatedly, per send.

**Consequence:** The pause before a send grows with conversation length. It is worst when files are inlined as base64, though whether they are at each of these points was not confirmed.

**Fix:** Take one immutable snapshot after the plugin filters and pass it along.

## 39 — [P3] Write the row, then read it back just in case

**Location:** [persistence.ts](app/utils/chat/useAi-internal/persistence.ts#L198) lines 198-207.

Its own comment says that the write "did not depend on this read".

**Consequence:** One extra database read per streaming save, to return a value the caller already has in most cases.

**Fix:** Return the value that was written. Read only on the path that needs it.

## 40 — [P3] Load the entire job to ask whether it is still alive

**Location:** [stream-handler.ts](server/utils/background-jobs/stream-handler.ts#L218) lines 218, 413, 1196, 1287, 1315.

`getJobControl` exists for exactly this question and is used by the job stream route. The worker calls `getJob`, which returns all content. The in-memory provider clones it each time.

**Consequence:** Work proportional to the size of the reply, for a yes or no.

**Fix:** Use `getJobControl` where only status, ownership or cancellation matters, and fall back to `getJob`.

## 41 — [P3] Drop five files, watch them arrive in single file

**Location:** [useChatInputAttachments.ts](app/components/chat/chat-input/useChatInputAttachments.ts#L252) lines 252-267.

Each file must finish saving before the next one appears.

**Consequence:** One slow video hides the four images behind it. A user who thinks the drop failed may well do it again.

**Fix:** Show all placeholders at once and process a few at a time.

## 42 — [P3] Is the dialog closed yet? Is it closed now?

**Location:** [ChatContainer.vue](app/components/chat/ChatContainer.vue#L1991) lines 1991-2008.

While any `[role="dialog"]` exists on the page, each active chat checks again every 150 ms for as long as it stays open.

**Consequence:** Constant wakeups behind an open settings window, multiplied by the number of visible panes.

**Fix:** Wait for the dialog to close through the app's modal state, or back off.

## 43 — [P3] Count every conversation to enforce a conversation limit

**Location:** [useAi.ts](app/composables/chat/useAi.ts#L431) lines 431-433.

`threads.filter(...).count()` runs a JavaScript callback over the whole table for each new chat when a limit is set.

**Consequence:** Slower first sends for the people with the most chats.

**Fix:** Count through an index and stop once the limit is reached.

## 44 — [P3] Permanent errors get two more chances

**Location:** [openrouterStream.ts](app/utils/chat/openrouterStream.ts#L454) lines 454-465.

Every plain `Error` except an abort is marked retryable. That includes "This chat changed workspace or project. Start a new turn." and the round-limit error from finding 16. A 429 with a long wait is also retried after at most five seconds.

**Consequence:** Delayed error messages, and extra requests to a server that has just asked for fewer.

**Fix:** Retry only known transport failures. When `Retry-After` is longer than the wait allowed, fail at once with the real time.

## 45 — [P3] "Not available in background mode" is this file's word for "failed"

**Location:** [backgroundAttachment.ts](app/utils/chat/useAi-internal/backgroundAttachment.ts#L143) lines 143-147.

```ts
? call.error || `Tool "${call.name}" is not available in background mode.`
```

**Consequence:** Any failed tool without its own message gets an invented cause, and the user goes looking for a setting that is not the problem.

**Fix:** Say "Tool failed without details", and use the background text only when the server reports that reason.

## 46 — [P3] A branch title nobody can type

**Location:** [ChatMessage.vue](app/components/chat/ChatMessage.vue#L1377) lines 1377 and 1393.

`branchTitle` is created empty, never set, and passed as an override.

**Consequence:** Dead state per message, and a suggestion of a feature that does not exist.

**Fix:** Delete it or add the field.

## 47 — [P3] Theme props for elements that never receive them

**Location:** [ChatContainer.vue](app/components/chat/ChatContainer.vue#L1911) lines 1911-1923.

`scrollContainerProps` and `messageListProps` are resolved and never used.

**Consequence:** Theme authors who target those elements get no effect and no warning.

**Fix:** Bind them or remove them, along with their documentation.

## 48 — [P3] An `if` with the same code on both sides

**Location:** [backgroundJobs.ts](app/utils/chat/useAi-internal/backgroundJobs.ts#L1348) lines 1348-1356.

```ts
if (initialStatus.status !== 'streaming') {
    tracker.active = true;
    await handleBackgroundStatus(tracker, initialStatus);
    return;
}

tracker.active = true;
await handleBackgroundStatus(tracker, initialStatus);
```

**Consequence:** Every reader stops to look for the difference. There isn't one.

**Fix:** Keep the last two lines.

## 49 — [P3] Exports with no imports

**Location:** [messages.ts](app/utils/chat/messages.ts#L227) lines 227 and 393; [useStreamAccumulator.ts](app/composables/chat/useStreamAccumulator.ts#L343) lines 343 and 362.

`mergeFileHashes`, `trimOrMessagesImages`, `useStreamAccumulator()` and the deprecated `UnifiedStreamingState` alias have no users in the app, shared or server code.

**Consequence:** More surface to maintain, documented as though it matters.

**Fix:** Delete them after checking the plugin packages.

## 50 — [P3] "Max 10 iterations", says the comment above the unlimited loop

**Location:** [foregroundStream.ts](app/utils/chat/useAi-internal/foregroundStream.ts#L290) line 290, [stream-handler.ts](server/utils/background-jobs/stream-handler.ts#L982) line 982.

The default is no limit, and the public documentation says so.

**Consequence:** Someone reasons about cost or safety from a cap that is not there.

**Fix:** Describe the configured limit and its unlimited default.

## 51 — [P3] The route header documents a different route

**Location:** [stream.post.ts](server/api/openrouter/stream.post.ts#L22) lines 22-32.

It promises an `x-or3-background` header and a 202 response. Neither exists anywhere else in the file. Background mode comes from the request body.

**Consequence:** Anyone integrating from the comment sends a header that does nothing.

**Fix:** Rewrite it from the code.

## 52 — [P3] Doc comments that wandered off from their functions

**Location:** [tool-registry.ts](app/utils/chat/tool-registry.ts#L173) lines 173-176; [stream-handler.ts](server/utils/background-jobs/stream-handler.ts#L315) lines 315-326; [backgroundJobs.ts](app/utils/chat/useAi-internal/backgroundJobs.ts#L558) lines 558-562 and 721-723; [useStreamAccumulator.ts](app/composables/chat/useStreamAccumulator.ts#L31).

The comment for starting a background job sits above the function that saves a snapshot. "Promise-based delay" sits above a function that returns a number. Argument validation is documented above the timeout wrapper. The stream accumulator has two module headers that disagree about how often it flushes.

**Consequence:** Editor tooltips confidently describe the wrong function.

**Fix:** Move or delete each one, and merge the two headers.

## 53 — [P3] One hundred lines of CSS, copied, and already out of step

**Location:** [ChatMessage.vue](app/components/chat/ChatMessage.vue#L1614) lines 1614-1714.

The narrow-screen block and the narrow-pane block are the same rules pasted twice, except that the second one lost every `.cm-version-arrow` rule.

**Consequence:** In a phone-width split pane on a desktop, the answer-version arrows miss the size and touch-area treatment that the neighbouring buttons get.

**Fix:** Share the rules through custom properties or a class set by pane width. At minimum, add the missing arrow rules.

## 54 — [P3] ReasoningAccordion, a small component with large ambitions

**Location:** [ReasoningAccordion.vue](app/components/chat/ReasoningAccordion.vue#L36) lines 36-51, 55 and 78.

- A `<div>` inside a `<pre>`, which is invalid HTML.
- `flex` and `grid` on the same element, with the animation depending on which one wins.
- An ID from `Math.random().toString(36).substr(2, 9)`, using a deprecated method where `useId()` exists.
- Code placed above the imports.

**Consequence:** An open animation that depends on stylesheet order, and an ID that differs between server and client rendering.

**Fix:** Use a `<div>` with preserved whitespace, keep only `grid`, and use `useId()`.

## 55 — [P3] The same button, computed twice

**Location:** [ChatSettingsPopover.vue](app/components/chat/ChatSettingsPopover.vue#L1249) lines 1249-1296.

`systemPromptsButtonProps` and `modelCatalogButtonProps` are 24 identical lines each, apart from one string.

**Consequence:** Two places to fix the next styling bug, so one will be missed.

**Fix:** A helper that takes the identifier.

## 56 — [P3] Everyone is American now

**Location:** [SystemPromptsModal.vue](app/components/chat/SystemPromptsModal.vue#L1042) line 1042.

```ts
return date.toLocaleDateString('en-US', options);
```

**Consequence:** Prompt dates ignore the user's locale, unlike the saved drafts page, which uses it.

**Fix:** Pass `undefined` as the locale.

## 57 — [P3] Edit one text part, overwrite them all

**Location:** [viewProjection.ts](app/utils/chat/useAi-internal/viewProjection.ts#L111) lines 111-114.

```ts
raw.content = raw.content.map((p) =>
    p.type === 'text' ? { ...p, text } : p
);
```

**Consequence:** A message with several text parts holds the full edited text once per part, in memory, until history reloads. The saved row is written elsewhere, so this does not damage stored data.

**Fix:** Put the text in the first text part and remove the others.

## 58 — [P3] Files that need their own table of contents

**Location:** line counts from the working tree.

| File | Lines |
|---|---|
| `app/components/chat/ChatInputDropper.vue` | 2,904 |
| `app/components/chat/ChatContainer.vue` | 2,696 |
| `app/components/chat/home/WorkspaceChatHomeEditor.vue` | 2,408 |
| `app/utils/chat/useAi-internal/backgroundJobs.ts` | 2,165 |
| `app/composables/chat/useAi.ts` | 1,894 |
| `server/utils/background-jobs/stream-handler.ts` | 1,848 |
| `app/components/chat/ChatSettingsPopover.vue` | 1,738 |
| `app/components/chat/ChatMessage.vue` | 1,715 |
| `server/api/jobs/[id]/stream.get.ts` | 1,237 |

**Consequence:** Findings 08, 18, 29, 30, 46 and 47 are what this looks like in practice: state nobody owns, guards that drift apart, and dead code nobody notices.

**Fix:** Split along ownership while fixing the bugs above, not in one heroic rewrite. Start by moving retry, continue, revision and compaction state into a single action controller, which also resolves 08 and 18.

---

## Suggested order

1. **01, 03, 44 and 11 together.** They are one broken story about limits.
2. **02 and 10 together.** Both lose the thinking setting.
3. **04, 05 and 07.** Small changes that stop duplicate actions, lost favourites and leaked internals.
4. **06, 08, 09, 13, 17, 19, 20 and 21.** Contained user-facing fixes.
5. **12**, before the next outage makes the case for it.
6. **14 and 15**, after measuring.
7. Delete the dead code in 29, 30 and 46 to 49 whenever one of those files is open anyway.
