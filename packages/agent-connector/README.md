# @or3/agent-connector

OR3 Agent Chat's local preview runs a foreground Node process on your computer. It serves an API on an IPv4 loopback port chosen on first launch and owns the local transcript, agent subprocesses and approvals. The UI lives in OR3 Chat. The connector never starts a public listener. Phone pairing is disabled pending independent transport review.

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
| `status` | Show host state, binding IDs and connection states without transcript contents. |
| `pause [binding-id]` | Stop one agent or pause the host. Pending decisions close. |
| `resume` | Clear the host pause. Reconnect offline agents individually. |
| `unlink [binding-id]` | Disconnect permanently and preserve readable history. |
| `stop-remote` | Disable remote access and invalidate existing enrollments, including when the browser is closed. |

Data defaults to `~/.or3/agent-connector`. Set `OR3_AGENT_DATA_DIR` consistently for all commands to use a different private directory. It must belong to the current user with mode 0700. A separate SQLite lock protects foreground ownership across process crashes and PID reuse. The local control socket and temporary redirect files use mode 0600. Launch secrets stay out of opener arguments.

SQLite stores encrypted transcript and Channel payloads. Some routing IDs, states and timestamps are visible. Protect the whole directory, including the local owner key and authority fence. A process with access to your account can access this data. A working directory does not sandbox an agent. Check the agent's file, network, command and billing permissions before connecting.

## Agent integrations

Enable Agent Chat before connecting or sending. The simulated agent runs in process, calls no model and accepts test messages including `[sim:unanswered_permission]`, `[sim:half_stream_disconnect]` and `[sim:duplicate_delivery]`. Hermes and Codex use the reviewed catalog and installed ACP executables. Detection and launch use trusted host settings. Browser requests cannot specify a program or environment.

### Versions and launch environment

Detection reads installed metadata without running the agent. For Hermes it follows the shell launcher and reads `baseVersion` from `install-stamp.json`, or `__version__` in older installs. It only reads regular files up to 256 KiB within `~/.hermes`, `~/.local` or the launcher directory after resolving symlinks. A known version outside the supported range blocks connection. An unreadable version or a newer, unreviewed version within range produces a compatibility warning and leaves the other prerequisite checks in place.

| Agent | Supported versions | Warning begins at |
| --- | --- | --- |
| Hermes | 0.19.0 or later (tested up to 1.0.8) | 1.0.9 |
| `@agentclientprotocol/codex-acp` adapter | 2.17.0 to below 3.0.0 | 2.17.1 |
| OpenClaw | 2026.7.1-2–2026.12.x (`<2027.0.0`), plugin load verified on 2026.12.18 | — |

ACP subprocesses inherit only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `TERM`, `TMPDIR`, `LC_*`, `XDG_*` and the matching agent's `HERMES_HOME` or `CODEX_HOME`. The connector removes relative paths and `node_modules/.bin` from `PATH`, selects the requested profile and sets `INITIAL_AGENT_MODE=read-only` for Codex. Provider API keys, `OR3_*`, `NODE_OPTIONS` and loader overrides are excluded. Configure credentials in the agent's own profile.

When an ACP prompt fails because the agent is signed out, the binding changes to needs sign-in. Before tool use, the connector recognizes sign-in messages in the error or a short streamed reply. After tool use, only an explicit ACP authentication error triggers sign-in, since a tool can receive a 401 from another service. Sign in on this computer, then reconnect to start a fresh agent process. If the agent streams a short preamble or sign-in notice before rejecting the prompt for authentication, the turn records `needs_auth` and the reviewed summary stays pending until the agent accepts a retry.

When a new session receives an authentication rejection before acceptance, the connector releases the empty session ID. Retrying in the same OR3 thread creates a new ACP session. Established sessions and uncertain deliveries retain their destinations.

### OpenClaw Channel

The published `@or3/openclaw` 0.1.0 lacks the OR3 Channel. Until a channel-enabled version is published, run these commands from the OR3 Chat source checkout root. If you use `plugins.allow`, add `or3-runs` to the existing list.

```sh
openclaw plugins install ./packages/openclaw-or3
openclaw plugins enable or3-runs
openclaw config set channels.or3.enabled true
openclaw gateway restart
```

Connect OpenClaw and start a new thread to send the first message. The connector saves a conversation ID on that thread and opens an isolated session before sending. No prior inbound message is required. Subsequent replies use the same conversation and reference the latest inbound event when available.

The runtime accepts a trusted `channelPeer(profileId, callbackOrigin)` returning an `OpenClawChannelPeer`. The CLI also discovers a bundled `createLocalChannelPeer` export from the Channel adapter when available. Without that integration the catalog reports a missing prerequisite. The Channel bridge probes isolation, assigns the journal binding ID and uses a separate loopback listener for authenticated plugin callbacks. Browser origins are refused there.

`SqliteChannelPersistencePort` commits an inbound event, transcript, optional matching turn completion and pending notice together before acknowledgment. The plugin and adapter parser must preserve the optional `replyToRequestId` on a response. An unrelated briefing never completes a turn. The Channel credential's `authorizationGeneration` only governs credential rotation. Optional `notifyChannel` receives content-free notices and must tolerate retries. Without a notification sink the durable pending records remain available via `listPendingNotifications()` and `markNotified(bindingId, eventId)`. The local browser receives committed events and unread counts independently.

## Browser API

All routes below are under `/api`. Exchange the launch fragment with `POST /local/session/exchange` and JSON `{nonce, publicKey?}` after removing it from the address bar. This sets the HttpOnly `or3_local_<port>` cookie and returns `{sessionSecret, csrfToken, expiresAt}`. Keep both secrets in tab memory for up to eight hours. Send the cookie and both `X-OR3-Session` and `X-OR3-CSRF` headers on every authenticated API request, including reads. The Host must match the connector. The local OR3 development origin `http://127.0.0.1:3000` is the only allowed cross-origin client. Same-origin browser GETs that omit Origin must carry same-origin Fetch Metadata. `GET /local/session` only returns the expiry. If the browser link is lost, run `open`.

The local OR3 app enrolls a P-256 public key (base64 DER SPKI) during the single-use exchange. The non-exportable private key stays in browser-local IndexedDB, scoped to the user and workspace alongside the port. The HttpOnly cookie contains an authenticated, encrypted browser enrollment valid for up to 30 days, bound to this host, owner, workspace and both origins. A cookie alone cannot create a tab session.

For a new tab or restart, `POST /local/session/challenge` returns a single-use 30-second challenge. Sign its UTF-8 bytes with Web Crypto ECDSA and SHA-256. Send `{challenge, signature}` (base64 IEEE P1363 signature) to `POST /local/session/resume` with the cookie from the local OR3 origin. The response contains fresh tab credentials. Sessions created without a browser key still require a new launch after restart. Automatic recovery only retries reads and event subscriptions. It never resubmits messages or decisions. Session changes clear in-memory credentials. Workspace switches and personal opt-out retain the scoped browser key for later use. The client matches pending sends by `idempotencyKey` and respects `lastConfirmedSeq` when merging history with live updates. A failed `turn.state` event includes the same safe `errorMessage` as the stored turn.

| Request | Body or result |
| --- | --- |
| `GET /state` | Host, toggles, catalog, active bindings and threads, read-only pastBindings and pastThreads, needsYou, devices and lastEventId. |
| `PATCH /host/toggles` | `{userEnabled: true}` opts in. Disabling fences work. |
| `POST /catalog/detect` | Refresh the local catalog. Cards include `installedVersion` when known and `versionWarning` when compatibility is unverified. |
| `POST /bindings` | `{agentKey, profileId?}` selects one reviewed profile. |
| `PATCH /bindings/:id` | `{displayName}` renames a linked agent locally across its threads. Names are trimmed and limited to 60 characters. |
| `POST /bindings/:id/pause`, `/resume`, `/reconnect` | Pause or resume a binding, or reconnect an offline agent after restart. |
| `DELETE /bindings/:id` | Unlink and move conversations to history. |
| `POST /threads` | `{bindingId, title?}` creates an `or3-agent-<uuid>` thread. |
| `GET /threads/:id/messages` | Journal cursor `lastEventId`, thread (including its automatic title and optional last reported `usage`), messages, turns (including the latest `plan` per request), approvals and `activity` (latest `tool.activity` event per request and tool call, in first-seen order). Interrupted partial replies carry `incomplete: true`. Append `?preview=1` to return only `{preview}` with up to 160 characters of the latest message without marking it read. |
| `GET /threads/:id/media/:mediaId` | Returns `{dataBase64}` for an authenticated, thread-scoped media reference. Message events carry only `media` descriptors (id, name, mimeType and sizeBytes). ACP replies accept up to 16 embedded files totaling 10 MB. Older Codex generations can be restored from matching session and tool IDs in the profile’s generated images folder. |
| `PATCH /threads/:id` | `{markRead?, muted?, viewed?}`. Refresh viewed while visible every 30 seconds and clear on hide. The view expires after 45 seconds. |
| `POST /threads/:id/models` | `{hostGeneration, bindingGeneration, modelId?, effortId?, permissionId?, confirmed?}` opens or resumes an idle ACP session. Returns `models`, `currentModelId?`, `effort?`, `commands`, `permission?` and `canFork`. Select at most one advertised ID per request. Permission changes require `confirmed: true`. Refresh the choices after each change. This sends no prompt. |
| `POST /threads/:id/fork` | `{hostGeneration, bindingGeneration}` returns `{thread}` for an independent native ACP branch of an idle conversation. The local transcript and re-encrypted attachments are copied. No prompts are replayed and pending approvals, delivery receipts and permission grants are excluded. The original stays open. |
| `POST /threads/:id/messages` | `{text, attachments?, idempotencyKey, hostGeneration, bindingGeneration}`. Use the current binding generations. Each attachment carries `{name, mimeType, dataBase64}` in a negotiated format, up to 16 files and 5 MB combined. The journal encrypts uploads and generated files separately from transcript events on the connector computer. Text files added in Chat are included in the message text. |
| `POST /threads/:id/turns/:requestId/check`, `/acknowledge`, `/cancel` | Read the receipt, acknowledge uncertainty without sending, or request cancellation. |
| `POST /threads/:id/fresh-session` | `{summaryText?}` archives the old thread, returns a linked one and sends no prompt. Only user-reviewed text is carried into its new session. |
| `POST /approvals/:id/resolve` | `{optionId, action, target, hostGeneration, bindingGeneration}` copied from the displayed card. |
| `GET /search?q=...` | Local transcript search. |
| `POST /remote/stop-all`, `DELETE /devices/:id` | Invalidate all enrollments or revoke one key. Invitation creation, claim and approval return 503. |

ACP command discovery returns `{name, description, hint?}` entries. Send the selected command as ordinary text prefixed with `/`. The list excludes permission shortcuts, Codex prompt skills and the concurrent Hermes commands `/steer` and `/queue`. Codex ACP v1 omits command discovery on forks, so a branch uses its parent's list until it gets its own update.

The permission picker uses `{current, options: [{id, label, description?}]}` from the current session. It changes Codex's `mode` or Hermes's `edit_approval_policy` only after confirmation. The connector never sets a new launch default. Forks reset to Codex read-only or Hermes ask when these controls are exposed.

A `tool.activity` with `toolName: "subagent"` represents delegated work. Codex child tools include `parentToolCallId` and a `subagent` descriptor with its local ID, name and optional parent ID. The connector forwards activity only during an active parent turn. Child replies stay separate and child permission requests are declined. Hermes reports the overall `delegate_task` operation as `toolName: "delegation"`. Completing the dispatch does not establish whether each child finished.

ACP `session.info` events carry changes to `commands`, `permissionId`, conversation title or context usage (`used` and `size` in tokens). `plan.update` replaces the entire task list for its request. The local journal encrypts these with the thread and turn. For Codex, the reviewed launch sets a fixed session override (`tools.update_plan.enabled=true`) through `CODEX_CONFIG` so the model can send native ACP plans. It ignores inherited `CODEX_CONFIG` and starts in read-only mode. Chat displays only structured plan events as live checklists.

Stream `GET /events` with authenticated fetch and `Last-Event-ID`, or obtain a single-use 15-second ticket with authenticated `POST /events/ticket` and optional `{lastEventId}`. Pass only that ticket to `EventSource('/api/events?ticket=…')` with the cookie. Close the source on error and obtain a new ticket with the last processed sequence. A `reset` event means reload state and history because more than 512 events accumulated. Heartbeats arrive every 20 seconds. Slow readers may be disconnected.

An HTTP send receipt is provisional. Use events or read history for the final state. A confirmed pre-dispatch failure preserves the user's text for a reviewed retry with a new key. On restart, stored prompts become failed with `not_sent`. Interrupted dispatches become `uncertain` and block more sends until checked or acknowledged. Acknowledgment records `acknowledged` without claiming success. A failed session resume sets `session_resume_failed` on the turn and thread. No recovery path resends a prompt automatically. API errors use safe `{code, message}` values.

## Development

Use `npm run typecheck`, `npm run build`, `npm run test:core` and `npm run test:runtime` for the host. Separate suites are `test:acp` and `test:channel`. `npm test` runs all four. Tests use isolated temporary directories and require permission to bind loopback and local sockets. After building, `npm run test:pack` runs `npm pack --dry-run`, extracts a real tarball into a temporary directory and checks the CLI, ESM exports, catalog and declarations.

Embedders should claim the foreground lock and call `server.start({recoverBindings: true})` to reconcile interrupted work and restore previously connected bindings. For manual recovery, call `store.reconcileOnRestart()` once before `server.start()` instead. Pass the same store to `new ConnectorRuntime({store})` and `new LoopbackConnectorServer({store, runtime})`. Close the server before closing the store. Never expose the test-only pairing flag to production configuration.
