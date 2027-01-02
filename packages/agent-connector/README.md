# @or3/agent-connector

The managed Mac server can load `dist/remote/workspace-host.js` from the app bundle for optional workspace access. It supplies its own Keychain-derived key and a dedicated directory outside the server backup. Its device records, transport identity, lease and workspace dispatch are separate from the agent connector. The connector CLI never starts a workspace host. Pairing requires a successful local state write. When a custom address is active, the host refreshes the lease before generating an invitation.

OR3 Agent Chat's local preview runs a foreground Node process on your computer. It serves an API on an IPv4 loopback port chosen on first launch and owns the local transcript, agent subprocesses and approvals. The UI lives in OR3 Chat. The connector never starts a public listener. Linked devices reach it through a relay, only after a person allows them at this computer. See [the security design](../agent-link/SECURITY-DESIGN.md).

## Agent appearance

The host advertises `birdPresetIds` and `birdIds` on `GET /api/state`. The host-only `PATCH /api/bindings/:id` accepts either a rename or a bird choice. Send `{"bird":{"kind":"preset","id":"pip"}}` for a preset. The `base` and `auto` choices omit the ID and restore the provider bird or agent photo, respectively. All three keep the previous hatch.

When the host advertises `canHatch`, the picker runs Bird Studio locally. Keep sends a `hatched` choice with a `custom-<uuid>` ID and `art` containing a versioned JSON recipe string and a two-frame portrait. A second PATCH sends `birdAnimation` with the same ID and a 41-frame `poses` strip. Both images are WebP or PNG data URLs with 96 × 96 frames. The connector rejects animation updates for replaced hatches. Omit `art` to restore the last saved custom bird. Bundled IDs remain valid for older hatches.

The connector encrypts the selection, recipe and artwork on the host. GET `/api/bindings/:id/birds/:birdId/:part` returns the requested portrait or poses. Linked devices can read only the active artwork of a shared agent. For the active custom hatch, a portrait response can also contain `birdAppearance`. This optional object contains only approved colors, shapes, proportions and other visual settings for local 3D rendering. The connector derives it at read time from existing encrypted hatches and excludes names, free text, URLs and recipe metadata. Clients can always fall back to `birdImage`.

After an interruption the host can fetch the saved recipe at `GET /api/bindings/:id/pending-hatch/:birdId` and finish the animation when the bird is visible. Completed hatches return only `{ "animated": true }`. Linked devices cannot request recipes. Hatching never invokes the agent.

## Run locally

Use Node 24 or newer on macOS or Linux. First start the trusted OR3 development app from the workspace root with `bun run dev --host 127.0.0.1 --port 3000`. Then run these commands from the connector directory.

```sh
npm run build
node dist/cli.js start
```

The installed command is `or3-agent-connector`. A private launch file opens OR3 Chat with a single-use fragment. Only link a trusted development app and plugins. Scripts in the local app share the browser session. Keep the terminal running. Closing a browser window leaves the connector and any work running. Ctrl+C stops the foreground process.

| Command | Effect |
| --- | --- |
| `start [--port NUMBER]` | Reuse the saved loopback port or reopen the running connector. If the saved port is busy, the connector selects a free port. An explicit port replaces the saved port only when available. Changing ports requires a fresh browser link. |
| `open` | Request another single-use browser launch from the running process. |
| `start --print-url`, `open --print-url` | Print a two-minute launch URL to a private terminal. Anyone with this URL can exchange it once. |
| `status` | Show whether the connector is running, host state, binding IDs and connection states without transcript contents. |
| `pause [binding-id]` | Stop one agent or pause the host. Pending decisions close. |
| `resume` | Clear the host pause. Reconnect offline agents individually. |
| `unlink [binding-id]` | Disconnect permanently and preserve readable history. |
| `folder PATH\|default [binding-id]` | Set the working folder for an ACP agent's new conversations, for computers without a folder dialog. |
| `allow` | Answer the question a new device is waiting on. Type the six numbers that device shows. Only needed without the Mac app. |
| `stop-remote` | Switch access from linked devices off and remove them all, including when the browser is closed. |

Data defaults to `~/.or3/agent-connector`. Linking other devices needs a relay: set `OR3_AGENT_RELAY_URL` to its address. The value `development` uses iroh's free public relays, for made-up data only. Without it, linking is not offered. The Mac app gets the address from its server. Set `OR3_AGENT_DATA_DIR` consistently for all commands to use a different private directory. It must belong to the current user with mode 0700. A separate SQLite lock protects foreground ownership across process crashes and PID reuse. The local control socket and temporary redirect files use mode 0600. Launch secrets stay out of opener arguments.

SQLite stores encrypted transcript and Channel payloads. Some routing IDs, states and timestamps are visible. Protect the whole directory, including the local owner key and authority fence. A process with access to your account can access this data. A working directory does not sandbox an agent. Check the agent's file, network, command and billing permissions before connecting.

## Working folders

Each ACP conversation has its own folder. The default is `~/.or3/agent-workspace`. The owner can pick another before the session starts, through a native dialog on this computer (`osascript` on macOS, `zenity` or `kdialog` on Linux) or the `folder` command. The picker applies to one chat unless the owner chooses **Use for new chats with this agent**. The terminal command sets the default for future chats. The connector resolves the canonical path and refuses the filesystem root, the home directory, any parent of it and `~/.or3` outside the default folder. It checks again on every open and resume, and stops if the folder has moved or changed. Forks keep their parent's folder. A folder choice never changes the permission mode.

## Agent integrations

The Mac installer offers **Update plugin** for older copies of `@or3/openclaw` in the default profile. An update keeps existing bindings, backs up settings, verifies the installed version and checks that the plugin loads. Linked checkouts are excluded.

On Mac, startup retries offline connections in the background. **Reconnect** joins a retry already in progress. Hermes and Codex start their ACP processes on demand. For OpenClaw, the connector can start one loopback gateway per local profile with the OR3 channel enabled. It leaves remote gateways and existing listeners alone and stops only processes it started. Paused bindings stay paused.

On Mac, a connected binding can advertise `canOpenApp`. `POST /api/bindings/:binding/open-app` takes the current host and binding generations. The Mac chooses the app or local dashboard and returns only `{ "opened": true }`. A linked device must be unlocked, sign the request and have access to that binding. Only a local user can start the Hermes CLI dashboard. Hermes opens the browser itself. OR3 stops dashboards it started on exit and leaves existing ones running.

Enable Agent Chat before connecting or sending. The simulated agent runs in process, calls no model and accepts test messages including `[sim:unanswered_permission]`, `[sim:half_stream_disconnect]` and `[sim:duplicate_delivery]`. Hermes and Codex use the reviewed catalog and installed ACP executables. Detection and launch use trusted host settings. Browser requests cannot specify a program or environment.

### Versions and launch environment

Detection reads installed metadata without running the agent. For Hermes it follows the shell launcher and reads `baseVersion` from `install-stamp.json`, or `__version__` in older installs. It only reads regular files up to 256 KiB within `~/.hermes`, `~/.local` or the launcher directory after resolving symlinks. A known version outside the supported range blocks connection. An unreadable version or a newer, unreviewed version within range produces a compatibility warning and leaves the other prerequisite checks in place.

| Agent | Supported versions | Warning begins at |
| --- | --- | --- |
| Hermes | 0.19.0 or later (tested up to 1.1.0) | 1.1.1 |
| `@agentclientprotocol/codex-acp` adapter | 2.17.0 to below 3.0.0 | 2.17.1 |
| OpenClaw | 2026.7.1-2–2026.12.x (`<2027.0.0`), plugin load verified on 2026.12.18 | — |

ACP subprocesses inherit only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `TERM`, `TMPDIR`, `LC_*`, `XDG_*` and the matching agent's `HERMES_HOME` or `CODEX_HOME`. The connector removes relative paths and `node_modules/.bin` from `PATH`, selects the requested profile and sets `INITIAL_AGENT_MODE=read-only` for Codex. Provider API keys, `OR3_*`, `NODE_OPTIONS` and loader overrides are excluded. Configure credentials in the agent's own profile.

Each Hermes profile runs in its own ACP process. The connector reads an optional single-line `display_name` from the profile's regular `profile.yaml` file (up to 16 KiB). Both launch and the Mac app's browser sign-in pass `-p` with the chosen profile, including `default`. Without the installer the card shows the terminal command for that profile.

When an ACP prompt fails because the agent is signed out, the binding changes to needs sign-in. Before tool use, the connector recognizes sign-in messages in the error or a short streamed reply. After tool use, only an explicit ACP authentication error triggers sign-in, since a tool can receive a 401 from another service. `POST /sign-in` runs Codex's own advertised ChatGPT sign-in through ACP `authenticate` and reconnects. API key methods are never used. If the agent streams a short preamble or sign-in notice before rejecting the prompt for authentication, the turn records `needs_auth` and the reviewed summary stays pending until the agent accepts a retry.

When a new session receives an authentication rejection before acceptance, the connector releases the empty session ID. Retrying in the same OR3 thread creates a new ACP session. Established sessions and uncertain deliveries retain their destinations.

### OpenClaw Channel

In OR3 for Mac, choose **Install**. OR3 adds the bundled channel automatically. On supported Apple silicon Macs before macOS 26.2, a fresh install uses a private OpenClaw runtime. OR3 starts its loopback gateway on demand and opens provider setup in your default browser, which gets local administrator access to OpenClaw. OR3 waits for the channel to respond and checks for an available configured model, including a default selected during sign-in. It retries during gateway reloads and leaves other profiles alone. The commands below are for manual installations.

The published `@or3/openclaw` 0.1.0 lacks the OR3 Channel. Until a channel-enabled version is published, run these commands from the OR3 Chat source checkout root. If you use `plugins.allow`, add `or3-runs` to the existing list.

```sh
openclaw plugins install ./packages/openclaw-or3
openclaw plugins enable or3-runs
openclaw config set channels.or3.enabled true
openclaw gateway restart
```

The connector asks each ready profile's running OR3 plugin for its agents through the owner-only loopback peer file. An older plugin or an invalid answer leaves the original profile card. A gateway that is stopped or takes over a second keeps the agents it last listed, and connected agents always keep their cards. State reads wait at most 50 ms for discovery. Reads and connects reuse a request for five seconds. An explicit rescan starts a new request.

The primary agent keeps its existing profile ID, such as `default`. Other agents use IDs such as `default/research`. Each binding has its own credential, chats, pause and disconnect controls, and device sharing. A linked device sees the shared agent's name and picture without the local profile ID. The Mac installer can offer an update for an older copied OR3 channel, including the single-agent build with the same package version.

Connect OpenClaw and start a new thread to send the first message. The connector saves a conversation ID on that thread and opens an isolated session before sending. No prior inbound message is required. Subsequent replies use the same conversation and reference the latest inbound event when available.

The connector negotiates features on every connection, including reconnects. Older plugins keep their existing text and briefing support. With a compatible plugin, you can follow a live preview, thinking, tool activity and context usage. The final answer replaces the preview. **Stop** keeps the partial answer when OpenClaw confirms cancellation. If delivery is uncertain, **Check result** asks for the receipt without sending the message again. After a connector restart, accepted requests resume from the last committed event in the same authorized chat.

Use the model and thinking pickers or the `/` menu for choices OpenClaw offers for this chat. The plugin checks commands against its permitted list. Ordinary prose can mention commands. Answer questions on their cards with choices or your own words, or choose **Skip**. Only the permission card can approve an action.

Each message can carry up to 16 files totaling 5 MB, with or without text. Uploads support PNG, JPEG, GIF, WebP, plain text, Markdown, CSV, JSON and PDF. Other incoming file types are available as downloads. File bytes stay in encrypted storage on the connector computer. Reusing a request ID with different files is a conflict.

The runtime accepts a trusted `channelPeer(profileId, callbackOrigin, options)` returning an `OpenClawChannelPeer`. The first argument names the profile directory. Only secondary agents need `options.agentId`. The connector checks the identity reported by `describe` before enrollment and again on reconnect. The CLI uses the bundled `createLocalChannelPeer`. The Channel bridge probes isolation, assigns the journal binding ID and uses a separate loopback listener for authenticated plugin callbacks. Browser origins are refused there.

`SqliteChannelPersistencePort` commits an inbound event, transcript, optional matching turn completion and pending notice together before acknowledgment. The plugin and adapter parser must preserve the optional `replyToRequestId` on a response. An unrelated briefing never completes a turn. The Channel credential's `authorizationGeneration` only governs credential rotation. Optional `notifyChannel` receives content-free notices and must tolerate retries. Without a notification sink the durable pending records remain available via `listPendingNotifications()` and `markNotified(bindingId, eventId)`. The local browser receives committed events and unread counts independently.

## Browser API

All routes below are under `/api`. Exchange the launch fragment with `POST /local/session/exchange` and JSON `{nonce, publicKey?}` after removing it from the address bar. This sets an HttpOnly `or3_local_<port>_<key fingerprint>` cookie per browser key (or `or3_local_<port>` without a key) and returns `{sessionSecret, csrfToken, expiresAt}`. Keep both secrets in tab memory for up to eight hours. Send the cookie and both `X-OR3-Session` and `X-OR3-CSRF` headers on every authenticated API request, including reads. The Host must match the connector. The local OR3 development origin `http://127.0.0.1:3000` is the only allowed cross-origin client. Same-origin browser GETs that omit Origin must carry same-origin Fetch Metadata. `GET /local/session` only returns the expiry. If the browser link is lost, run `open`.

The local OR3 app enrolls a P-256 public key (base64 DER SPKI) during the single-use exchange. The non-exportable private key stays in browser-local IndexedDB, scoped to the user and workspace alongside the port. The HttpOnly cookie contains an authenticated, encrypted browser enrollment valid for up to 30 days, bound to this host, owner, workspace and both origins. A cookie alone cannot create a tab session.

For a new tab or restart, `POST /local/session/challenge` with `{publicKey}` selects the enrollment and returns a single-use 30-second challenge. Sign its UTF-8 bytes with Web Crypto ECDSA and SHA-256. Send `{publicKey, challenge, signature}` (base64 IEEE P1363 signature) to `POST /local/session/resume` with the cookie from the local OR3 origin. The response contains fresh tab credentials. Sessions created without a browser key still require a new launch after restart. Automatic recovery only retries reads and event subscriptions. It never resubmits messages or decisions. Session changes clear in-memory credentials. Workspace switches and personal opt-out retain the scoped browser key for later use. Multiple links can coexist. The original unsuffixed enrollment can still resume. Confirmed OR3 logout clears saved browser keys. The client matches pending sends by `idempotencyKey` and respects `lastConfirmedSeq` when merging history with live updates. A failed `turn.state` event includes the same safe `errorMessage` as the stored turn.

`src/server/agent-api.ts` answers every route below, whoever asks: this browser, the Mac app's window or a linked device. `src/server/loopback-server.ts` only adds HTTP, cookies and sessions. Each route needs an entry in `packages/agent-link/src/contract/actions.ts` that says who may use it. A route without one is refused.

| Request | Body or result |
| --- | --- |
| `GET /state` | Host, toggles, catalog, active bindings and threads, read-only pastBindings and pastThreads, needsYou, devices and lastEventId. |
| `PATCH /host/toggles` | `{userEnabled: true}` opts in. Disabling fences work. |
| `POST /catalog/detect` | Refresh the local catalog. Cards can include an `agentName` and a small PNG, JPEG or WebP data URL as `avatar`. They include `installedVersion` when known and `versionWarning` when compatibility is unverified. |
| `POST /bindings` | `{agentKey, profileId?}` selects one agent using its catalog profile ID. |
| `PATCH /bindings/:id` | `{displayName}` renames a linked agent locally across its threads. Names are trimmed and limited to 60 characters. |
| `POST /bindings/:id/pause`, `/resume`, `/reconnect` | Pause or resume a binding, or reconnect an offline agent after restart. |
| `DELETE /bindings/:id` | Unlink and move conversations to history. |
| `POST /threads` | `{bindingId, title?}` creates an `or3-agent-<uuid>` thread. |
| `GET /threads/:id/messages` | Journal cursor `lastEventId`, thread (including its automatic title and optional last reported `usage`), messages, turns (including the latest `plan` per request), approvals, the `queue` of `{id, text, state, fileNames, editId?}` with its `queueRevision`, `reasoning` per request, `partials` (unfinished replies with `requestId`, `timestamp` and `text` through the journal cursor) and `activity` (latest `tool.activity` event per request and tool call, in first-seen order). Interrupted partial replies carry `incomplete: true`. Append `?preview=1` to return only `{preview}` with up to 160 characters of the latest message without marking it read. |
| `GET /threads/:id/media/:mediaId` | Returns `{dataBase64}` for an authenticated, thread-scoped media reference. Message events carry only `media` descriptors (id, name, mimeType and sizeBytes). ACP replies accept up to 16 embedded files totaling 10 MB. Send an embedded resource in an agent message chunk or completed tool content, for example `{"type":"resource","resource":{"uri":"file:///report.csv","mimeType":"text/csv","text":"name,count"}}`. Use `blob` with standard padded base64 instead of `text` for binary files. The connector takes a safe filename from the resource name, MIME parameter or URI basename. It never reads the referenced path or follows a URL. Supported images, audio and video have inline previews. ZIPs and other formats download directly. Older Codex generations can be restored from matching session and tool IDs in the profile’s generated images folder. |
| `PATCH /threads/:id` | `{markRead?, muted?, viewed?}`. Chat sends `markRead` only for visible panes in the foreground tab. Legacy `viewed` leases expire after 45 seconds. |
| `PATCH /threads/:id` | `{title}` (1 to 120 characters) sets an owner title that later agent titles do not replace. It is sent to the agent only when the agent advertises `title`. |
| `DELETE /threads/:id` | `{hostGeneration, bindingGeneration, deleteAgentCopy?}` cancels a running turn, then erases the thread with its messages, events, media, approvals and turns. Returns 409 `agent_still_running` when the stop cannot be confirmed. `deleteAgentCopy` needs an agent that advertises `delete`. If the agent refuses, the local copy is kept too. |
| `POST /threads/:id/folder` | `{choice, hostGeneration, bindingGeneration, infoSeq?}` returns `{thread, binding?}`. `once` opens the host picker for this chat. Legacy `choose` also remembers it. `default` resets the folder. `remember` and `forget` require the current `infoSeq`. The browser never supplies a path. Only allowed before the agent session starts. |
| `POST /threads/:id/queue` | Takes the same body as a message send, for a message written while the agent works. Only an explicit `steer: true` can join a running turn when supported. Otherwise the connector stores it encrypted and sends it when the turn ends, with or without an open browser. Returns `{outcome: "sent" \| "queued", message?, queue, queueRevision}`. Repeating an `idempotencyKey` never sends twice. |
| `POST /threads/:id/queue/:messageId/edit` | Supply both generations with `{phase: "begin", original}`, then `{phase: "save", editId, text}` or `{phase: "cancel", editId}`. The returned queue includes the active edit ID, including on reload. The row keeps its files, position and state, blocks automatic delivery at its position until the edit ends, and respects Stop. |
| `POST /threads/:id/queue/:messageId/restore` | Undo with the original message body, matching idempotency key and optional `before` sibling ID. Restores as held (or unsure for `unsure: true`) without dispatch. |
| `POST /threads/:id/queue/:messageId/send` | `{hostGeneration, bindingGeneration}` sends a held message now, or next while the agent works. |
| `DELETE /threads/:id/queue/:messageId` | Takes a message out and returns `{message: {text, attachments}, queue, queueRevision}`. |
| `POST /sign-in` | `{agentKey, profileId}` runs the agent's own advertised sign-in. The request stays open for up to 10 minutes, and aborting it cancels. No credentials pass through the connector. |
| `POST /threads/:id/models` | `{hostGeneration, bindingGeneration, modelId?, effortId?}` reads or changes an idle conversation. A channel with model selection returns models, effort and commands. Reading a new channel chat leaves its destination unset. ACP opens or resumes its session and returns `models`, `currentModelId?`, `effort?`, `commands`, `permission?` and `canFork`. Select at most one advertised ID per request. Refresh the choices after each change. This sends no prompt. |
| `POST /threads/:id/permission` | `{hostGeneration, bindingGeneration, permissionId, confirmed: true}` changes what the agent may do without asking, and returns the same as `/models`. Only ACP accepts it, and never from a linked device. `/models` still takes `permissionId` from older clients under the same rules. |
| `GET /threads/:id/sends/:idempotencyKey` | `{outcome: "sent" \| "queued" \| "none"}` with the turn, message or queue, for a send whose answer was lost. It never sends. |
| `POST /threads/:id/fork` | `{hostGeneration, bindingGeneration}` returns `{thread}` for an independent native ACP branch of an idle conversation. The local transcript and re-encrypted attachments are copied. No prompts are replayed and pending approvals, delivery receipts and permission grants are excluded. The original stays open. |
| `POST /threads/:id/messages` | `{text, attachments?, idempotencyKey, hostGeneration, bindingGeneration}`. Use the current binding generations. Each attachment carries `{name, mimeType, dataBase64}` in a negotiated format, up to 16 files and 5 MB combined. The journal encrypts uploads and generated files separately from transcript events on the connector computer. A supported attachment can be sent with empty text. Returns `{turn, duplicate}`. While a reply runs it answers like `/queue`. |
| `POST /threads/:id/turns/:requestId/check`, `/acknowledge`, `/cancel` | Read the receipt, acknowledge uncertainty without sending, or request cancellation. Stop during ACP session opening prevents prompt dispatch. An unconfirmed stop returns 409 `agent_still_running`. Before the send receipt arrives, `/cancel` also accepts the original idempotency key within this thread. A queued match is held and returns `{outcome: "queued", queue, queueRevision}`. A late Stop only follows a completed reply into its immediate, automatically started follow-up. |
| `POST /threads/:id/fresh-session` | `{summaryText?}` keeps the old thread listed, returns a linked one and sends no prompt. Only user-reviewed text is carried into its new session. Chat offers **Start a new chat** after `session_resume_failed` and supplies no earlier text. |
| `POST /approvals/:id/resolve` | `{optionId, action, target, hostGeneration, bindingGeneration}` copied from the displayed card. Form questions also take `answers`, checked against the agent's fields. A 422 `invalid_answer` leaves the card pending. For a `detached` question use the binding's current generations. Its answer goes through the queue as an ordinary message. |
| `GET /search?q=...` | Local transcript search. Linked devices search only shared agents before applying the result limit. `partial` indicates that results may be incomplete. |
| `POST /remote/stop-all`, `DELETE /devices/:id` | Remove every linked device or one. Live connections end at once. The old invitation routes return 503. |

ACP command discovery returns `{name, description, hint?}` entries. Send the selected command as ordinary text prefixed with `/`. Text that joins a running turn uses the ACP steering extension. Slash commands always wait for their own turn. The list excludes permission shortcuts, Codex prompt skills and the concurrent Hermes commands `/steer` and `/queue`. Codex ACP v1 omits command discovery on forks, so a branch uses its parent's list until it gets its own update.

The permission picker uses `{current, options: [{id, label, description?}]}` from the current session. It changes Codex's `mode` or Hermes's `edit_approval_policy` only after confirmation. The connector never sets a new launch default. Forks reset to Codex read-only or Hermes ask when these controls are exposed.

The connector redacts tool titles and kinds before publishing activity. A `tool.activity` with `toolName: "subagent"` represents delegated work. Codex child tools include `parentToolCallId` and a `subagent` descriptor with its local ID, name and optional parent ID. The connector forwards activity only during an active parent turn. Child replies stay separate and child permission requests are declined. Hermes reports the overall `delegate_task` operation as `toolName: "delegation"`. Completing the dispatch does not establish whether each child finished.

The connector advertises ACP form elicitation (`elicitation: {form: {}}`) and declines URL mode. Forms expire after 24 hours, or sooner if the agent says so, and close when the agent withdraws them or the turn ends. Answers never grant permission. A text field with `noteFor` lets the user write an answer below that question’s choices. The practice agent’s `[sim:ordinary_question]` exercises both paths. Choice-only requests accept just the options the agent supplied.

Codex also asks questions without waiting (`_meta.codex.delivery: "async"`). The connector stores these as `detached` questions for up to seven days and closes the ACP request with an error, because Codex reports any other reply, even a cancel, as the user's words. They outlive the turn and a restart. Stopping the turn withdraws them.

A queued message is `sending`, `waiting`, `held` or `unsure`. `sending` is on its way to the agent. A follow-up the agent refuses waits for the end of the turn. A queued message whose turn was never dispatched returns to the front as `held`, under a new ID. Stop, a failure, an uncertain result, a restart or a pause turns `waiting` into `held`, which needs the owner. `unsure` may already have reached the agent and is never sent again automatically.

ACP `reasoning.delta` events carry redacted `agent_thought_chunk` text, stored encrypted and limited to 64,000 characters per turn. A `thread-deleted` stream event tells other tabs to drop a conversation.

ACP `session.info` events carry changes to `commands`, `permissionId`, conversation title or context usage (`used` and `size` in tokens). `plan.update` replaces the entire task list for its request. The local journal encrypts these with the thread and turn. For Codex, the reviewed launch sets a fixed session override (`tools.update_plan.enabled=true`) through `CODEX_CONFIG` so the model can send native ACP plans. It ignores inherited `CODEX_CONFIG` and starts in read-only mode. Chat displays only structured plan events as live checklists.

Stream `GET /events` with authenticated fetch and `Last-Event-ID`, or obtain a single-use 15-second ticket with authenticated `POST /events/ticket` and optional `{lastEventId}`. Pass only that ticket to `EventSource('/api/events?ticket=…')` with the cookie. Close the source on error and obtain a new ticket with the last processed sequence. A content-free `reset` event requests a state and history refresh after binding or thread changes or a replay gap. Chat coalesces bursts of refreshes. Heartbeats arrive every 20 seconds. A reader that falls too far behind gets a `reset` in place of what it missed. A content-free `changed` event says that installs, linking or linked devices moved on.

An HTTP send receipt is provisional. Use events or read history for the final state. A confirmed pre-dispatch failure preserves the user's text for a reviewed retry with a new key. On restart, stored prompts become failed with `not_sent`. Interrupted dispatches become `uncertain` and block more sends until checked or acknowledged. Acknowledgment records `acknowledged` without claiming success. A failed session resume sets `session_resume_failed` on the turn and thread. No recovery path resends a prompt automatically. API errors use safe `{code, message}` values.

## Development

Use `npm run typecheck`, `npm run build`, `npm run test:core` and `npm run test:runtime` for the host. Separate suites are `test:acp` and `test:channel`. `npm test` runs all four. Tests use isolated temporary directories and require permission to bind loopback and local sockets. After building, `npm run test:pack` runs `npm pack --dry-run`, extracts a real tarball into a temporary directory and checks the CLI, ESM exports, catalog and declarations.

`npm run build` also compiles `packages/agent-link` into `dist/agent-link`, so the published package stands alone. `npm run bundle -- <new folder>` makes a folder that runs with nothing but Node, dependencies included, for the system it runs on. `@number0/iroh` is optional and loaded only when linking is on: without its library for this system, everything local still works. Dependencies are pinned in `npm-shrinkwrap.json`.

Embedders should claim the foreground lock and call `server.start({recoverBindings: true})` to reconcile interrupted work and restore previously connected bindings. For manual recovery, call `store.reconcileOnRestart()` once before `server.start()` instead. Pass the same store to `new ConnectorRuntime({store})` and `new LoopbackConnectorServer({store, runtime})`. Close the server before closing the store. Never expose the test-only pairing flag to production configuration.
