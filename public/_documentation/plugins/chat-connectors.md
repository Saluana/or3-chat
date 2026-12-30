# Chat connectors

Chat connectors let OR3 Chat use an MCP service over Streamable HTTP or legacy HTTP+SSE. The static
build connects from the browser. Cloud plans normally connect through OR3; a
deployment can also opt in to device-only Free Local connectors. The declaration and
dispatch contracts for portable plugins live in the
[Connections reference](/documentation/plugins/connections).

[Home widgets](/documentation/cloud/workspace-chat-home) can reuse your Dashboard connection for enabled read-only actions that allow automatic execution. Each viewer approves a widget separately on their device. This approval grants no chat access. Disconnecting the service stops future reads.

Ready connectors with permitted actions are selected when a new chat starts. You can change that default in
**Dashboard → Connectors** or **Dashboard → Settings → AI Settings**. In chat settings, the switch beside
**Plugins & Connectors** controls both groups. Open the row to toggle connectors independently or choose a specific
connector. Existing chat selections and action approvals are preserved.

## Smart tool selection

**Smart tool selection** is enabled by default. You can turn it off in **Dashboard → Settings → Experimental**, but every message then carries the full definition of every enabled tool, which can add more than 10,000 tokens per request. OR3 searches the built-in tools, plugin tools, and connectors available to that chat. Search ranks lexical matches across the available catalog and favors recently used actions in the same chat when their relevance scores tie. You can narrow the search by category, such as **Appearance**, a plugin name, or a connector name. Small connector inventories may be available directly to the chat model. Your existing access and approval settings still apply.

**AI Settings → Decision model** is shared with project memory and [automatic system prompts](/documentation/start/first-chat). When the current request has a local match, the decision model receives a short excerpt of the filtered composer text, up to 600 characters from the start and end of the previous reply, and only the highest-ranked matching action descriptions. If a short follow-up such as "Yes, do that" has no match, OR3 matches the end of the previous reply instead. General chat with no matching action, paste-only messages, and retries without a saved decision can use the finder directly. Project context, pasted blocks, attachments, tool results, and other earlier messages are not added to the tool selection request, but a previous reply can quote them.

The chat model gets compact input signatures for selected or discovered actions and can request a full input schema when it needs more detail. OR3 checks that action details fit the available context. Turn-specific hints are sent only for newly selected actions and remain stable in the chat’s request history. Later turns can reuse known actions from the chat and can search again if needed, including when the decision model is unavailable or you confirm history omissions. Cloud rechecks connector permissions and chat grants before offering actions, including when the model repeats a discovery call. Cloud resolves provider credentials on the server and supports smart selection in background chats for actions that already support background execution. Browser-only builds send OpenRouter requests directly. Local OpenAI decisions use the OR3 server's configured OpenAI endpoint and the device's key.

## Device-only connectors on Free Local

If your deployment enables them, you can add a connector under **Dashboard →
Connectors** and use it from an individual non-project chat. The browser
connects directly by HTTPS and requires endpoint CORS and an allowed CSP origin.
Only actions the service marks read-only are offered. Run tools with an open
chat tab; you cannot use Cloud OAuth, share the connector catalog, or pick up the
same configuration on another device. An optional bearer key lives in the tab;
OR3 does not store it on the server. The selected model still receives the data
your foreground chat sends. Choose services you trust and restrict their keys
to read access where possible.

## Static transport and custody

The client opens a bounded session for each check or invocation. It negotiates
MCP 2025-06-18, sends the initialized notification, and uses the same URL
for discovery and calls. Responses can be JSON or POST SSE. The client
answers server pings during the stream and uses individual JSON-RPC messages.
A 404 or 405 from the initial POST triggers a GET for legacy HTTP+SSE
(2024-11-05). The advertised message address must use the same origin.
OR3 uses that address for POSTs and reads replies from the open stream.
The client follows paginated discovery and makes a best-effort session DELETE
for Streamable HTTP. Discovery has eight seconds, including a single restart
if the session expires. The first action dispatch starts a 60-second window
so slower searches can finish. Stop aborts requests in either phase. OR3
dispatches a call once per session. The static service must allow the chat
site's origin, allow the
Content-Type, Authorization, MCP-Protocol-Version and Mcp-Session-Id request
headers, and expose Mcp-Session-Id if it assigns sessions. The static host's
CSP must permit the connection. URLs use HTTPS, with an HTTP loopback exception
for development, and contain no credentials, query string or fragment. The
client omits cookies and refuses redirects.

Definitions are saved in browser localStorage under `or3.connectors.<id>`.
Browser connectors require a secure context with Web Locks for cross-tab saves.
If an edit or check races with another tab, the stale operation cannot replace
the saved settings.
They include service name and URL, discovered action metadata, approved actions,
last check time and confirmed compatibility, whether a key is required,
last successful use, and the local disconnect and grant state. They stay on this
device and are outside Dexie sync and app backups. Per-chat grants use the
existing Dexie chat or pane-draft preferences. Each grant is scoped to a local
connector configuration. Disconnect, removal, or changing the URL invalidates
the grant ID immediately. Old boolean entries have no authority and reconnect
does not restore them.

Open **Configure → Edit details** to change the name or address. Renaming keeps
existing chat access. A new address clears the tab's key and turns the connector
off in every chat. Select **Test** to check the new address, then turn it on again
in each chat that needs it. Select **Replace key** in **Configure** to check and
save a new key for the current tab.

A bearer key is held only in the current tab's memory and sent only in the
Authorization header to the configured origin. Only a successful check retains a
key.
Discovery checks for echoes of both the submitted and retained tab keys,
including during anonymous checks. Discovery and replies check raw and saved
fields for literal, form-encoded and nested URL-encoded echoes. Fields that
still have decodable escapes at the decoding limit are withheld. Replies also
check normalized source URLs. OR3 saves bounded result projections. Protocol
and transport errors continue to use connection statuses.
Use a service you trust with the key and chat-supplied arguments. OR3 discovers
actions with a usable object input schema, including actions with no annotations.
The service must enforce that its advertised reads are safe.

## Action permissions and review

Open **Configure** to choose **Ask first**, **Runs automatically**, or **Disabled**
for each action. Each chat also needs its own opt-in. Actions run automatically
by default when marked read-only. Newly discovered actions the service leaves
unlabelled or marks as writes ask first by default. Workspace owners (or device
users in static builds) can set routine actions to run automatically. A warning
explains that these actions may make changes without asking. Actions marked
destructive ask first by default. So do unannotated actions whose name, title or
description suggests publishing, sending messages, deleting data, changing
permissions or spending money, such as `chat.postMessage` or “finds slots and
sends invitations”. An action the service marks read-only and not destructive
runs automatically by default. These are only defaults: owners can set any
action to run automatically, and members can choose **Always allow**. Only
calendar invitations ask every time. OR3 rechecks the live definition and your
settings before dispatch.

Static permission settings stay on this device. On Cloud, workspace owners
manage the workspace defaults in **Configure**. Members can approve actions
for themselves and can turn the connector off in any of their chats. Existing
action choices are preserved, including actions that are off. When a workspace
owner uses a connector, OR3 compares the service's live tool list with the saved
one and saves any changes, so a changed or new tool needs no manual **Test**. A connector's first tool
list is saved whoever discovers it, so tools are ready even when a member signs in
before an owner. A
changed action keeps its setting. One left at its default follows the new
default, and one that may now make changes asks first. Personal **Always allow**
choices for a changed action reset. Cloud checks the connector revision and
member connection captured when the turn offered the action. If the connector
changed during a reply, that reply's later calls to it stop with “This connector
was updated. Send the request again.” The chat picks up the new tools for the
next request. This applies to automatic actions and actions waiting for approval.

When an action needs approval, the reply pauses and shows the service, action
and details for review. **Allow once** runs that request. **Always allow**
remembers your choice for that connector action in your own chats. You can undo
the choice under **Configure** on Cloud. Cloud still requires the workspace to
allow the action. After **Always allow** for **Find times**, the returned times
card is ready for invitation review.
**Deny** dismisses the request without calling the service. Multiple
requests have individual, collapsible cards. Calendar invitations keep their
specialized review.

The assistant continues the same reply with the action result or your decision
to decline. Stop cancels a pending review, and an undecided card expires when
you reload. If a write was dispatched before you stopped, or you reopen a reply
whose approved action never recorded an outcome, it may have completed. Check
the connected service before trying again. Opening an old card never runs the
action. Cloud binds each short-lived approval to the member, workspace, chat,
reply, call, connection, action and arguments. It claims the approval once
before dispatch and cancels pending approvals when you stop, decline or the
review times out.

If Notion queues an approved create or update, the same tool card shows its
status. You can keep chatting or reopen the chat to check again. OR3 only checks
the remote job; it never submits the write a second time. If the outcome cannot
be verified, check Notion before asking to repeat it.

A trusted-host plugin can subscribe to `ai.tool.task:action:completed` before the job receipt arrives. The originating client can then report the confirmed outcome after the user presses Stop or closes the card, while that client stays open in the same account and workspace. See [async tool hooks](/documentation/hooks/reference#tool-calls-and-asynchronous-results).

### Sending chat files

Some services take files through a one-time upload address: one tool returns
the address, and the client sends the file's bytes to it. When any of a
connector's tools mentions uploads, OR3 adds its own **Send a chat file** action
to that connector. It is not specific to any service.

The model names the file by position, counting back from the newest file in the
chat, and passes the address the connector returned. OR3 sends the file only
when all of these hold:

- the same connector returned that exact address in the same chat within the
  last 15 minutes, and the address has not been used yet;
- the address is a public HTTPS destination;
- the file is at most 16 MB.

OR3 sends only the file and the content type the service asked for. It never
sends the connector's own credential. The service's reply, such as a media ID,
goes back to the model.

The action asks first by default. The review card shows the file name, its size
and the destination host, not the full address. **Always allow** covers only
that destination host. Approving binds to the exact file shown, so a different
file needs a new approval. You can undo it under **Configure**. Admins can set
the action to **Runs automatically** for every host, or turn it off.

### Finding missing tools

On Cloud, **Test** refreshes the full discovered catalog rather than keeping the
first 24 actions. The catalog has a safety limit of 128 tools; a server that
exceeds it gets an error rather than a partial list. On the Configure page,
**Tools unavailable in OR3** lists individually rejected tools and the reason
they were rejected, such as a schema over 32 KiB or MCP task execution being
required. A tool that needs approval is still available to chat when enabled.

When a Cloud action returns a new tool catalog or you choose to always
allow it, OR3 checks the completed result before refreshing the available
tools. The confirmed response keeps its job ID, if any. Refreshing the
catalog does not repeat the action. A later call using an outdated tool
definition still requires a new request.

### Model descriptions

Each action's model description starts with the connector's name, for example
`Team Notes connector: Search notes…`, so a request such as "search Team Notes"
reaches the right action. On Cloud, the server checks each connector action's
name and parameters, then sends only its own current definition. A stale
description in a tab that has not seen a rename no longer blocks sending; using
the renamed connector from that tab still needs a reload.

### Service guidance

A service can include instructions when the connection starts. OR3 keeps up
to 1,200 characters of guidance after checking for credential echoes. It adds
the guidance to the model descriptions of that connector's approved actions
when enabled for the chat. OR3 treats the guidance as untrusted content and
continues to enforce the chat's permissions. When a Cloud workspace owner
tests a connector and its guidance changes, start a new request to use the
updated connector.

## Cloud setup and account custody

When hosted billing requires Cloud access, **Dashboard → Connectors** shows an
access notice. **View Cloud plan** opens the billing page.

A workspace owner adds a service under **Dashboard → Connectors**. Enter its
HTTPS address. Choose **No sign-in needed** for a public service. **Add** tests
the address and opens **Configure** when the check passes. **Each person signs
in** is the default. If you have a personal key, paste it into **Your key**.
**Add** checks the key, saves it to your own connection, and discovers the
available actions. If you leave the key blank, **Add** opens **Configure** with
**Sign in** focused.

When a check fails, the add form stays open with the error. Correct the key
and retry to keep the same connector. Retrying after a lost Add response also
reuses the connector. If a rename response was lost, Add can continue once it
confirms the saved name. Changing the web origin clears the key field and requires
a fresh trust confirmation. Changing the address or sign-in settings during a
retry replaces the unfinished connector only if the new registration succeeds.
OR3 clears your saved credential for the retired registration. Cancel returns
to the list where you can configure or remove an unfinished connector.

When someone first signs in, OR3 can register a public OAuth client automatically
if the service supports Dynamic Client Registration. OR3 stores the registration
on the server and reuses it for the connector in that workspace. If the service
requires a pre-registered client, enter its client ID in **Sign-in settings**.
Register the exact OR3 callback `https://<your-or3-host>/api/connectors/oauth`
and enable authorization code with PKCE S256. With a pre-registered client,
use **Sign-in web address** if the issuer differs from the service's origin.
OR3 verifies the resource and issuer metadata, pins the
configured origins, and sends the resource indicator on authorization, exchange
and refresh. Endpoints must serve HTTPS on public destinations. Outbound
requests refuse redirects. DNS checks reject private and reserved addresses.
OR3 treats OAuth tokens as opaque instead of expecting a provider-specific format.
It rejects credentials that are oversized or unsafe in a single Authorization
header. Pasted keys still use strict Bearer syntax.

Workspace admins can rename a connector under **Configure → Edit details**.
Members keep their saved sign-ins and chat access after a rename. To change
the address, remove the connector and add it again. Members sign in and enable
the new connector in their chats.

OR3 returns to chat and confirms the connection once the saved sign-in is
ready. If sign-in is cancelled or cannot finish, chat shows a notice instead.
Open **Connectors** to check the connection before trying again.

OR3 checks for tools automatically when you return from OAuth sign-in, add a
public connector, or save a personal key. A failed tool check does not discard
a saved sign-in. Use **Test** to retry or refresh the tool list later. Only a
workspace owner can update the shared tool list.
In **Configure**, the owner chooses how members may use the discovered actions.
Each member with workspace write access uses **Sign in to <name>** or pastes
their own key. When both methods are available, **Use a key instead** opens the key field. **Use sign-in instead** clears the field and returns to sign-in.
A public connector is ready for those members after the owner's
first passing check. Members can run **Test** themselves or
reconnect a public service directly in **Configure**.
OR3 sends public connector requests without an Authorization header or a vault
lookup. Each chat needs its own opt-in and must
have synced before Cloud connector tools can run. For the first message, OR3 turns the connector on in the picker after the server
confirms the chat grant. Other changes to the chat’s tool settings are kept.
If OR3 loses the response to a first-message grant or a picker change, it
checks the server once. It preserves newer picker choices and applies the
observed grant for an existing chat. An empty status check cannot confirm a
first-message grant because the write may still be in progress. If OR3 cannot
confirm your choice, it asks you to check the picker before retrying. The server checks the
active workspace and canonical chat when saving an opt-in, admitting tool
definitions and dispatching a tool. Deleting a chat makes its grants unusable.
The live action definition must match the workspace approval. Turning every
action off withdraws workspace approval. Cloud currently runs connector actions
in the foreground and refuses connector definitions in background jobs. A
Cloud calendar invitation proposal also requires **Find times** to be set to
**Runs automatically** with its current definition. Only the **Send
invitation** button on a saved chat card can request a booking. OR3 checks
the current write permission, canonical chat, saved card, account, selection
and availability immediately before booking. Cloud connectors require a sync
provider with canonical chat history. Cloud leaves connector actions out of
project chats because it cannot verify their project permissions.
A durable receipt scoped to the member and card fences duplicate submissions.
An uncertain send checks the receipt’s original request ID before allowing
another attempt. The same member can check the matching invitation from
another browser.

Members can select **Replace key** in **Configure** to check and save a new
personal key. A rejected key leaves the existing connection usable. A passing
check applies a fresh connection grant when the vault saves the key. If the
vault cannot save the key, the previous key and grant remain usable. After the grant changes, turn
the connector on again in each chat that needs it.

The configured secret store holds bearer and refresh credentials under
the internal user ID, workspace ID and connection ID. OAuth state and
PKCE use an HttpOnly transaction cookie bound to those IDs. OR3 refreshes
on expiry or a service's sign-in challenge. Server workers coordinate the
exchange for each connection so only one submits the refresh token.
**Disconnect** invalidates all of that member's chat grants, revokes upstream
when the service advertises
revocation, and deletes the credential from the vault. If revocation or
deletion fails, OR3 keeps the connection disabled and offers **Retry
disconnecting**. Other workspace members keep their own connections. If a new connection was
interrupted while saving, **Retry disconnecting** clears any saved credential
before you connect again. For a public service, OR3 derives the initial grant
identity from the workspace, member and service IDs. **Disconnect** revokes it
in workspace settings. A successful **Test** issues a fresh grant, and each
chat needs a new opt-in.

Workspace owners can remove a connector under **Configure → Remove**. This
disables it across the workspace and frees its address for a replacement.
Members who had signed in can still disconnect the removed entry to revoke
and clear their own credentials. Changing a service's sign-in requirement
requires removing it and adding it again. A replacement needs a fresh chat
opt-in and, when required, a new sign-in.
See [Cloud credential custody](/documentation/cloud/secret-store).

Host UI integrations add a Cloud connector with
`addCloudConnector({ name, url, clientId?, issuer?, signIn? })`, which resolves
to the connector ID string. Pass that ID to `testConnector(id)`. Use
`signIn: 'none'` for a public service. Omit it or pass `'members'` to
require member credentials. Cloud rows expose `anonymous: boolean`,
`account` (the service's account label, or `null`) and `accountId` (an
opaque hash of the issuer and the subject from UserInfo, or `null`). Its `lastUsedAt` is the Unix
timestamp in milliseconds of the last successful use by this member of this
workspace, or `null` before first use. **Test** runs discovery. If the action definitions are unchanged, it
preserves pending sign-ins and calendar approvals. Concurrent reads on the
same connection can wait briefly for each other. A failed or
incompatible Test stays on that member’s connection after reopening the dashboard
or reloading. A successful recheck clears it. Replacing the credential starts a
fresh status. An expired or missing credential and a vault outage take precedence.
If another worker replaces the credential while OR3 is reading it, the call returns a connection conflict (HTTP 409). A deleted credential requires sign-in again.
A call failure can return
`data.status: 'sign-in-expired'` with `account` and `accountId`, or
`data.status: 'vault-unavailable'` for retry. The client also exposes
`lastCloudConnectorFailure` in `~/utils/connectors/cloud-client` as
transient state containing the status, connector ID, chat ID and account
fields. It clears on a successful call for that connector or a change of
OR3 account/workspace.

### Resume an interrupted Cloud read

When a foreground read stops because the connector sign-in expired, open the warning icon beside **Send**.
Choose **Sign in and resume read** if the service confirmed the original
account. OR3 saves the current draft, including its attachments, before
opening sign-in. If files are still saving, wait for them to finish or remove
any failed files, then retry from the same chat. If the browser cancels the
navigation, you can retry or choose **Leave read paused**.

Each offer belongs to the original chat and submitted tool call. Connector
sign-ins can run in different tabs and each expires after ten minutes. On
return, OR3 checks the same member, workspace, chat, connection, selected
action, grant and upstream account. If the original connection is already
signed in, choose **Resume read**. Each read gets one recovery attempt. Its
recovered result and source appear on the original turn, and the newer draft
remains editable.

Declining sign-in or an unsuccessful recovery attempt leaves that read paused.
A different account or changed grant prevents recovery. Reloading or revisiting
the return URL cannot repeat the attempt. If the browser cannot save the
sign-in handoff, keep the chat open and retry once storage is available.
Connectors without a confirmed upstream account need a new request after
reconnecting.
Static connectors keep their existing session-key behavior. Invitation
writes use the separate review and outcome-check flow described below.

Run `bun run test:e2e:connectors:cloud` for the disposable Basic Auth,
SQLite, filesystem and real vault journey. Results go to
`test-results/connectors-cloud/`. Run `bun run test:e2e:connectors:cloud --read-recovery`
for the mobile sign-in journey in `test-results/connectors-read-recovery/`.
Use a service you trust with the data
you ask it to read.

## Host UI API

Import `useConnectors()` and `useChatConnectors(options)` from
`~/composables/connectors/useConnectors`. Both return Vue refs for state.
`useConnectors()` exposes:

- `supported`, `ready` and `error` for deployment availability, local
  hydration completion and local load errors.
- `connectors` for dashboard rows and `pickerConnectors` for rows that are not
  confirmed incompatible. Each row has `id`, `name`, `url`, `revision`, `status`,
  `testing`, `requiresKey`, `compatibility` (`unknown`, `compatible`,
  `incompatible`), `lastTestedAt`, `lastUsedAt` (Unix milliseconds or null),
  `canEnable`, `selectedActions: string[]` and
  `actions: { name, label, toolName, description, write, mode, alwaysAsk }[]`. Use `label` for people, `name` for the
  approval API, and `toolName` for the registry or card binding.
- `saveConnector({ name, url }): string` to create and return the connector ID.
  `await saveConnector({ id, name, url, revision? })` edits an existing
  connector. An address change clears discovery and requires a new grant.
  Pass the row's displayed `revision` when applying an edit from an open form.
  When setup submits a key, pass it as `key` to the save call as well as the
  check so the name and address are checked before they are stored.
- `testConnector(id, { key?, revision? }?): Promise<ConnectorTestStatus | null>` for a
  read-only check. It initializes and lists actions. It never invokes one
  or updates last use. An omitted key reuses this tab's key and an empty key
  checks anonymous discovery. If a previous check or call established that a
  key is needed, anonymous discovery preserves that requirement. `null` means
  the check was superseded. Input or
  storage errors reject with displayable messages.
- `await setActionPermission(id, name, mode, revision?)` saves `auto`, `ask`, or
  `off` for a discovered action. `setSelectedActions(id, names, revision?)` keeps
  the legacy enabled-list API. Newly selected actions take their default mode.
  Each chat still needs its own grant.
- `reconnect(id, { key?, revision? }?)` runs the same check and restores access on
  success. In Cloud, pass `replacement: { revision, grant }` with the new key
  to replace a personal key for that member connection.
  `await disconnect(id, revision?)` clears this tab's key, aborts
  ongoing work and revokes chat grants while retaining dashboard settings.
  `await removeConnector(id, revision?)` also removes the definition.
  An edit based on stale settings rejects with a displayable error.

| Status | Meaning |
| --- | --- |
| `untested` | Check the web address to get started. |
| `ready` | Check succeeded. Choose what people can use. |
| `needs-key` | Enter your key to reconnect. A readable 401/403 reports this outcome. Reloading a previously verified keyed connector also requires its key. |
| `temporary-failure` | Could not reach the connector right now. Fetch errors, blocked browser requests, timeouts, empty or malformed replies and unrecognized HTTP failures retain the last confirmed compatibility. |
| `incompatible` | Positive incompatibility evidence includes HTTP 404/405 or a non-MCP content type on initialization, an unsupported protocol version, an unavailable initialize method, a valid capabilities object without tools or discovery with no usable actions. This state filters the row out of the picker. A successful check or address change clears it. |
| `disconnected` | Reconnect to use it again. Dashboard checks still return their own test outcome. |

### Per-chat selection

Call `useChatConnectors({ threadId: () => props.threadId, draftId: () => paneId })`
in the picker or composer. Pass the same pane ID the current chat uses for
draft tool preferences. The composable exposes `ready`, `saving`, `error`,
`connectors` (picker rows plus `selected: boolean`), `missingKeys`
(`{ id, name, message }[]`), and `setEnabled(id, enabled)`. Bind selections to
`setEnabled` and disable new selection when `canEnable` is false. Use
`missingKeys` for the pre-send notice. It updates reactively after chat
preferences load and after reconnect, disconnect or a selection change in the picker.
The composer’s missing-key notice and model-tool warning update without a reload.

The connector grant must be true and the chat’s connector group must be enabled. The plugin group has its own switch.
A ready connector selected by default goes through the same grant process as a manual selection.
The registry checks the grant when advertising actions and again during execution.
The registry applies project tool policy. The handler rechecks the current
connector, approved action and chat authority before each discovery request
and before dispatch. It lists the selected action again in the invocation
session. Each browser provider request in the turn, including a retry, drops
any connector action that has lost its grant or matching registration. If the
OR3 proxy receives a credit refusal for a request with connector actions, it
returns that refusal to the browser. If the read hint or approved definition
changes, the call stops and OR3 saves the new definition when a workspace owner
made the call. Otherwise an owner's next use or **Test** saves it.

The first accepted turn creates the thread, writes its first messages and
chat preferences, and consumes the reviewed draft grant in one database
transaction. A failed first save leaves the draft grant and conversation slot
available. If two tabs send with the same reviewed draft, one gets the grant
and the other continues with its reviewed ordinary tool settings. A concurrent
edit to a live draft instead asks the sender to retry. When a selected verified connector is missing its key,
send preparation rejects with `reason: 'missing_credentials'` before persisting
the turn. The draft remains available. Reconnect or turn off that connector in
this chat to send. Other chats can continue.

### Saved source card

A successful call returns durable JSON `{ text, source? }`, where `text` is
answer-ready text and `source` is `{ title, url, excerpt }`. The connector can
supply text via `structuredContent.text` or MCP text content blocks. OR3 adds
short descriptions of images and bounded text from embedded resources.
Up to four PNG, JPEG, WebP or GIF image blocks of at most 5 MB each are saved to
the chat's files and shown in the tool card. The result then also includes
`images: [{ hash, mime, title? }]`. The model gets only a note that the images
are shown. On Cloud, a successful reply with no inline images can still show
previews. OR3 looks for HTTPS links under keys containing `thumbnail` or `preview`
in structured content or JSON text, such as a design's page thumbnails. It
fetches up to four of them without credentials through the connector's
public-destination checks, with an 8-second limit. It keeps responses that are
PNG, JPEG, WebP or GIF images of at most 5 MB. A preview that fails is skipped. A tool reply can be up to 24 MB; discovery replies keep the 512 KB
limit.
It includes valid HTTPS resource links in the answer and can use the first
link as a source when the reply has no other source. OR3 accepts one source
card URL and limits the title, excerpt and answer so the saved result fits
the card limit. OR3 skips URLs with embedded credentials.
If the service returns `isError: true`, the model receives bounded, checked
error text as `{ text, isError: true }` so it can correct the request.
The source card shows a short failure message.

Use `isConnectorToolName(name)` and `readConnectorResult(value)` from
`~/utils/connectors/connector-result`. OR3 registers one host card renderer
(`app/plugins/connectors-ui.client.ts`) under `CONNECTOR_TOOL_PREFIX` with
`placement: 'inline'` and `chrome: 'none'`, so a card stays where the reply
used the connector. `resolveToolCard` uses that host binding
for any connector action name without its own binding. The renderer selects the
source, times or invitation card from the saved result, so saved replies keep
their card after the connector is removed. A completed call's `card.result` is usually a
saved-result reference (`or3-tool-result:v1/…`). The card reads the referenced
chunks from this device's database with `readToolResultStorage`, which checks
their integrity, then parses them with `readConnectorResult`, which revalidates
the source URL. Render the excerpt as text and pass the validated URL to the
card's `openLink`. Mounting or expanding the card requires no request. Without a
valid source, the card shows the saved answer under the action's label. An excerpt
that only repeats the answer is omitted; the title and link remain. When the
referenced chunks are missing or fail their check on this device, the card shows
**This source isn't available on this device** and reads the local chunks again
when they arrive (for example after sync); it never asks the network or the
service.

### Calendar invitations

A calendar advertises the following four actions with an object input schema
and `_meta: { "or3.chat/calendar": 1 }` on each definition. Set
`annotations.readOnlyHint` to `true` for the reads and `false` for
`send_invitation`. OR3 also checks the names, titles, descriptions, and
destructive hints of calendar reads for high-impact actions. Availability and
status shortcuts require reads that pass this check. OR3 sets **Send
invitations — asks you first** to **Asks every time**. The model can request an invitation
preview using `{ organizer, guest, slotId }`. A person can also click a time
in the saved availability card to prefill the review.
In the static app, model previews require **Find times** to be set to
**Runs automatically** and **Send invitations — asks you first** to be enabled. Project tool
policy applies to both actions. OR3 checks the slot ID format and the project's
Find times policy before contacting the calendar and rechecks that policy during
the request.

| Action | Arguments | Successful `structuredContent` |
| --- | --- | --- |
| `find_times` | `{ organizer, guest }` | `{ destination, account?, slots }` |
| `check_time` | `{ organizer, guest, slot }` | `{ destination, account?, available, slots }` |
| `send_invitation` | `{ organizer, guest, slot, destination, text, requestId }` | `{ requestId, status: "sent" }`, or `{ requestId, status: "taken", destination, account?, slots }` if a booking race was lost |
| `find_invitation` | `{ requestId }` | `{ requestId, status: "sent" \| "not_sent" \| "unknown" }` |

A slot is `{ id, start, end, timeZone }` with an ID of up to 128 ASCII
letters, digits, underscores, dots, colons or hyphens, a strictly increasing
pair of ISO 8601 timestamps with offsets, and an IANA time zone or `UTC`.
Invalid and repeated IDs are dropped. Return up to 64 options. OR3 shows the
first 12 usable times and includes UTC offsets during repeated local hours.
Provide the connected account's display name when
known and the exact calendar destination. Invitation text is plain text.

Only an explicit **Send invitation** click can book. OR3 rechecks the original
chat, project, connector settings and selected write, then verifies the
reviewed time, destination and account immediately before dispatch. The
service must check availability atomically with booking and handle
`requestId` idempotently. A lookup can return `not_sent` only when the
service can guarantee that the matching request did not and cannot later
create an invitation. A missing or delayed record yields `unknown`. The
static app sends the recorded `organizer`, `guest`, `slot`, `destination`,
`text`, and `account` when those fields are present in the lookup input schema.

The selection and edits use saved card state. Before booking, Cloud checks
that the synced card still shows the reviewed selection and details and
remains active. Cloud repeats this check after the availability response.
If the time is taken, choose another time offered by the calendar and review
the invitation again. Cloud saves the offered times with the original card
and connection, syncs your selected time across browsers, and checks
availability again when you click **Send invitation**.
The review UI keeps its local dispatch state under `or3.connector-writes.`.
Cloud keeps a durable server receipt so clients can check submitted
invitations after an edit or cancellation. Once Cloud resolves an attempt
as `not_sent`, a fresh **Send invitation** click creates a new request ID
and checks the current permissions, card and availability again. Opening a
saved Cloud card reads the member’s OR3 receipt after authorizing the synced
card. The receipt shows the reviewed time and invitation details without
contacting the calendar. When the receipt shows an uncertain outcome,
**Check invitation status** is the only invitation action. A confirmed
receipt shows **Invitation sent**. Static cards read their local record on
open. Cloud consumes each booking click before waiting for another booking
operation. A busy response requires a new click after the previous outcome
is known. Each click approves the attempt state shown in
that tab. If another tab changes it, the card shows the current state and a
retry requires a fresh click.
A changed connection revision requires a new preview before booking. Cloud can
still check an uncertain invitation using its receipt when the same account
and chat grant have current permission and the service still offers a safe
status lookup. In the static app, status checks require the original
connection grant and credential. If a reload
clears the session key, restore the original key to check the existing
invitation. Changing the address or disconnecting revokes the original grant.
The static app keeps the connector key in tab memory and saves a connection-scoped
HMAC-SHA-256 tag for keyed calendar writes. A non-extractable Web Crypto key in
a separate browser IndexedDB database binds the tag to this browser profile,
outside workspace sync and exports. The app discards older plain hashes. A
keyed invitation with an uncertain outcome stays unresolved with sending
disabled if the original binding cannot be verified, including when Web Crypto
or the binding database is unavailable. After reloading, reconnect and make a
fresh preview before saving edits to a keyed invitation.

On static sites, a calendar card updates the connection’s last-use time when
the service confirms a booking, reports a slot was taken, or replies to an
outcome lookup with the matching request ID and a valid status (including
`unknown`). Opening a saved card, testing the connector, and failed requests
leave the timestamp unchanged.

The groups are named **Available times** and **Review invitation**. While a
send is unconfirmed, **Selected time** identifies the slot submitted for booking.
Once the calendar confirms the booking, the review becomes **Invitation details**. A time
button is named **Pick <displayed date, time and zone>**, with its selection
exposed through `aria-pressed`. The review uses **Edit invitation**,
**Invitation text**, **Review changes**, **Discard edits**,
**Cancel invitation**, **Send invitation**, and **Check invitation status**.

## Where people see connectors

- **Dashboard → Connectors** lists each connector with its state (green ready,
  amber attention, red unavailable), the signed-in account when known, last use
  and a **Test** button. Testing leaves last use unchanged. The row also has key
  entry, **Reconnect**, **Disconnect** and **Remove**. **Advanced → Add a custom
  connector** takes a name, web address and optional key. A passing setup
  check opens **Configure** to choose what people can use in chat. On static sites, **Find answers in Microsoft
  documentation** prefills the same form for Microsoft Learn. Test it and
  choose what to use. Turning it on in a chat waits for that pane’s draft to
  restore. An empty composer receives an editable starter question. Saved text,
  attachments, pasted text blocks, and edits made during restoration take priority.
  On Cloud, the list puts connected workspace apps first. Cloud stores last use separately for each workspace member
  and connection, so it survives reload. Cloud services that require sign-in
  use each member's saved account or personal key.
- **Chat settings → Plugins & Connectors** lists each usable connector once with
  **Use <name> in this chat** and the signed-in account when known. A connector that needs attention (a key,
  a reconnect, or another try) opens its own page instead, with its switch and the fix. **Use plugins in this chat**
  sits in the Plugins section and does not affect connectors.
- Open the warning icon beside **Send** to find **<name> needs your key again.** Use its **Enter key**
  button (accessible name **Enter key for <name>**). It opens that connector's page in Plugins & Connectors
  and focuses its key field, where the key can be entered or the connector turned off for this chat.
- If the model can’t use the selected tools available to this chat, open the warning
  icon beside **Send** to review your options. The warning and offer account for project policy and exclude
  server-only tools in project chats, which run in the foreground. If the model’s
  tool support is absent or unknown, Send waits for the chat’s project policy
  before proceeding. OR3 can offer a model that works with the available tools
  and any attached images when you already have access. The offer shows any price
  change and tells you which key it uses if the billing provider changes. **Use … in this
  chat** keeps the draft and changes only this chat’s model. **Continue
  without …** keeps the current model and sends without those tools once you
  send again. If the current model can’t read the images, you must first
  switch models or remove the images.

## Fixture

Run `bun tests/e2e/fixtures/connectors-mcp.ts`. The default address is
`http://127.0.0.1:3176/mcp` and the allowed app origin defaults to
`http://127.0.0.1:3000`. Set `CONNECTORS_FIXTURE_ORIGIN` to the exact app origin,
`CONNECTORS_FIXTURE_PORT` for another port, and `CONNECTORS_FIXTURE_KEY` to
require a test bearer key. `CONNECTORS_FIXTURE_MODE=incompatible` returns HTML.
`CONNECTORS_FIXTURE_MODE=outage` returns 503 and `locked` returns 423. Use
`ping`, `expire-list`, or `expire-call` to exercise SSE pings and session expiry.
The HTTP smoke also covers `slow-call`, `tool-error`, `rich-result`, `instructions`,
and `legacy` (including rejection of cross-origin message addresses).
Use `call-key` with a test key for anonymous discovery and protected calls,
`echo` with a test key for encoded echoes, or `changed` to withdraw the read
hint after the first list. Stop the fixture to simulate a network failure. Tests can also import `startConnectorFixture({ port?, origin?,
key?, mode? })`, which defaults to an ephemeral port and returns the Bun server.

GET `/counts` returns `{ initialize, list, call }` since startup. A check leaves
`call` unchanged. The fixture's `Search notes` accepts `{ query: string }` and
returns the fictional Friday launch decision and its source, whose excerpt is a
distinct line from the meeting notes. Assert that
`call` stays unchanged while opening the source and reopening the chat.

Run `bun scripts/test/connectors-http-smoke.ts` for the HTTP contract checks.
For the Chromium smoke, start the chat tools harness with the loopback
OpenRouter fixture configured, then run the browser script from a second shell.

```sh
env OR3_CHAT_TOOLS_TEST_HARNESS=true SSR_AUTH_ENABLED=false OR3_SYNC_ENABLED=false \
  OR3_CLOUD_SYNC_ENABLED=false OR3_STORAGE_ENABLED=false OR3_CLOUD_STORAGE_ENABLED=false \
  OR3_BACKGROUND_STREAMING_ENABLED=false NUXT_IGNORE_LOCK=1 \
  OR3_OPENROUTER_BASE_URL=http://127.0.0.1:3217/api/v1 \
  NUXT_OPENROUTER_BASE_URL=http://127.0.0.1:3217/api/v1 \
  bun run dev --host 127.0.0.1 --port 3215

bun scripts/test/connectors-browser-smoke.ts
```

The browser script uses `playwright-cli` from PATH or the executable given
by `PLAYWRIGHT_CLI`. It writes the Chromium and provider receipts under
`test-results/connectors-core-smoke/`.

For the fictional calendar, use `CONNECTORS_FIXTURE_MODE=calendar`.
GET `/counts` adds per-action counts and booked invitations. The fixture's
loopback-only POST `/control` accepts `{ take: "morning" }`,
`{ loseResponse: true }` to close the reply stream after booking, and
`{ hideOutcome: true }` to return an unknown lookup until cleared. Run
`bun run test:e2e:connectors` for the generated static app journeys and
look in `test-results/connectors-calendar/` for the calendar receipt and screenshots.
Run `bun run test:e2e:connectors --grep 'Model offer'` for the focused model
offer journeys. Find the receipt and screenshots in
`test-results/connectors-model-offer-2/`.

To verify live anonymous discovery with DeepWiki, run
`OR3_CONNECTORS_LIVE_DEEPWIKI=true bun run test:e2e:connectors --grep 'live anonymous DeepWiki'`.
The check uses the real service to list actions and verifies they default to **Runs automatically**.

To test the bundled preset in Chromium against the generated static site,
run `OR3_CONNECTORS_LIVE_PRESET=true bun run test:e2e:connectors --grep 'Preset ·'`.
The journey uses a fixture model and makes a real anonymous documentation search.
Find its screenshots in `test-results/connectors-status-preset/`.

Plugins can observe connector approval decisions and catalog registration changes. See [workspace lifecycle hooks](/documentation/hooks/reference#workspace-lifecycle-hooks).
